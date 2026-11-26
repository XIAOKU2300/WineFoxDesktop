"""Character API/cache tests use injected transports and never access the network."""
from __future__ import annotations

import asyncio
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch
from urllib.parse import urlparse

from PIL import Image

from desktop_runtime.character_catalog import (
    APPEARANCE_MIN_FREQUENCY,
    APPEARANCE_TAG_LIMIT,
    CharacterCatalogService,
    CharacterHTTPResponse,
    validate_base_url,
)
from winefox_core.storage import Database


def response(payload, *, status=200, headers=None):
    return CharacterHTTPResponse(
        status=status,
        headers=headers or {"Content-Type": "application/json"},
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
    )


def png(width=160, height=160):
    stream = io.BytesIO()
    Image.new("RGB", (width, height), "#8ab9c2").save(stream, format="PNG")
    return stream.getvalue()


class Source:
    def __init__(self):
        self.calls = []
        self.tags = {
            "hatsune_miku": {"name": "hatsune_miku", "category": 4, "post_count": 40000},
            "vocaloid": {"name": "vocaloid", "category": 3, "post_count": 80000},
        }
        self.wikis = {
            "hatsune_miku": {"title": "hatsune_miku", "other_names": ["初音未来", "初音ミク"]},
        }
        self.posts = [{
            "rating": "g", "score": 100 - index, "tag_string_character": "hatsune_miku",
            "tag_string_copyright": "vocaloid",
            "tag_string_general": "aqua_hair aqua_eyes twintails headphones white_shirt beach",
            "preview_file_url": "https://cdn.donmai.us/preview/fixture.png",
        } for index in range(5)]
        self.image = png()

    async def __call__(self, url, **kwargs):
        self.calls.append((url, kwargs))
        params = kwargs.get("params") or {}
        path = urlparse(url).path
        if path == "/tags.json":
            query = params.get("search[name_or_alias_matches]", "")
            tag = self.tags.get(query)
            return response([tag] if tag and str(tag["category"]) == str(params.get("search[category]")) else [])
        if path == "/wiki_pages.json":
            title = params.get("search[title]")
            if title:
                return response([self.wikis[title]] if title in self.wikis else [])
            query = params.get("search[other_names_match]")
            return response([wiki for wiki in self.wikis.values() if query in wiki["other_names"]])
        if path == "/posts.json":
            return response(self.posts)
        if path == "/preview/fixture.png":
            return CharacterHTTPResponse(200, {"Content-Type": "image/png"}, self.image)
        return response([])


class CharacterCatalogTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="winefox_characters_")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = Database(self.root / "test.db")
        self.db.initialize()
        self.addCleanup(self.db.close)
        self.settings = {"character_recognition": {"enabled": True, "base_url": "https://safebooru.donmai.us"}}
        self.source = Source()
        self.profiles = []
        self.ai = AsyncMock(return_value=[])
        self.service = CharacterCatalogService(
            database=self.db, data_root=self.root,
            settings_provider=lambda: self.settings,
            lora_profiles_provider=lambda: self.profiles,
            requester=self.source, ai_candidates=self.ai,
        )
        self.addAsyncCleanup(self.service.stop)

    async def seed_miku(self):
        result = await self.service.search("初音未来")
        self.assertEqual(result["items"][0]["tag"], "hatsune_miku")
        return result["items"][0]

    async def test_chinese_wiki_name_yields_verified_character_and_work(self):
        result = await self.service.recognize("初音未来 在海边")
        self.assertEqual([item["tag"] for item in result["matches"]], ["hatsune_miku"])
        item = result["matches"][0]
        self.assertEqual(item["work_tag"], "vocaloid")
        self.assertEqual(item["matched_name"], "初音未来")
        self.assertEqual(item["source"], "wiki")
        self.assertIn("aqua_hair", item["appearance_tags"])
        self.assertNotIn("white_shirt", item["appearance_tags"])
        self.assertNotIn("beach", item["appearance_tags"])
        self.assertFalse(result["degraded"])
        self.assertLessEqual(len(item["appearance_tags"]), APPEARANCE_TAG_LIMIT)
        self.assertGreaterEqual(APPEARANCE_MIN_FREQUENCY, 0.5)
        posts = next(kwargs for url, kwargs in self.source.calls if urlparse(url).path == "/posts.json")
        self.assertEqual(posts["params"]["limit"], 20)
        self.assertIn("rating:g", posts["params"]["tags"])
        self.assertIn("order:score", posts["params"]["tags"])
        self.assertTrue(item["thumbnail_url"].startswith("/api/v1/characters/"))
        self.assertNotIn("https://", json.dumps(item))

    async def test_t1_profile_alias_is_validated_before_use(self):
        self.profiles.append({"character": "Hatsune Miku", "aliases": ["自定义初音"], "trigger_words": ["hatsune_miku"]})
        result = await self.service.recognize("自定义初音 在海边")
        self.assertEqual([item["tag"] for item in result["matches"]], ["hatsune_miku"])
        self.ai.assert_not_awaited()
        self.assertTrue(any(kwargs["params"].get("search[name_or_alias_matches]") == "hatsune_miku"
                            for _url, kwargs in self.source.calls))

    async def test_cached_chinese_english_and_tag_names_need_no_network(self):
        await self.seed_miku()
        count = len(self.source.calls)
        for prompt in ("初音未来在海边", "Hatsune Miku at the beach", "hatsune_miku, beach"):
            with self.subTest(prompt=prompt):
                result = await self.service.recognize(prompt)
                self.assertEqual(result["matches"][0]["tag"], "hatsune_miku")
                self.assertEqual(result["matches"][0]["source"], "cache")
        self.assertEqual(len(self.source.calls), count)

    async def test_same_alias_multiple_characters_are_candidates_only(self):
        for tag in ("alice_(work_one)", "alice_(work_two)"):
            self.source.tags[tag] = {"name": tag, "category": 4, "post_count": 200}
            self.source.wikis[tag] = {"title": tag, "other_names": ["爱丽丝"]}
        result = await self.service.recognize("爱丽丝 在海边")
        self.assertEqual(result["matches"], [])
        self.assertEqual({item["tag"] for item in result["candidates"]}, {"alice_(work_one)", "alice_(work_two)"})
        self.assertTrue(all(item["matched_name"] == "爱丽丝" for item in result["candidates"]))

    async def test_ambiguous_identities_return_before_optional_post_enrichment(self):
        for tag in ("alice_(work_one)", "alice_(work_two)"):
            self.source.tags[tag] = {"name": tag, "category": 4, "post_count": 200}
            self.source.wikis[tag] = {"title": tag, "other_names": ["爱丽丝"]}
        original = self.service._requester
        entered, release = asyncio.Event(), asyncio.Event()

        async def blocked_posts(url, **kwargs):
            if urlparse(url).path == "/posts.json":
                entered.set()
                await release.wait()
            return await original(url, **kwargs)

        self.service._requester = blocked_posts
        try:
            result = await asyncio.wait_for(self.service.search("爱丽丝", limit=1), 0.3)
            self.assertEqual(len(result["items"]), 1)
            self.assertEqual(result["total"], 2)
            await asyncio.wait_for(entered.wait(), 1)
            local = await self.service.recognize("爱丽丝 在海边", offline=True)
            self.assertEqual(local["matches"], [])
            self.assertEqual(len(local["candidates"]), 2)
        finally:
            release.set()
            await self.service.stop()

    async def test_short_identity_remains_when_separately_named_after_long_identity(self):
        for tag, names in (("miyuki_(example)", ["星野美月"]), ("hoshino_(other)", ["星野"])):
            self.db.connection.execute(
                "INSERT INTO characters(tag,name,zh_names) VALUES(?,?,?)",
                (tag, tag.replace("_", " "), json.dumps(names, ensure_ascii=False)),
            )
        result = await self.service.recognize("星野美月和星野 在海边", offline=True)
        self.assertEqual({item["tag"] for item in result["matches"]}, {"miyuki_(example)", "hoshino_(other)"})

    async def test_nonexistent_ai_tag_is_never_accepted_or_cached(self):
        self.ai.return_value = ["invented_character"]
        result = await self.service.recognize("未知角色 在海边")
        self.assertEqual(result["matches"], [])
        self.assertEqual(result["candidates"], [])
        self.assertIsNone(self.service.get("invented_character"))
        await self.service.recognize("未知角色 在海边")
        self.ai.assert_awaited_once()

    async def test_single_ai_candidate_requires_exact_character_category_validation(self):
        self.ai.return_value = ["hatsune_miku"]
        result = await self.service.recognize("某位虚拟歌手 在海边")
        self.assertEqual(result["matches"][0]["tag"], "hatsune_miku")
        self.assertEqual(result["matches"][0]["source"], "llm")
        self.assertTrue(any(kwargs["params"].get("search[category]") == 4
                            and kwargs["params"].get("search[name_or_alias_matches]") == "hatsune_miku"
                            for _url, kwargs in self.source.calls))

    async def test_official_exact_alias_query_may_return_a_different_canonical_name(self):
        self.source.tags["miku_alias"] = dict(self.source.tags["hatsune_miku"])
        result = await self.service.search("miku_alias")
        self.assertEqual(result["items"][0]["tag"], "hatsune_miku")
        self.assertIsNone(self.service.get("miku_alias"))

    async def test_wrong_category_and_form_variants_are_not_characters(self):
        self.source.tags["not_character"] = {"name": "not_character", "category": 3, "post_count": 100}
        self.source.tags["miku_(outfit)_(vocaloid)"] = {"name": "miku_(outfit)_(vocaloid)", "category": 4, "post_count": 100}
        self.ai.return_value = ["not_character", "miku_(outfit)_(vocaloid)"]
        result = await self.service.recognize("未知名字 在海边")
        self.assertEqual(result["matches"], [])
        self.assertEqual(result["candidates"], [])

    async def test_non_general_posts_do_not_contribute_appearance_or_thumbnails(self):
        self.source.posts = [{
            "rating": "s", "tag_string_character": "hatsune_miku",
            "tag_string_copyright": "vocaloid", "tag_string_general": "red_hair",
            "preview_file_url": "https://cdn.donmai.us/preview/fixture.png",
        }] * 5
        item = await self.seed_miku()
        self.assertEqual(item["appearance_tags"], [])
        self.assertIsNone(item["thumbnail_url"])

    async def test_low_frequency_appearance_and_multi_character_posts_are_ignored(self):
        self.source.posts[0]["tag_string_general"] += " glasses"
        self.source.posts.append({
            "rating": "g", "tag_string_character": "hatsune_miku another_character",
            "tag_string_copyright": "vocaloid", "tag_string_general": "red_hair red_eyes",
        })
        item = await self.seed_miku()
        self.assertNotIn("glasses", item["appearance_tags"])
        self.assertNotIn("red_hair", item["appearance_tags"])

    async def test_multi_character_safe_posts_supply_work_and_thumbnail_but_not_appearance(self):
        for post in self.source.posts:
            post["tag_string_character"] = "hatsune_miku hatsune_miku_(variant) another_character"
        item = await self.seed_miku()
        self.assertEqual(item["work_tag"], "vocaloid")
        self.assertEqual(item["appearance_tags"], [])
        self.assertIsNotNone(item["thumbnail_url"])
        self.service._thumb_urls.clear()
        image = await self.service.thumbnail("hatsune_miku")
        self.assertIsNotNone(image)
        self.assertEqual(image[0], "image/webp")

    async def test_single_safe_post_does_not_establish_a_work(self):
        self.source.tags["watermark_site"] = {"name": "watermark_site", "category": 3, "post_count": 500}
        self.source.posts = self.source.posts[:1]
        self.source.posts[0]["tag_string_copyright"] = "watermark_site"
        item = await self.seed_miku()
        self.assertEqual(item["work_tag"], "")

    async def test_minority_copyright_tag_does_not_establish_a_work(self):
        self.source.tags["watermark_site"] = {"name": "watermark_site", "category": 3, "post_count": 500}
        for index, post in enumerate(self.source.posts):
            post["tag_string_copyright"] = "watermark_site" if index == 0 else ""
        item = await self.seed_miku()
        self.assertEqual(item["work_tag"], "")
        self.assertFalse(any(kwargs["params"].get("search[name_or_alias_matches]") == "watermark_site"
                             for _url, kwargs in self.source.calls))

    async def test_copyright_frequency_uses_all_matching_safe_posts_and_accepts_sixty_percent(self):
        self.source.tags["watermark_site"] = {"name": "watermark_site", "category": 3, "post_count": 500}
        for index, post in enumerate(self.source.posts):
            post["tag_string_copyright"] = "vocaloid" if index < 3 else "watermark_site"
        item = await self.seed_miku()
        self.assertEqual(item["work_tag"], "vocaloid")

    async def test_equal_copyright_frequencies_have_a_deterministic_tag_order(self):
        for tag in ("a_work", "z_work"):
            self.source.tags[tag] = {"name": tag, "category": 3, "post_count": 500}
        for post, copyrights in zip(self.source.posts, ["z_work", "a_work", *["a_work z_work"] * 3]):
            post["tag_string_copyright"] = copyrights
        item = await self.seed_miku()
        self.assertEqual(item["work_tag"], "a_work")

    async def test_user_chinese_names_survive_refresh_and_cache_clear(self):
        await self.seed_miku()
        edited = self.service.update_zh_names("hatsune_miku", ["用户名字"])
        self.assertIn("用户名字", edited["user_zh_names"])
        self.source.wikis["hatsune_miku"]["other_names"] = ["新来源名字"]
        await self.service.refresh("hatsune_miku")
        updated = self.service.get("hatsune_miku")
        self.assertIn("用户名字", updated["zh_names"])
        self.assertIn("新来源名字", updated["zh_names"])
        self.assertNotIn("初音未来", updated["zh_names"])
        self.source.tags["another_character"] = {"name": "another_character", "category": 4, "post_count": 10}
        await self.service.search("another_character")
        result = self.service.clear_cache()
        self.assertEqual(result, {"removed": 1, "preserved": 1})
        self.assertIsNotNone(self.service.get("hatsune_miku"))
        self.assertIsNone(self.service.get("another_character"))

    async def test_user_cannot_create_unverified_tag_by_editing_names(self):
        with self.assertRaises(KeyError):
            self.service.update_zh_names("invented_tag", ["用户名字"])
        self.assertIsNone(self.service.get("invented_tag"))

    async def test_partial_refresh_failure_keeps_previous_verified_metadata(self):
        original = await self.seed_miku()
        original_requester = self.service._requester

        async def failed_metadata(url, **kwargs):
            if urlparse(url).path in ("/wiki_pages.json", "/posts.json"):
                raise OSError("offline")
            return await original_requester(url, **kwargs)

        self.service._requester = failed_metadata
        await self.service.refresh("hatsune_miku")
        current = self.service.get("hatsune_miku")
        self.assertEqual(current["zh_names"], original["zh_names"])
        self.assertEqual(current["appearance_tags"], original["appearance_tags"])
        self.assertEqual(current["work_tag"], original["work_tag"])

    async def test_stale_cache_returns_immediately_and_refreshes_in_background(self):
        await self.seed_miku()
        self.db.connection.execute("UPDATE characters SET fetched_at=0 WHERE tag='hatsune_miku'")
        entered, release = asyncio.Event(), asyncio.Event()
        original = self.service._requester

        async def blocked(*args, **kwargs):
            entered.set()
            await release.wait()
            return await original(*args, **kwargs)

        self.service._requester = blocked
        result = await asyncio.wait_for(self.service.recognize("初音未来 在海边"), 0.3)
        self.assertEqual(result["matches"][0]["source"], "cache")
        await asyncio.wait_for(entered.wait(), 1)
        release.set()
        await self.service.wait_for_refreshes()
        row = self.db.connection.execute("SELECT fetched_at FROM characters WHERE tag='hatsune_miku'").fetchone()
        self.assertGreater(row["fetched_at"], 0)

    async def test_offline_mode_and_failed_requests_preserve_local_results(self):
        await self.seed_miku()
        self.service._requester = AsyncMock(side_effect=OSError("offline"))
        result = await self.service.recognize("初音未来 在海边", offline=True)
        self.assertEqual(result["matches"][0]["tag"], "hatsune_miku")
        self.service._requester.assert_not_awaited()
        result = await self.service.recognize("未收录名字 在海边")
        self.assertEqual(result["matches"], [])
        self.assertTrue(result["degraded"])
        self.assertEqual(result["reason"], "proxy_required")

    async def test_disabled_and_generic_prompt_do_not_call_source_or_ai(self):
        for prompt in ("1girl, green hair, white shirt", "一个白发女孩 在海边"):
            result = await self.service.recognize(prompt)
            self.assertEqual(result["matches"], [])
        self.settings["character_recognition"]["enabled"] = False
        await self.service.recognize("初音未来")
        self.assertEqual(self.source.calls, [])
        self.ai.assert_not_awaited()

    async def test_cache_migration_is_idempotent_and_preserves_existing_data(self):
        await self.seed_miku()
        first = self.db.list_applied_migrations()
        self.db.initialize()
        self.assertEqual(self.db.list_applied_migrations(), first)
        self.assertEqual(self.service.get("hatsune_miku")["post_count"], 40000)

    async def test_cancelled_waiter_leaves_no_finished_inflight_task_and_caches_result(self):
        entered, release = asyncio.Event(), asyncio.Event()

        async def pending(*_args, **_kwargs):
            entered.set()
            await release.wait()
            return {"items": [], "total": 0, "degraded": False, "reason": ""}

        self.service._online_search = AsyncMock(side_effect=pending)
        waiter = asyncio.create_task(self.service.search("unknown_tag"))
        await entered.wait()
        waiter.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await waiter
        release.set()
        await asyncio.sleep(0.01)
        self.assertEqual(self.service._inflight, {})
        await self.service.search("unknown_tag")
        self.service._online_search.assert_awaited_once()

    async def test_config_invalidation_returns_local_fallback_without_cancelling_caller(self):
        entered = asyncio.Event()

        async def pending(*_args, **_kwargs):
            entered.set()
            await asyncio.Event().wait()

        self.service._online_search = AsyncMock(side_effect=pending)
        waiter = asyncio.create_task(self.service.search("unknown_tag"))
        await entered.wait()
        self.service.invalidate()
        result = await asyncio.wait_for(waiter, 1)
        self.assertEqual(result["items"], [])
        self.assertTrue(result["degraded"])
        self.assertFalse(waiter.cancelled())

    async def test_pending_searches_have_a_bound_in_addition_to_request_concurrency(self):
        entered = asyncio.Event()

        async def pending(*_args, **_kwargs):
            entered.set()
            await asyncio.Event().wait()

        self.service._online_search = AsyncMock(side_effect=pending)
        with patch("desktop_runtime.character_catalog.MAX_PENDING_REQUESTS", 2):
            waiters = [asyncio.create_task(self.service.search(f"unknown_{index}")) for index in range(2)]
            try:
                await entered.wait()
                result = await asyncio.wait_for(self.service.search("another_unknown"), 0.3)
                self.assertTrue(result["degraded"])
                self.assertEqual(result["reason"], "busy")
                self.assertEqual(len(self.service._inflight), 2)
            finally:
                self.service.invalidate()
                await asyncio.gather(*waiters, return_exceptions=True)

    async def test_clear_cache_moves_only_recorded_non_user_thumbnails_to_recoverable_storage(self):
        await self.seed_miku()
        await self.service.thumbnail("hatsune_miku")
        row = self.db.connection.execute("SELECT thumb_cache_path FROM characters WHERE tag='hatsune_miku'").fetchone()
        path = self.root / row["thumb_cache_path"]
        original = path.read_bytes()
        result = self.service.clear_cache()
        self.assertEqual(result, {"removed": 1, "preserved": 0})
        self.assertFalse(path.exists())
        moved = list((self.root / ".trash" / "character_thumbs").rglob("*.webp"))
        self.assertEqual(len(moved), 1)
        self.assertEqual(moved[0].read_bytes(), original)

    async def test_clear_cache_preserves_user_thumbnail_and_marks_remote_data_stale(self):
        await self.seed_miku()
        self.service.update_zh_names("hatsune_miku", ["用户中文名"])
        await self.service.thumbnail("hatsune_miku")
        row = self.db.connection.execute("SELECT thumb_cache_path FROM characters WHERE tag='hatsune_miku'").fetchone()
        path = self.root / row["thumb_cache_path"]
        result = self.service.clear_cache()
        self.assertEqual(result, {"removed": 0, "preserved": 1})
        self.assertTrue(path.exists())
        self.assertEqual(self.service.get("hatsune_miku")["fetched_at"], 0)

    async def test_thumbnail_is_decoded_resized_and_stored_as_relative_same_origin_cache(self):
        await self.seed_miku()
        self.source.image = png(320, 200)
        mime, data = await self.service.thumbnail("hatsune_miku")
        self.assertEqual(mime, "image/webp")
        with Image.open(io.BytesIO(data)) as image:
            self.assertEqual(image.size, (160, 100))
        row = self.db.connection.execute("SELECT thumb_cache_path FROM characters WHERE tag='hatsune_miku'").fetchone()
        self.assertTrue(row["thumb_cache_path"].startswith("cache/character_thumbs/"))
        self.assertFalse(Path(row["thumb_cache_path"]).is_absolute())
        self.assertNotIn("https://", row["thumb_cache_path"])

    async def test_unopened_thumbnail_remains_available_after_restart(self):
        original = await self.seed_miku()
        self.assertIsNotNone(original["thumbnail_url"])
        restarted = CharacterCatalogService(
            database=self.db, data_root=self.root, settings_provider=lambda: self.settings, requester=self.source,
        )
        self.addAsyncCleanup(restarted.stop)
        self.assertIsNotNone(restarted.get("hatsune_miku")["thumbnail_url"])
        image = await restarted.thumbnail("hatsune_miku")
        self.assertEqual(image[0], "image/webp")

    async def test_public_character_never_exposes_internal_thumbnail_fields(self):
        await self.seed_miku()
        await self.service.thumbnail("hatsune_miku")
        public = self.service.get("hatsune_miku")
        self.assertNotIn("thumb_cache_path", public)
        self.assertNotIn("thumb_available", public)
        self.assertIsNotNone(public["thumbnail_url"])

    async def test_clearing_cache_during_thumbnail_recovery_does_not_recreate_image_bytes(self):
        await self.seed_miku()
        self.service._thumb_urls.clear()
        entered, release = asyncio.Event(), asyncio.Event()
        original = self.service._requester

        async def blocked_posts(url, **kwargs):
            if urlparse(url).path == "/posts.json":
                entered.set()
                await release.wait()
            return await original(url, **kwargs)

        self.service._requester = blocked_posts
        pending = asyncio.create_task(self.service.thumbnail("hatsune_miku"))
        try:
            await asyncio.wait_for(entered.wait(), 1)
            self.service.clear_cache()
            release.set()
            self.assertIsNone(await pending)
            self.assertIsNone(self.service.get("hatsune_miku"))
            self.assertEqual(list((self.root / "cache").rglob("*.webp")), [])
        finally:
            release.set()
            await asyncio.gather(pending, return_exceptions=True)

    async def test_5_by_160_thumbnail_and_bad_magic_are_rejected(self):
        await self.seed_miku()
        self.source.image = png(5, 160)
        self.assertIsNone(await self.service.thumbnail("hatsune_miku"))
        self.source.image = b"<html>not an image</html>"
        self.assertIsNone(await self.service.thumbnail("hatsune_miku"))
        row = self.db.connection.execute("SELECT thumb_cache_path FROM characters WHERE tag='hatsune_miku'").fetchone()
        self.assertEqual(row["thumb_cache_path"], "")

    async def test_thumbnail_that_becomes_too_narrow_at_preview_size_is_rejected(self):
        await self.seed_miku()
        self.source.image = png(60, 2000)
        self.assertIsNone(await self.service.thumbnail("hatsune_miku"))

    async def test_unsafe_thumbnail_and_redirect_hosts_never_reach_transport(self):
        self.source.posts[0]["preview_file_url"] = "http://127.0.0.1/private"
        self.source.posts = self.source.posts[:1]
        item = await self.seed_miku()
        self.assertIsNone(item["thumbnail_url"])
        self.assertIsNone(await self.service.thumbnail("hatsune_miku"))
        self.assertFalse(any("127.0.0.1" in url for url, _kwargs in self.source.calls))

        self.source.posts[0]["preview_file_url"] = "https://cdn.donmai.us/preview/fixture.png"
        await self.service.refresh("hatsune_miku")
        requests = []

        async def redirected(url, **kwargs):
            requests.append(url)
            return CharacterHTTPResponse(302, {"Location": "http://127.0.0.1/private"}, b"")

        self.service._requester = redirected
        self.assertIsNone(await self.service.thumbnail("hatsune_miku"))
        self.assertEqual(requests, ["https://cdn.donmai.us/preview/fixture.png"])

    async def test_request_timeout_proxy_and_self_identifying_agent(self):
        with patch("desktop_runtime.character_catalog.net_env.effective_proxy", return_value=("http://127.0.0.1:7890", "explicit")):
            await self.service.test_connection()
        _url, kwargs = self.source.calls[0]
        self.assertEqual(kwargs["timeout"], 10.0)
        self.assertEqual(kwargs["proxy"], "http://127.0.0.1:7890")
        self.assertTrue(kwargs["headers"]["User-Agent"].startswith("WineFox/"))
        self.assertNotIn("Chrome", kwargs["headers"]["User-Agent"])
        self.service._requester = AsyncMock(side_effect=asyncio.TimeoutError())
        self.assertFalse((await self.service.test_connection())["ok"])

    async def test_429_retries_with_bounded_exponential_backoff(self):
        self.service._requester = AsyncMock(side_effect=[
            response({}, status=429), response({}, status=429), response([]),
        ])
        self.service._sleep = AsyncMock()
        self.assertTrue((await self.service.test_connection(base_url="https://safebooru.donmai.us"))["ok"])
        self.assertEqual(self.service._requester.await_count, 3)
        waits = [call.args[0] for call in self.service._sleep.call_args_list]
        self.assertEqual(waits, [0.5, 1.0])

    async def test_request_concurrency_is_global_across_service_instances(self):
        active = peak = 0

        async def observed(_url, **_kwargs):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            await asyncio.sleep(0.01)
            active -= 1
            return response([])

        self.service._requester = observed
        other = CharacterCatalogService(
            database=self.db, data_root=self.root, settings_provider=lambda: self.settings, requester=observed,
        )
        self.addAsyncCleanup(other.stop)
        await asyncio.gather(*(service.test_connection() for service in [self.service, other] * 6))
        self.assertLessEqual(peak, 4)
        self.assertGreater(peak, 1)

    def test_data_source_is_limited_to_official_https_origins(self):
        self.assertEqual(validate_base_url("https://safebooru.donmai.us/"), "https://safebooru.donmai.us")
        self.assertEqual(validate_base_url("https://danbooru.donmai.us"), "https://danbooru.donmai.us")
        for value in (
            "http://danbooru.donmai.us", "https://danbooru.donmai.us:8443",
            "https://user:pass@danbooru.donmai.us", "https://danbooru.donmai.us/tags.json",
            "https://danbooru.donmai.us?token=fixture", "https://danbooru.donmai.us#fragment",
            "https://127.0.0.1", "https://danbooru.donmai.us.example.invalid",
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_base_url(value)


if __name__ == "__main__":
    unittest.main()
