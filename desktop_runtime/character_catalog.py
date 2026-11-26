"""Verified public Danbooru identities with bounded requests and local fallback."""
from __future__ import annotations

import asyncio
import copy
import hashlib
import io
import json
import re
import time
import uuid
import weakref
from collections import Counter, OrderedDict
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable, Iterable, Mapping
from urllib.parse import quote, urljoin, urlparse

import aiohttp
from PIL import Image, UnidentifiedImageError

from desktop_backend import VERSION
from winefox_core.lora_identity import COMMON_CHARACTER_ALIASES, GENERIC_ALIAS_WORDS
from winefox_core.lora_service import is_generic_term
from winefox_core.storage import Database

from . import net_env
from .lora_preview import _infer_mime, _magic_matches, _parse_image_dimensions, _resolve_public


DEFAULT_BASE_URLS = ("https://danbooru.donmai.us", "https://safebooru.donmai.us")
REQUEST_TIMEOUT_SECONDS = 10.0
PRIMARY_RECHECK_SECONDS = 24 * 60 * 60
MAX_PENDING_REQUESTS = 32
CHARACTER_TTL_SECONDS = 30 * 24 * 60 * 60
APPEARANCE_MIN_FREQUENCY = 0.6
APPEARANCE_TAG_LIMIT = 12
APPEARANCE_MIN_POSTS = 3
WORK_MIN_FREQUENCY = 0.6
WORK_MIN_POSTS = 3
POST_LIMIT = 20
_JSON_LIMIT = 2 * 1024 * 1024
_IMAGE_LIMIT = 5 * 1024 * 1024
_QUERY_TTL = 300.0
_MAX_QUERY_CACHE = 256
_OFFICIAL_HOSTS = frozenset({"safebooru.donmai.us", "danbooru.donmai.us"})
_NETWORK_FAILURES = {"connection_failed", "timeout"}
_SWITCHABLE_FAILURES = _NETWORK_FAILURES | {"forbidden", "http_error"}
_REQUEST_SLOTS: weakref.WeakKeyDictionary = weakref.WeakKeyDictionary()
_TAG_RE = re.compile(r"^[a-z0-9][a-z0-9_().:'-]{1,149}$")
_CJK_RE = re.compile(r"[\u3400-\u9fff]")
_KANA_RE = re.compile(r"[\u3040-\u30ff]")
_GENERIC_NAMES = frozenset(name.replace("_", " ").casefold() for name in GENERIC_ALIAS_WORDS) | {
    "一个女孩", "一个男孩", "女孩", "男孩", "少女", "少年", "在海边", "海边", "白发",
    "黑发", "红发", "蓝发", "绿发", "长发", "短发", "动漫", "二次元", "画一个女孩",
}
_COLORS = {"aqua", "black", "blue", "blonde", "brown", "green", "grey", "gray",
           "orange", "pink", "purple", "red", "silver", "white", "yellow"}
_APPEARANCE_TAGS = {
    *(f"{color}_hair" for color in _COLORS),
    *(f"{color}_eyes" for color in _COLORS),
    "long_hair", "short_hair", "medium_hair", "very_long_hair", "twintails",
    "twin_braids", "braid", "side_braid", "ponytail", "side_ponytail", "bob_cut",
    "ahoge", "hair_bow", "hair_ribbon", "hair_ornament", "hairclip",
    "headphones", "glasses", "heterochromia", "pointy_ears", "animal_ears", "horns",
}


@dataclass(frozen=True)
class CharacterHTTPResponse:
    status: int
    headers: Mapping[str, str]
    data: bytes


@dataclass
class _Context:
    sources: tuple[str, ...]
    epoch: int
    degraded: bool = False
    reason: str = ""
    status_code: int | None = None

    def fail(self, reason: str = "offline") -> None:
        self.degraded = True
        self.reason = self.reason or reason


def validate_base_url(value: Any) -> str:
    if not isinstance(value, str):
        raise ValueError("请选择受支持的角色数据源")
    try:
        parsed = urlparse(value.strip())
        if (
            parsed.scheme != "https" or parsed.hostname not in _OFFICIAL_HOSTS
            or parsed.username is not None or parsed.password is not None
            or parsed.port not in (None, 443) or parsed.path not in ("", "/")
            or parsed.query or parsed.fragment
        ):
            raise ValueError
    except ValueError:
        raise ValueError("角色数据源仅支持两个官方 HTTPS 地址") from None
    return f"https://{parsed.hostname}"


def validate_source_urls(value: Any) -> tuple[str, ...]:
    if not isinstance(value, (list, tuple)) or not 1 <= len(value) <= len(DEFAULT_BASE_URLS):
        raise ValueError("请选择受支持的角色数据源")
    configured = tuple(validate_base_url(source) for source in value)
    return tuple(dict.fromkeys(configured + DEFAULT_BASE_URLS))


def _source_failure_reason(reasons: list[str]) -> str:
    if reasons and all(reason in _NETWORK_FAILURES for reason in reasons):
        return "proxy_required"
    if reasons and len(set(reasons)) == 1:
        return reasons[0]
    return "offline"


def _safe_url(value: str, *, image: bool) -> bool:
    try:
        parsed = urlparse(value)
        host = parsed.hostname or ""
        return bool(
            len(value) <= 2048 and parsed.scheme == "https"
            and parsed.username is None and parsed.password is None
            and parsed.port in (None, 443) and not parsed.fragment and not parsed.query
            and ((host == "donmai.us" or host.endswith(".donmai.us")) if image else host in _OFFICIAL_HOSTS)
        )
    except ValueError:
        return False


def _limiter() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    semaphore = _REQUEST_SLOTS.get(loop)
    if semaphore is None:
        semaphore = asyncio.Semaphore(4)
        _REQUEST_SLOTS[loop] = semaphore
    return semaphore


async def _http_request(
    url: str, *, params: Mapping[str, Any] | None, headers: Mapping[str, str],
    proxy: str, timeout: float, max_bytes: int,
) -> CharacterHTTPResponse:
    await net_env.ensure_probed(proxy)
    proxy, _source = net_env.effective_proxy(proxy)
    if not proxy and not await asyncio.to_thread(_resolve_public, urlparse(url).hostname or ""):
        raise OSError("source unavailable")
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout)) as session:
        async with session.get(
            url, params=params, headers=headers, proxy=proxy or None, allow_redirects=False,
        ) as result:
            data = bytearray()
            async for chunk in result.content.iter_chunked(64 * 1024):
                data.extend(chunk)
                if len(data) > max_bytes:
                    raise ValueError("response too large")
            return CharacterHTTPResponse(result.status, dict(result.headers), bytes(data))


def _text(value: Any, limit: int = 160) -> str:
    if not isinstance(value, str):
        return ""
    value = re.sub(r"\s+", " ", value).strip()
    if re.search(r"(?i)https?://|file:|www\.|token=|api[_-]?key|cookie|authorization|[a-z]:[\\/]|\\\\", value):
        return ""
    return value[:limit]


def _strings(values: Any, limit: int = 24) -> list[str]:
    if isinstance(values, str):
        values = [values]
    if not isinstance(values, (list, tuple)):
        return []
    return list(dict.fromkeys(value for item in values if (value := _text(item))))[:limit]


def _tag(value: Any) -> str:
    tag = _text(value).casefold().replace(" ", "_")
    return tag if _TAG_RE.fullmatch(tag) and tag.count("_(") <= 1 else ""


def _key(value: Any) -> str:
    return re.sub(r"[_\s]+", " ", _text(value).casefold()).strip()


def _identity_name(value: str) -> bool:
    marker = _key(value)
    if not marker or marker in _GENERIC_NAMES or is_generic_term(marker):
        return False
    if re.search(r"\b(?:hair|eyes?|shirt|dress|skirt|pants|background|beach|smile)\b", marker):
        return False
    if _CJK_RE.search(marker):
        return len(marker) >= 2 and not re.search(r"女孩|男孩|少女|少年|白发|黑发|红发|蓝发|绿发|长发|短发", marker)
    return len(marker) >= 3


def _match_spans(prompt: str, name: str) -> list[tuple[int, int]]:
    if not _identity_name(name):
        return []
    if _CJK_RE.search(name) or _KANA_RE.search(name):
        pattern = re.escape(name.casefold())
    else:
        pieces = re.split(r"[_\s]+", name.casefold())
        pattern = r"(?<![a-z0-9_])" + r"[_\s]+".join(re.escape(piece) for piece in pieces) + r"(?![a-z0-9_])"
    return [match.span() for match in re.finditer(pattern, prompt.casefold())]


def _contains(prompt: str, name: str) -> bool:
    return bool(_match_spans(prompt, name))


def _unshadowed(spans: Iterable[tuple[int, int]], others: Iterable[tuple[int, int]]) -> bool:
    return any(not any(start >= left and end <= right and end - start < right - left
                       for left, right in others) for start, end in spans)


def _safe_character_post(post: Mapping[str, Any], tag: str) -> bool:
    return bool(post.get("rating") == "g" and not post.get("is_deleted")
                and tag in str(post.get("tag_string_character") or "").split())


class CharacterCatalogService:
    def __init__(
        self, *, database: Database, data_root: Path,
        settings_provider: Callable[[], Mapping[str, Any]],
        lora_profiles_provider: Callable[[], Iterable[Mapping[str, Any]]] | None = None,
        requester: Callable[..., Awaitable[CharacterHTTPResponse]] | None = None,
        ai_candidates: Callable[[str], Awaitable[list[str]]] | None = None,
    ) -> None:
        self.db = database
        self.data_root = Path(data_root)
        self._settings_provider = settings_provider
        self._profiles_provider = lora_profiles_provider or (lambda: ())
        self._requester = requester
        self._ai_candidates = ai_candidates
        self._sleep = asyncio.sleep
        self._epoch = 0
        self._query_cache: OrderedDict[tuple, tuple[float, dict[str, Any]]] = OrderedDict()
        self._inflight: dict[tuple, asyncio.Task] = {}
        self._refreshes: dict[str, asyncio.Task] = {}
        self._pending: set[asyncio.Task] = set()
        self._refresh_attempted: dict[str, float] = {}
        self._thumb_urls: dict[str, str] = {}
        self._source_health: dict[str, dict[str, Any]] = {}
        self._active_source = ""
        self._active_order: tuple[str, ...] = ()
        self._last_primary_probe = float("-inf")

    def _settings(self) -> Mapping[str, Any]:
        value = self._settings_provider()
        return value if isinstance(value, Mapping) else {}

    def _context(self) -> _Context:
        settings = self._settings().get("character_recognition", {})
        settings = settings if isinstance(settings, Mapping) else {}
        values = settings.get("base_urls") or [settings.get("base_url") or DEFAULT_BASE_URLS[0]]
        return _Context(validate_source_urls(values), self._epoch)

    def _source_order(self, sources: tuple[str, ...]) -> tuple[str, ...]:
        if sources != self._active_order:
            self._active_order = sources
            self._active_source = ""
            self._last_primary_probe = float("-inf")
        now = time.monotonic()
        if self._active_source and self._active_source != sources[0]:
            if now - self._last_primary_probe < PRIMARY_RECHECK_SECONDS:
                return (self._active_source, *(source for source in sources if source != self._active_source))
        self._last_primary_probe = now
        return sources

    def _record_source(self, source: str, attempt: _Context) -> dict[str, Any]:
        row = {
            "base_url": source,
            "status_code": attempt.status_code,
            "reason": attempt.reason,
            "checked_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        if attempt.epoch == self._epoch:
            self._source_health[source] = row
        return row

    def source_status(self) -> dict[str, Any]:
        sources = self._context().sources
        records = [self._source_health.get(source, {"base_url": source, "status_code": None,
                                                     "reason": "", "checked_at": None}) for source in sources]
        reasons = [row["reason"] for row in records]
        return {
            "active_source": self._active_source if sources == self._active_order else "",
            "sources": [dict(row) for row in records],
            "reason": _source_failure_reason(reasons) if all(reasons) else "",
        }

    async def _request(
        self, url: str, *, params: Mapping[str, Any] | None, context: _Context, image: bool = False,
    ) -> CharacterHTTPResponse | None:
        if not _safe_url(url, image=image):
            context.fail("invalid_source")
            return None
        settings = self._settings().get("lora_download", {})
        explicit = settings.get("proxy", "") if isinstance(settings, Mapping) else ""
        proxy, _source = net_env.effective_proxy(str(explicit or ""))
        headers = {"User-Agent": f"WineFox/{VERSION}", "Accept": "image/*" if image else "application/json"}
        limit = _IMAGE_LIMIT if image else _JSON_LIMIT
        for attempt in range(3):
            context.status_code = None
            current_url, current_params = url, params
            for _redirect in range(3):
                if not _safe_url(current_url, image=image):
                    context.fail("invalid_source")
                    return None
                try:
                    async with _limiter():
                        result = await asyncio.wait_for(
                            (self._requester or _http_request)(
                                current_url, params=current_params, headers=headers,
                                proxy=proxy, timeout=REQUEST_TIMEOUT_SECONDS, max_bytes=limit,
                            ),
                            timeout=REQUEST_TIMEOUT_SECONDS,
                        )
                    context.status_code = result.status
                    if len(result.data) > limit:
                        context.fail("invalid_response")
                        return None
                except asyncio.TimeoutError:
                    context.fail("timeout")
                    return None
                except (aiohttp.ClientError, OSError):
                    context.fail("connection_failed")
                    return None
                except (ValueError, TypeError):
                    context.fail("invalid_response")
                    return None
                if result.status in (301, 302, 303, 307, 308):
                    location = result.headers.get("Location") or result.headers.get("location") or ""
                    if not location:
                        context.fail("invalid_response")
                        return None
                    current_url, current_params = urljoin(current_url, location), None
                    continue
                break
            else:
                context.fail("invalid_source")
                return None
            if result.status == 429 and attempt < 2:
                await self._sleep(0.5 * (2 ** attempt))
                continue
            if result.status != 200:
                context.fail({403: "forbidden", 429: "rate_limited"}.get(result.status, "http_error"))
                return None
            return result
        return None

    async def _json_from(
        self, source: str, path: str, params: Mapping[str, Any], context: _Context,
    ) -> list[dict[str, Any]] | None:
        result = await self._request(f"{source}{path}", params=params, context=context)
        if result is None:
            return None
        content_type = result.headers.get("Content-Type", result.headers.get("content-type", "")).lower()
        if content_type and "json" not in content_type:
            context.fail("invalid_response")
            return None
        try:
            value = json.loads(result.data)
        except (ValueError, UnicodeDecodeError):
            context.fail("invalid_response")
            return None
        if not isinstance(value, list):
            context.fail("invalid_response")
            return None
        return [item for item in value[:100] if isinstance(item, dict)]

    async def _json(self, path: str, params: Mapping[str, Any], context: _Context) -> list[dict[str, Any]] | None:
        if context.degraded or context.epoch != self._epoch:
            return None
        reasons: list[str] = []
        for source in self._source_order(context.sources):
            attempt = _Context((source,), context.epoch)
            result = await self._json_from(source, path, params, attempt)
            self._record_source(source, attempt)
            if context.epoch != self._epoch:
                return None
            if result is not None:
                self._active_source = source
                return result
            if attempt.reason not in _SWITCHABLE_FAILURES:
                context.fail(attempt.reason)
                return None
            reasons.append(attempt.reason)
        context.fail(_source_failure_reason(reasons))
        return None

    def _row(self, tag: str):
        safe = _tag(tag)
        return self.db.connection.execute("SELECT * FROM characters WHERE tag=?", (safe,)).fetchone() if safe else None

    def _public(self, row, *, source: str = "cache", matched_name: str = "") -> dict[str, Any]:
        value = dict(row)
        for key in ("zh_names", "other_names", "appearance_tags", "user_zh_names"):
            try:
                value[key] = _strings(json.loads(value.get(key) or "[]"))
            except (ValueError, TypeError):
                value[key] = []
        thumb_path = value.pop("thumb_cache_path", "")
        thumb_available = value.pop("thumb_available", 0)
        cached = bool(thumb_path or thumb_available or value["tag"] in self._thumb_urls)
        value["thumbnail_url"] = f"/api/v1/characters/{quote(value['tag'], safe='')}/thumbnail" if cached else None
        value["source"] = source
        value["matched_name"] = matched_name
        return value

    def get(self, tag: str) -> dict[str, Any] | None:
        row = self._row(tag)
        return self._public(row) if row is not None else None

    def _cached(self) -> list[dict[str, Any]]:
        rows = self.db.connection.execute("SELECT * FROM characters ORDER BY post_count DESC,tag LIMIT 5000").fetchall()
        return [self._public(row) for row in rows]

    @staticmethod
    def _names(item: Mapping[str, Any]) -> list[str]:
        return [str(item["tag"]), str(item["name"]), *_strings(item.get("zh_names")), *_strings(item.get("other_names"))]

    def _local_query(self, query: str, *, exact: bool) -> list[dict[str, Any]]:
        marker = _key(query)
        if not marker:
            return self._cached()
        return [item for item in self._cached()
                if any(marker == _key(name) if exact else marker in _key(name) for name in self._names(item))]

    def _profiles(self) -> list[Mapping[str, Any]]:
        try:
            return [item for item in self._profiles_provider() if isinstance(item, Mapping)][:5000]
        except Exception:
            return []

    def _alias_candidates(self, query: str) -> list[str]:
        marker = _key(query)
        result: list[str] = []
        for profile in self._profiles():
            names = [profile.get("character", ""), *_strings(profile.get("aliases"))]
            if marker not in {_key(name) for name in names}:
                continue
            for name in [*names, *_strings(profile.get("activation_tags")), *_strings(profile.get("trigger_words"))]:
                if not _CJK_RE.search(str(name)) and not _KANA_RE.search(str(name)) and _identity_name(str(name)):
                    if tag := _tag(name):
                        result.append(tag)
        return list(dict.fromkeys(result))[:3]

    def _query_terms(self, prompt: str) -> list[str]:
        names = [name for group, aliases in COMMON_CHARACTER_ALIASES.items() for name in [group, *aliases]]
        for profile in self._profiles():
            names.extend([str(profile.get("character") or ""), *_strings(profile.get("aliases"))])
        matches = [name for name in names if _contains(prompt, name)]
        matches.sort(key=lambda name: (-len(name), name))
        unique: list[str] = []
        for name in matches:
            if not any(name.casefold() in existing.casefold() for existing in unique):
                unique.append(name)
        if unique:
            return unique[:8]
        for part in re.split(r"[,，;；\n、]+|(?:\s+and\s+)", prompt):
            cleaned = re.sub(r"^(?:请|帮我)?(?:画一个|画一张|画|绘制|来张)\s*", "", part.strip())
            if _CJK_RE.search(cleaned):
                for name in re.split(r"在|穿着|穿|戴着|戴|和|与|\s+", cleaned):
                    if _identity_name(name) and 2 <= len(name) <= 24:
                        unique.append(name)
                        break
            elif "_" in cleaned or re.fullmatch(r"[A-Za-z][A-Za-z_().:' -]{2,80}", cleaned):
                if _identity_name(cleaned):
                    unique.append(cleaned)
        return list(dict.fromkeys(unique))[:3]

    async def _tag_rows(self, query: str, context: _Context, *, category: int = 4, partial: bool = False) -> list[dict[str, Any]]:
        candidate = _tag(query)
        if not candidate:
            return []
        rows = await self._json("/tags.json", {
            "search[category]": category,
            "search[name_or_alias_matches]": f"*{candidate}*" if partial else candidate,
            "search[order]": "count", "limit": 20,
        }, context)
        return [row for row in rows or [] if row.get("category") == category and _tag(row.get("name"))]

    async def _hydrate(
        self, tag_row: Mapping[str, Any], context: _Context, *, wiki: Mapping[str, Any] | None = None,
        query: str = "", source: str = "wiki", metadata_only: bool = False,
    ) -> dict[str, Any] | None:
        tag = _tag(tag_row.get("name"))
        if not tag:
            return None
        existing = self.get(tag)
        wiki_available = True
        if wiki is None and not metadata_only:
            pages = await self._json("/wiki_pages.json", {"search[title]": tag, "limit": 1}, context)
            wiki_available = pages is not None
            wiki = next((item for item in pages or [] if item.get("title") == tag), {})
        elif wiki is None:
            wiki_available = False
            wiki = {}
        names = (_strings(existing.get("other_names")) if existing and not wiki_available
                 else _strings(wiki.get("other_names")))
        posts = None if metadata_only else await self._json("/posts.json", {
            "tags": f"{tag} rating:g order:score", "limit": POST_LIMIT,
        }, context)
        safe_posts = [post for post in (posts or [])[:POST_LIMIT] if _safe_character_post(post, tag)]
        solo_posts = [post for post in safe_posts if str(post.get("tag_string_character") or "").split() == [tag]]
        counts = Counter(name for post in solo_posts
                         for name in set(str(post.get("tag_string_general") or "").split())
                         if name in _APPEARANCE_TAGS)
        appearance = [name for name, count in sorted(counts.items(), key=lambda item: (-item[1], item[0]))
                      if len(solo_posts) >= APPEARANCE_MIN_POSTS
                      and count / len(solo_posts) >= APPEARANCE_MIN_FREQUENCY][:APPEARANCE_TAG_LIMIT]
        if posts is None and existing:
            appearance = _strings(existing.get("appearance_tags"))
        works = Counter(name for post in safe_posts
                        for name in set(str(post.get("tag_string_copyright") or "").split()) if _tag(name))
        work_tag = ""
        eligible_works = [name for name, count in sorted(works.items(), key=lambda item: (-item[1], item[0]))
                          if len(safe_posts) >= WORK_MIN_POSTS and count / len(safe_posts) >= WORK_MIN_FREQUENCY]
        for name in eligible_works[:2]:
            verified = await self._tag_rows(name, context, category=3)
            if verified:
                work_tag = _tag(verified[0]["name"])
                break
        if not work_tag and (context.degraded or metadata_only) and existing:
            work_tag = str(existing.get("work_tag") or "")
        thumbnails = [str(post.get("preview_file_url") or "") for post in safe_posts]
        thumbnail_url = next((url for url in thumbnails if _safe_url(url, image=True)), "")
        if context.epoch != self._epoch:
            return None
        user_names = _strings(existing.get("user_zh_names")) if existing else []
        zh_names = [name for name in names if _CJK_RE.search(name) and not _KANA_RE.search(name)]
        if query and _CJK_RE.search(query) and _identity_name(query):
            zh_names.append(query)
        zh_names = list(dict.fromkeys([*zh_names, *user_names]))
        old_row = self._row(tag)
        thumb_path = old_row["thumb_cache_path"] if old_row else ""
        thumb_available = bool(thumbnail_url) if posts is not None else bool(old_row and old_row["thumb_available"])
        fetched_at = float(existing.get("fetched_at") or 0) if existing and not metadata_only else 0
        if not context.degraded and not metadata_only:
            fetched_at = time.time()
        try:
            post_count = max(0, int(tag_row.get("post_count") or 0))
        except (TypeError, ValueError):
            post_count = 0
        with self.db.transaction():
            self.db.connection.execute(
                "INSERT INTO characters(tag,name,work_tag,zh_names,other_names,appearance_tags,"
                "post_count,thumb_cache_path,fetched_at,user_zh_names,thumb_available) VALUES(?,?,?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(tag) DO UPDATE SET name=excluded.name,work_tag=excluded.work_tag,"
                "zh_names=excluded.zh_names,other_names=excluded.other_names,"
                "appearance_tags=excluded.appearance_tags,post_count=excluded.post_count,"
                "fetched_at=excluded.fetched_at,thumb_available=excluded.thumb_available",
                (tag, tag.replace("_", " "), work_tag, json.dumps(zh_names, ensure_ascii=False),
                 json.dumps(names, ensure_ascii=False), json.dumps(appearance), post_count,
                 thumb_path, fetched_at, json.dumps(user_names, ensure_ascii=False), int(thumb_available)),
            )
        if thumbnail_url:
            self._thumb_urls[tag] = thumbnail_url
        elif posts is not None:
            self._thumb_urls.pop(tag, None)
        return self._public(self._row(tag), source=source, matched_name=query)

    async def _online_search(self, query: str, limit: int, *, exact: bool, context: _Context) -> dict[str, Any]:
        selected: dict[str, tuple[dict, Mapping[str, Any] | None, str]] = {}
        alias_rows = await asyncio.gather(*(self._tag_rows(candidate, context) for candidate in self._alias_candidates(query)))
        for rows in alias_rows:
            for row in rows:
                selected[row["name"]] = (row, None, "wiki")
        if not selected and not _CJK_RE.search(query) and not _KANA_RE.search(query):
            for row in await self._tag_rows(query, context):
                selected[row["name"]] = (row, None, "wiki")
        if not selected:
            pages = await self._json("/wiki_pages.json", {
                "search[other_names_match]": query, "limit": 20,
            }, context)
            eligible = [wiki for wiki in (pages or [])[:8]
                        if _key(query) in {_key(name) for name in _strings(wiki.get("other_names"))}]
            wiki_rows = await asyncio.gather(*(self._tag_rows(str(wiki.get("title") or ""), context) for wiki in eligible))
            for wiki, rows in zip(eligible, wiki_rows):
                for row in rows:
                    selected[row["name"]] = (row, wiki, "wiki")
        if not selected and not context.degraded and self._ai_candidates is not None:
            try:
                async with _limiter():
                    candidates = await asyncio.wait_for(self._ai_candidates(query), timeout=REQUEST_TIMEOUT_SECONDS)
            except Exception:
                candidates = []
            for candidate in _strings(candidates, 3):
                for row in await self._tag_rows(candidate, context):
                    selected[row["name"]] = (row, None, "llm")
        if not selected and not exact and not context.degraded and not _CJK_RE.search(query):
            for row in await self._tag_rows(query, context, partial=True):
                selected[row["name"]] = (row, None, "wiki")
        items = []
        selected_values = list(selected.values())[:20]
        ambiguous = len(selected_values) > 1
        for row, wiki, source in selected_values:
            item = await self._hydrate(row, context, wiki=wiki, query=query, source=source, metadata_only=ambiguous)
            if item:
                items.append(item)
        if ambiguous:
            for item in items:
                row, wiki, source = selected[item["tag"]]
                self._schedule_refresh(item, tag_row=row, wiki=wiki, query=query, source=source)
        return {"items": items[:limit], "total": len(selected), "degraded": context.degraded, "reason": context.reason}

    async def _search(self, query: str, *, limit: int, exact: bool, offline: bool = False) -> dict[str, Any]:
        query = _text(query, 120)
        limit = max(1, min(20, int(limit)))
        local = self._local_query(query, exact=exact)
        cached = local[:limit]
        if cached:
            for item in cached:
                item["matched_name"] = query
                if not offline:
                    self._schedule_refresh(item)
            return {"items": cached, "total": len(local), "degraded": offline, "reason": "offline" if offline else ""}
        if offline or not query:
            return {"items": [], "total": 0, "degraded": offline, "reason": "offline" if offline else ""}
        context = self._context()
        profile_signature = hashlib.sha256(json.dumps([
            [profile.get("character"), profile.get("aliases"), profile.get("trigger_words")]
            for profile in self._profiles()
        ], sort_keys=True, default=str).encode("utf-8")).hexdigest()
        key = (context.sources, query.casefold(), limit, exact, profile_signature)
        cached_query = self._query_cache.get(key)
        if cached_query and time.monotonic() - cached_query[0] < _QUERY_TTL:
            return copy.deepcopy(cached_query[1])
        task = self._inflight.get(key)
        if task is None:
            if len(self._pending) >= MAX_PENDING_REQUESTS:
                return {"items": [], "total": 0, "degraded": True, "reason": "busy"}
            task = asyncio.create_task(self._online_search(query, limit, exact=exact, context=context))
            self._inflight[key] = task
            self._pending.add(task)

            def completed(done: asyncio.Task) -> None:
                self._pending.discard(done)
                if self._inflight.get(key) is done:
                    self._inflight.pop(key, None)
                if done.cancelled():
                    return
                try:
                    result = done.result()
                except Exception:
                    return
                if context.epoch == self._epoch:
                    self._query_cache[key] = (time.monotonic(), copy.deepcopy(result))
                    self._query_cache.move_to_end(key)
                    while len(self._query_cache) > _MAX_QUERY_CACHE:
                        self._query_cache.popitem(last=False)

            task.add_done_callback(completed)
        try:
            result = await asyncio.shield(task)
            return copy.deepcopy(result)
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if current is not None and current.cancelling():
                raise
            local = self._local_query(query, exact=exact)[:limit]
            return {"items": local, "total": len(local), "degraded": True, "reason": "configuration_changed"}

    async def search(self, query: str, *, limit: int = 20) -> dict[str, Any]:
        return await self._search(query, limit=limit, exact=False)

    async def recognize(self, prompt: str, *, limit: int = 8, offline: bool = False) -> dict[str, Any]:
        settings = self._settings().get("character_recognition", {})
        if isinstance(settings, Mapping) and settings.get("enabled") is False:
            return {"matches": [], "candidates": [], "degraded": False, "reason": "disabled"}
        prompt = str(prompt or "")[:4000]
        groups: dict[str, list[dict[str, Any]]] = {}
        local_matches = [(item, name, spans) for item in self._cached() for name in self._names(item)
                         if (spans := _match_spans(prompt, name))]
        spans = [span for _item, _name, item_spans in local_matches for span in item_spans]
        named_items: dict[str, tuple[dict[str, Any], list[str]]] = {}
        for item, name, item_spans in local_matches:
            if _unshadowed(item_spans, spans):
                named_items.setdefault(item["tag"], (item, []))[1].append(name)
        for item, item_names in named_items.values():
            names = sorted(item_names, key=len, reverse=True)
            if names:
                item["matched_name"] = names[0]
                groups.setdefault(_key(names[0]), []).append(item)
                if not offline:
                    self._schedule_refresh(item)
        degraded, reason = offline, "offline" if offline else ""
        for query in self._query_terms(prompt):
            if _key(query) in groups or not _unshadowed(_match_spans(prompt, query), spans):
                continue
            result = await self._search(query, limit=8, exact=True, offline=offline)
            degraded = degraded or result["degraded"]
            reason = reason or result["reason"]
            if result["items"]:
                groups.setdefault(_key(query), []).extend(result["items"])
        matches, candidates = [], []
        seen: set[str] = set()
        for items in groups.values():
            items = list({item["tag"]: item for item in items}.values())
            output = matches if len(items) == 1 else candidates
            for item in items:
                if item["tag"] not in seen:
                    seen.add(item["tag"])
                    output.append(item)
        return {"matches": matches[:limit], "candidates": candidates[:20], "degraded": degraded, "reason": reason}

    def _schedule_refresh(
        self, item: Mapping[str, Any], *, tag_row: Mapping[str, Any] | None = None,
        wiki: Mapping[str, Any] | None = None, query: str = "", source: str = "wiki",
    ) -> None:
        tag = str(item["tag"])
        if time.time() - float(item.get("fetched_at") or 0) < CHARACTER_TTL_SECONDS:
            return
        if (
            tag in self._refreshes or len(self._pending) >= MAX_PENDING_REQUESTS
            or time.monotonic() - self._refresh_attempted.get(tag, -3601) < 3600
        ):
            return
        self._refresh_attempted[tag] = time.monotonic()
        task = asyncio.create_task(
            self.refresh(tag) if tag_row is None
            else self._hydrate(tag_row, self._context(), wiki=wiki, query=query, source=source)
        )
        self._refreshes[tag] = task
        self._pending.add(task)

        def completed(done: asyncio.Task) -> None:
            self._pending.discard(done)
            if self._refreshes.get(tag) is done:
                self._refreshes.pop(tag, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(completed)

    async def refresh(self, tag: str) -> dict[str, Any] | None:
        context = self._context()
        rows = await self._tag_rows(tag, context)
        if not rows:
            return self.get(tag)
        return await self._hydrate(rows[0], context)

    async def wait_for_refreshes(self) -> None:
        if self._refreshes:
            await asyncio.gather(*list(self._refreshes.values()), return_exceptions=True)

    def update_zh_names(self, tag: str, names: list[str]) -> dict[str, Any]:
        existing = self.get(tag)
        if existing is None:
            raise KeyError(tag)
        user_names = _strings(names, 16)
        if not isinstance(names, list) or len(names) > 16 or len(user_names) != len(names) or any(not _CJK_RE.search(name) for name in user_names):
            raise ValueError("请填写不超过 16 个有效中文名")
        upstream = [name for name in existing["other_names"] if _CJK_RE.search(name) and not _KANA_RE.search(name)]
        zh_names = list(dict.fromkeys([*upstream, *user_names]))
        with self.db.transaction():
            self.db.connection.execute(
                "UPDATE characters SET zh_names=?,user_zh_names=? WHERE tag=?",
                (json.dumps(zh_names, ensure_ascii=False), json.dumps(user_names, ensure_ascii=False), existing["tag"]),
            )
        self.invalidate()
        return self.get(tag)

    def invalidate(self) -> None:
        self._epoch += 1
        self._query_cache.clear()
        self._refresh_attempted.clear()
        for task in list(self._pending):
            task.cancel()
        self._inflight.clear()
        self._refreshes.clear()

    def clear_cache(self) -> dict[str, int]:
        self.invalidate()
        rows = self.db.connection.execute("SELECT tag,user_zh_names,thumb_cache_path FROM characters").fetchall()
        protected = {row["thumb_cache_path"] for row in rows if row["user_zh_names"] != "[]"}
        removable = {row["thumb_cache_path"] for row in rows
                     if row["user_zh_names"] == "[]" and row["thumb_cache_path"] not in protected}
        moved: list[tuple[Path, Path]] = []
        destination = self.data_root / ".trash" / "character_thumbs" / uuid.uuid4().hex
        try:
            for relative in sorted(removable):
                if not re.fullmatch(r"cache/character_thumbs/[0-9a-f]{64}\.webp", relative):
                    continue
                path = self.data_root / relative
                if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(self.data_root.resolve()):
                    continue
                if not destination.resolve().is_relative_to(self.data_root.resolve()):
                    raise ValueError("缓存恢复目录不可用")
                destination.mkdir(parents=True, exist_ok=True)
                target = destination / path.name
                if target.exists() or target.is_symlink():
                    raise ValueError("缓存恢复目录不可用")
                path.rename(target)
                moved.append((path, target))
            with self.db.transaction():
                cursor = self.db.connection.execute("DELETE FROM characters WHERE user_zh_names='[]'")
                self.db.connection.execute("UPDATE characters SET fetched_at=0")
                preserved = self.db.connection.execute("SELECT COUNT(*) FROM characters").fetchone()[0]
        except Exception:
            for original, target in reversed(moved):
                if not original.exists() and target.is_file() and not target.is_symlink():
                    target.rename(original)
            raise
        self._thumb_urls.clear()
        return {"removed": cursor.rowcount, "preserved": int(preserved)}

    async def test_connection(
        self, base_url: str | None = None, *, base_urls: tuple[str, ...] | None = None,
    ) -> dict[str, Any]:
        context = self._context()
        sources = (validate_base_url(base_url),) if base_url else base_urls or context.sources

        async def probe(source: str) -> dict[str, Any]:
            attempt = _Context((source,), context.epoch)
            result = await self._json_from(source, "/tags.json", {"search[category]": 4, "limit": 1}, attempt)
            return {**self._record_source(source, attempt), "ok": result is not None}

        records = await asyncio.gather(*(probe(source) for source in sources))
        ok = any(row["ok"] for row in records)
        reason = "" if ok else (
            records[0]["reason"] if base_url else _source_failure_reason([row["reason"] for row in records])
        )
        return {"ok": ok, "reason": reason, "active_source": self.source_status()["active_source"], "sources": records}

    @staticmethod
    def _validated_image(data: bytes, mime: str) -> tuple[str, bytes] | None:
        if len(data) > _IMAGE_LIMIT or not _magic_matches(data, mime):
            return None
        dimensions = _parse_image_dimensions(data)
        if not dimensions or not all(60 <= size <= 4096 for size in dimensions):
            return None
        try:
            with Image.open(io.BytesIO(data)) as image:
                image.verify()
            with Image.open(io.BytesIO(data)) as image:
                image.load()
                if image.size != dimensions:
                    return None
                image.thumbnail((160, 160))
                if min(image.size) < 60:
                    return None
                output = io.BytesIO()
                image.convert("RGB").save(output, "WEBP", quality=85)
                return "image/webp", output.getvalue()
        except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
            return None

    async def thumbnail(self, tag: str) -> tuple[str, bytes] | None:
        row = self._row(tag)
        if row is None:
            return None
        relative = str(row["thumb_cache_path"] or "")
        if re.fullmatch(r"cache/character_thumbs/[0-9a-f]{64}\.webp", relative):
            path = self.data_root / relative
            try:
                if path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(self.data_root.resolve()) and path.stat().st_size <= _IMAGE_LIMIT:
                    data = path.read_bytes()
                    if self._validated_image(data, "image/webp"):
                        return "image/webp", data
            except OSError:
                pass
        url = self._thumb_urls.get(str(row["tag"]))
        context = self._context()
        if not url and row["thumb_available"]:
            posts = await self._json("/posts.json", {
                "tags": f"{row['tag']} rating:g order:score", "limit": POST_LIMIT,
            }, context)
            if context.epoch != self._epoch:
                return None
            for post in (posts or [])[:POST_LIMIT]:
                candidate = str(post.get("preview_file_url") or "")
                if (
                    _safe_character_post(post, row["tag"])
                    and _safe_url(candidate, image=True)
                ):
                    url = candidate
                    self._thumb_urls[str(row["tag"])] = url
                    break
        if not url:
            return None
        result = await self._request(url, params=None, context=context, image=True)
        if result is None:
            return None
        mime = result.headers.get("Content-Type", result.headers.get("content-type", "")).split(";", 1)[0].strip().lower()
        validated = self._validated_image(result.data, mime or _infer_mime(result.data))
        if validated is None or context.epoch != self._epoch:
            return None
        mime, data = validated
        directory = self.data_root / "cache" / "character_thumbs"
        path = directory / f"{hashlib.sha256(data).hexdigest()}.webp"
        try:
            if directory.is_symlink() or not directory.resolve().is_relative_to(self.data_root.resolve()):
                return None
            directory.mkdir(parents=True, exist_ok=True)
            if path.is_symlink():
                return None
            if not path.exists():
                path.write_bytes(data)
            with self.db.transaction():
                self.db.connection.execute(
                    "UPDATE characters SET thumb_cache_path=? WHERE tag=?",
                    (path.relative_to(self.data_root).as_posix(), row["tag"]),
                )
        except OSError:
            return None
        return mime, data

    async def stop(self) -> None:
        tasks = list(self._pending)
        self.invalidate()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
