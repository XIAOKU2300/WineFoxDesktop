"""本地库编排服务：列表/详情/编辑/删除/隔离/恢复/匹配预览。"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import shutil
import time
from pathlib import Path
from typing import Any, Callable, Mapping

from desktop_backend.errors import AppError
from winefox_core.lora_identity import clean_alias, expand_aliases, extract_identity_candidates, normalize_key
from winefox_core.lora_binding import LoraNameIndex, lora_path_key, text_list
from winefox_core.lora_service import (
    LoraService,
    LoraProfile,
    SUPPORTED_MODEL_FAMILIES,
    normalize_lora_key,
    valid_lora_strength,
)
from winefox_core.storage_models import (
    json_dumps,
    normalize_relative_path,
    utcnow_iso,
    validate_public_json,
)
from .lora_profiles import PROMPT_MATCH_LIMIT

logger = logging.getLogger("winefox.runtime.lora_library")

#: 本地权重文件候选来源子目录（相对 data_root）；deleted_loras / .winefox-quarantine
#: 不在候选，防止误找回已隔离文件。
_SOURCE_SUBDIRS = ("models/loras", "loras", "imports", "legacy")
_DELETED_DIR_NAME = "deleted_loras"
_QUARANTINE_DIR_NAME = ".winefox-quarantine"
_MAX_LIST = 2000
MATCH_REASONS = {
    "no_candidates": "没有匹配的角色 LoRA",
    "ambiguous": "同名候选不唯一，请在 LoRA 库中选择",
    "disabled": "匹配的 LoRA 已禁用、隔离或缺失",
    "not_in_inventory": "匹配的 LoRA 不在 ComfyUI 列表中",
    "family_mismatch": "匹配的 LoRA 属于其他模型族",
    "confirmation_required": "检测到可能的角色 LoRA，确认后可用它重画",
    "removed": "已按你的选择移除自动 LoRA",
    "profiles_changed": "LoRA 档案已更新，请重新匹配",
}


def _bounded_text(value: Any, limit: int) -> str:
    return re.sub(r"\s+", " ", str(value or "").strip())[:limit]


def _public_text(value: Any, limit: int = 200) -> str:
    """脱敏公开文本：命中 URL/凭据/绝对路径/穿越/网络路径模式的字符串一律置空。"""
    text = re.sub(r"\s+", " ", str(value or "").strip())
    if not text:
        return ""
    if re.search(r"(?i)https?://|www\.|ftp://|file://|token=|api[_-]?key|authorization|cookie", text):
        return ""
    if re.search(r"(?i)(?:[a-z]:[\\/]|\\\\|^[\\/]|\.\.|//)", text):
        return ""
    return text[:limit]


def _split_list(value: Any):
    if value is None:
        return None
    return text_list(value)


def _clean_list(values: Any) -> list[str]:
    """逐个 clean_alias 清洗并去重（保留顺序）。"""
    result: list[str] = []
    seen: set[str] = set()
    for item in _split_list(values) or []:
        cleaned = clean_alias(str(item))
        if not cleaned:
            continue
        marker = normalize_key(cleaned)
        if marker and marker not in seen:
            seen.add(marker)
            result.append(cleaned)
    return result


# How many installed LoRAs the prompt AI may choose from in one request.
LLM_CANDIDATE_LIMIT = 300
LLM_MATCH_TIMEOUT_SECONDS = 10.0


def _text_pieces(text: str) -> set[str]:
    """Latin words plus CJK character pairs, for a cheap overlap score."""
    text = str(text or "").lower()
    pieces = set(re.findall(r"[a-z0-9]{3,}", text))
    for run in re.findall(r"[\u3040-\u30ff\u3400-\u9fff]{2,}", text):
        pieces.update(run[index:index + 2] for index in range(len(run) - 1))
    return pieces


class LoraLibraryService:
    """本地库编排服务。删除只删索引且文件移入可恢复目录；隔离可恢复且仅回原位。"""

    def __init__(
        self,
        *,
        db,
        data_root: Path,
        asset_store,
        profile_store,
        service_factory: Callable | None = None,
        on_profiles_changed: Callable | None = None,
        settings_fn: Callable[[], Any] | None = None,
        llm_service: Any = None,
        preview_service: Any = None,
        civitai_client_factory: Callable[..., Any] | None = None,
        profile_refiner: Any = None,
        local_connection: Callable[[], bool] | None = None,
    ) -> None:
        self._db = db
        self.data_root = Path(data_root)
        self.asset_store = asset_store
        self.profile_store = profile_store
        self.service_factory = service_factory
        self.on_profiles_changed = on_profiles_changed
        self.settings_fn = settings_fn
        self.llm_service = llm_service
        self.preview_service = preview_service
        self.civitai_client_factory = civitai_client_factory
        self.profile_refiner = profile_refiner
        self._local_connection = local_connection
        self._preview_backfilled: set[int] = set()

    # -- 配置 ----------------------------------------------------------------

    def _settings(self) -> dict[str, Any]:
        if self.settings_fn is None:
            return {}
        try:
            snapshot = self.settings_fn()
            if not isinstance(snapshot, Mapping):
                return {}
            value = snapshot.get("lora_download")
            return dict(value) if isinstance(value, Mapping) else {}
        except Exception:
            return {}

    def _local_dir_root(self) -> Path | None:
        """解析配置的 local_dir 固定根目录；未配置/非法返回 None。"""
        raw = str(self._settings().get("local_dir") or "").strip()
        if not raw:
            return None
        try:
            return Path(os.path.expandvars(os.path.expanduser(raw))).resolve()
        except (OSError, ValueError):
            return None

    def _require_local_file_management(self, asset: Any) -> None:
        """Bridge/remote mode has no file-management protocol by design."""
        settings = self._settings()
        mode = str(settings.get("mode") or "auto").strip().lower()
        source = str(getattr(asset, "source", "") or "").strip().lower()
        if (
            (self._local_connection is not None and not self._local_connection())
            or mode == "comfyui_bridge"
            or source == "comfyui_bridge"
            or (source == "inventory" and self._local_dir_root() is None)
        ):
            raise AppError(
                403,
                "LORA_BRIDGE_FILE_MANAGEMENT_DISABLED",
                "Bridge 模式仅允许下载和读取，暂不允许隔离、恢复或删除远端文件",
            )

    # -- 服务构造 ------------------------------------------------------------

    def _build_service(self) -> LoraService:
        """构造匹配服务：优先注入的 service_factory，否则从 profile_store 加载。"""
        if self.service_factory is not None:
            return self.service_factory()
        return LoraService(self._load_profile_map())

    def _load_profile_map(self) -> dict[str, dict[str, dict[str, Any]]]:
        data: dict[str, dict[str, dict[str, Any]]] = {}
        for family in SUPPORTED_MODEL_FAMILIES:
            data[family] = {
                rec.display_key: dict(rec.profile or {})
                for rec in self.profile_store.get_family(family)
            }
        return data

    # -- 档案关联 ------------------------------------------------------------

    def _profile_for_asset(self, asset: Any) -> tuple[Any, dict[str, Any]]:
        records = self.profile_store.get_family(asset.model_family)
        names = [str(rec.profile.get("lora") or rec.profile.get("lora_name") or "") for rec in records]
        requested = asset.comfy_key or asset.filename
        wanted = LoraNameIndex(names).resolve(requested, allow_legacy_target=True)
        if wanted and lora_path_key(wanted) != lora_path_key(requested):
            if "/" in lora_path_key(wanted):
                return None, {}
            inventory = LoraNameIndex(
                item.comfy_key or item.filename
                for item in self.asset_store.list(model_family=asset.model_family, limit=_MAX_LIST)
            )
            if lora_path_key(inventory.resolve(wanted)) != lora_path_key(requested):
                return None, {}
        for rec in records:
            profile = dict(rec.profile or {})
            if wanted and lora_path_key(profile.get("lora") or profile.get("lora_name") or "") == lora_path_key(wanted):
                return rec, profile
        return None, {}

    # -- 公开安全字段 ---------------------------------------------------------

    def _asset_public(self, asset: Any) -> dict[str, Any]:
        rec, profile = self._profile_for_asset(asset)
        lp = LoraProfile.from_dict(rec.display_key if rec else "", profile, family=asset.model_family) if profile else None
        identity = extract_identity_candidates(profile) if profile else None
        info = dict(asset.info or {})
        character = str(lp.character if lp else (identity.character if identity else "")).strip()
        aliases = list(lp.aliases if lp is not None else (identity.aliases if identity else []))
        triggers = list(lp.trigger_words if lp else [])
        role = list(lp.role_terms if lp else [])
        name = str(asset.display_name or character or Path(asset.filename).stem)
        base_model = str(profile.get("base_model") or info.get("base_model") or "").strip()
        return {
            "id": asset.id,
            "model_id": asset.model_id,
            "version_id": asset.version_id,
            "name": _public_text(name, 200),
            "family": asset.model_family,
            "filename": _public_text(asset.filename, 200),
            "comfy_key": _public_text(asset.comfy_key, 200),
            "character": _public_text(character, 100),
            "aliases": [_public_text(item, 100) for item in aliases if _public_text(item, 100)],
            "has_chinese_name": bool(re.search(r"[\u3400-\u9fff]", " ".join([character, *aliases]))),
            "strength_model": valid_lora_strength(profile.get("strength_model")) or .75,
            "strength_clip": valid_lora_strength(profile.get("strength_clip")) or .75,
            "triggers": [_public_text(item, 100) for item in triggers if _public_text(item, 100)],
            "trigger_candidates": [_public_text(item, 100) for item in text_list(profile.get("suggested_trigger_words")) if _public_text(item, 100)],
            "role": [_public_text(item, 100) for item in role if _public_text(item, 100)],
            "preview": _public_text(asset.preview_key, 200) or None,
            "state": asset.state,
            "base_model": _public_text(base_model, 80),
            "disabled": asset.disabled,
            "disabled_reason": _public_text(asset.disable_reason, 200) or None,
            "score": round(float(identity.confidence), 3) if identity else None,
            "source": _public_text(asset.source, 60),
            "quarantine_relpath": _public_text(asset.quarantine_relpath, 200) or None,
            "quarantine_reason": _public_text(info.get("quarantine_reason"), 200) or None,
            "created_at": asset.created_at,
            "updated_at": asset.updated_at,
            "installed_at": asset.installed_at,
            "nsfw": bool(info.get("nsfw")),
        }

    def _require_asset(self, asset_id: int) -> Any:
        asset = self.asset_store.get_by_id(int(asset_id))
        if asset is None:
            raise AppError(404, "LORA_ASSET_NOT_FOUND", f"LoRA 资产不存在: {asset_id}")
        return asset

    # -- 列表 / 详情 ---------------------------------------------------------

    def list(self, family: str | None = None, *, include_quarantined: bool = False) -> list[dict]:
        records = self.asset_store.list(
            model_family=family,
            state=None,
            include_disabled=True,
            limit=_MAX_LIST,
            offset=0,
        )
        if not include_quarantined:
            records = [r for r in records if r.state != "quarantined"]
        self._schedule_preview_backfill(records)
        return [self._asset_public(r) for r in records]

    def remote_view(self, family: str | None, inventory: list[str], *, online: bool) -> dict[str, Any]:
        names: dict[str, str] = {}
        for raw_name in inventory:
            try:
                name = normalize_relative_path(raw_name.replace("\\", "/"))
            except (AttributeError, ValueError):
                continue
            if name and _public_text(name, 200) == name:
                names.setdefault(lora_path_key(name), name)
        records = self.asset_store.list(include_disabled=True, limit=_MAX_LIST)
        items, hidden = [], []
        for record in records:
            key = lora_path_key(record.comfy_key or record.filename)
            if key in names and (not family or record.model_family == family) and record.state != "quarantined":
                items.append(self._asset_public(record))
            elif online and key not in names and record.source == "local":
                hidden.append({"filename": _public_text(record.filename, 200), "family": record.model_family})
        known = {lora_path_key(item["comfy_key"] or item["filename"]) for item in items}
        remote_items = [
            {"filename": name, "name": name.rsplit("/", 1)[-1], "family": "any", "source": "remote"}
            for key, name in names.items() if key not in known
        ]
        return {"items": items, "remote_items": remote_items, "hidden_local": hidden, "hidden_local_count": len(hidden)}

    def _schedule_preview_backfill(self, records: list) -> None:
        """旧版本安装的资产可能没有预览：后台按 Civitai 版本信息补全缩略图。

        每次列表最多补 3 个，避免一次性打爆 Civitai；结果落盘缓存，刷新后可见。
        """
        if self.preview_service is None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        pending = [
            r for r in records
            if r.preview_key is None
            and getattr(r, "version_id", None)
            and str(r.version_id).isdigit()
            and r.id not in self._preview_backfilled
        ][:3]
        for record in pending:
            self._preview_backfilled.add(record.id)
            loop.create_task(self._backfill_one_preview(record))

    async def _backfill_one_preview(self, record) -> None:
        if self.civitai_client_factory is None:
            return
        try:
            from civitai_api import CivitaiClient

            from . import net_env

            settings = self._settings()
            await net_env.ensure_probed(str(settings.get("proxy") or ""))
            proxy, _src = net_env.effective_proxy(str(settings.get("proxy") or ""))
            token = ""
            if self.settings_fn is not None:
                # secret 不在 settings 快照里，交由 engine 注入的工厂处理凭据。
                token = ""
            client = self.civitai_client_factory(
                api_token=token, proxy=proxy, timeout=45
            ) or CivitaiClient(api_token=token, proxy=proxy, timeout=45)
            version = await client.get_model_version(int(record.version_id))
            images = [i for i in (version.get("images") or []) if isinstance(i, dict)]
            image_url = ""
            for image in images:
                url = str(image.get("url") or "").strip()
                if url:
                    image_url = url
                    break
            if not image_url:
                return
            key = self.preview_service.register("", image_url, source="civitai")
            if not key:
                return
            await self.preview_service.fetch(str(key))
            self.asset_store.set_preview(record.id, str(key))
        except Exception:
            # 补图是尽力而为：失败不再重试本次会话（_preview_backfilled 已标记）。
            return

    def get(self, asset_id: int) -> dict:
        return self._asset_public(self._require_asset(asset_id))

    # -- 编辑 ----------------------------------------------------------------

    def update(
        self,
        asset_id: int,
        *,
        aliases=None,
        role=None,
        triggers=None,
        disabled=None,
        strength_model=None,
        strength_clip=None,
    ) -> dict:
        strengths = {}
        for name, value in (("strength_model", strength_model), ("strength_clip", strength_clip)):
            if value is not None:
                if type(value) not in (int, float) or valid_lora_strength(value) is None:
                    raise AppError(422, "LORA_STRENGTH_INVALID", "LoRA 默认强度必须大于 0 且不超过 1.5")
                strengths[name] = float(value)
        asset = self._require_asset(asset_id)
        rec, profile = self._profile_for_asset(asset)
        if not profile:
            key = Path(asset.filename).stem
            if self.profile_store.get(asset.model_family, key) is not None:
                key = asset.comfy_key or asset.filename
                suffix = 2
                while self.profile_store.get(asset.model_family, key) is not None:
                    key = f"{asset.filename}#{suffix}"
                    suffix += 1
            profile = {
                "lora": asset.comfy_key or asset.filename,
                "character": "",
                "aliases": [],
                "trigger_words": [],
                "role_terms": [],
                "source": "local",
                "name": str(asset.display_name or Path(asset.filename).stem),
            }
        else:
            key = rec.display_key
        profile.update(strengths)
        if aliases is not None:
            profile["aliases"] = _clean_list(aliases)
            profile["aliases_authoritative"] = True
        if role is not None:
            profile["role_terms"] = _clean_list(role)
        if triggers is not None:
            profile["trigger_words"] = text_list(triggers)
            profile["trigger_source"] = "user"
        if not str(profile.get("character") or "").strip():
            identity = extract_identity_candidates(profile)
            if identity and identity.character:
                profile["character"] = identity.character
        self.profile_store.save(asset.model_family, key, profile)
        if disabled is not None:
            if bool(disabled):
                self.asset_store.set_disabled(asset_id, reason="用户禁用")
            else:
                self.asset_store.clear_disabled(asset_id)
        if self.on_profiles_changed is not None:
            self.on_profiles_changed()
        return self.get(asset_id)

    # -- 隔离 / 恢复 / 删除 --------------------------------------------------

    def _source_dirs(self) -> list[Path]:
        """候选来源目录：优先 local_dir（下载/隔离需明确配置的本地根）。"""
        dirs: list[Path] = []
        local_root = self._local_dir_root()
        if local_root is not None:
            for sub in ("models/loras", "loras", ""):
                d = local_root / sub if sub else local_root
                if d.is_dir():
                    dirs.append(d)
                    break  # Never recursively import checkpoints from a ComfyUI root.
        for sub in _SOURCE_SUBDIRS:
            d = self.data_root / sub
            if d.is_dir():
                dirs.append(d)
        return dirs

    def _source_base(self) -> Path:
        for base in self._source_dirs():
            return base
        local_root = self._local_dir_root()
        if local_root is not None:
            return local_root
        base = self.data_root / "models" / "loras"
        try:
            base.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        return base

    def _locate_source_file(self, asset: Any) -> Path | None:
        """在候选来源目录中定位资产权重文件；找不到返回 None。"""
        wanted = normalize_lora_key(asset.filename)
        for base in self._source_dirs():
            try:
                direct = base / asset.filename
                if direct.is_file() and direct.stat().st_size > 0:
                    return direct
            except OSError:
                pass
            try:
                found = LoraService._find_local_lora_file(base, asset.filename)
                if found is not None:
                    return found
            except Exception:
                continue
        return None

    def _deleted_dir(self) -> Path:
        return self.data_root / _DELETED_DIR_NAME

    def _unique_relpath(self, root: Path, relpath: str) -> str:
        if not (root / relpath).exists():
            return relpath
        prefix = relpath[: relpath.rfind("/") + 1]
        name = relpath[relpath.rfind("/") + 1:]
        for index in range(1, 1000):
            candidate = f"{prefix}{index}_{name}"
            if not (root / candidate).exists():
                return candidate
        return relpath

    def _quarantine_root_for(self, src: Path) -> tuple[Path, str]:
        """返回 (隔离根, 标记)：源在 local_dir 下用 local_dir，否则 data_root。"""
        local_root = self._local_dir_root()
        if local_root is not None:
            try:
                if src.resolve().is_relative_to(local_root.resolve()):
                    return local_root, "local"
            except (OSError, ValueError):
                pass
        return self.data_root, "data"

    def _root_for_quarantine(self, asset: Any) -> Path:
        info = dict(asset.info or {})
        if str(info.get("quarantine_root") or "").strip().lower() == "local":
            local_root = self._local_dir_root()
            if local_root is not None:
                return local_root
        return self.data_root

    def quarantine(self, asset_id: int, reason: str = "") -> dict:
        """先移动权重文件到同磁盘 .winefox-quarantine，成功才提交 DB 隔离状态。

        文件不在本地目录或移动失败：抛错且 DB 保持原状（不显示已隔离）。
        """
        asset = self._require_asset(asset_id)
        self._require_local_file_management(asset)
        if asset.state == "quarantined":
            raise AppError(409, "LORA_ALREADY_QUARANTINED", "LoRA 已处于隔离状态")
        src = self._locate_source_file(asset)
        if src is None:
            raise AppError(409, "LORA_QUARANTINE_FILE_MISSING", "权重文件不在本地目录，无法隔离")
        root, marker = self._quarantine_root_for(src)
        root_resolved = root.resolve()
        try:
            original_relpath = src.resolve().relative_to(root_resolved).as_posix()
        except ValueError as exc:
            raise AppError(400, "LORA_QUARANTINE_PATH_UNSAFE", "LoRA 源文件不在受管目录内") from exc
        original_relpath = normalize_relative_path(
            original_relpath, name="original_relpath"
        )
        stamp = int(time.time())
        relpath = f"{_QUARANTINE_DIR_NAME}/{stamp}_{asset.filename}"
        try:
            (root / _QUARANTINE_DIR_NAME).mkdir(parents=True, exist_ok=True)
            relpath = self._unique_relpath(root, relpath)
            shutil.move(str(src), str(root / relpath))
        except Exception as exc:
            logger.warning("LoRA 隔离移动文件失败 asset=%s: %s", asset_id, exc)
            raise AppError(409, "LORA_QUARANTINE_MOVE_FAILED", "权重文件移动失败，未标记隔离") from exc
        try:
            with self._db.transaction():
                self.asset_store.quarantine(asset_id, relpath)
                reason = _public_text(reason, 200)
                if reason:
                    self._set_info_field(asset_id, "quarantine_reason", reason)
                self._set_info_field(asset_id, "quarantine_root", marker)
                self._set_info_field(asset_id, "original_relpath", original_relpath)
        except Exception as exc:
            try:
                shutil.move(str(root / relpath), str(src))
            except Exception:
                logger.exception("LoRA 隔离 DB 失败且文件回滚失败 asset=%s", asset_id)
                raise AppError(
                    500,
                    "LORA_QUARANTINE_ROLLBACK_FAILED",
                    "隔离记录失败且文件无法自动复原，请检查隔离目录",
                ) from exc
            raise AppError(500, "LORA_QUARANTINE_DB_FAILED", "隔离记录失败，文件已恢复原位") from exc
        updated = self._asset_public(self._require_asset(asset_id))
        if self.on_profiles_changed is not None:
            self.on_profiles_changed()
        return updated

    def restore(self, asset_id: int) -> dict:
        """先移动隔离文件回原位，成功才提交 DB 恢复状态。

        隔离文件不存在或移动失败：保持隔离状态并抛错。
        """
        asset = self._require_asset(asset_id)
        self._require_local_file_management(asset)
        if asset.state != "quarantined" or not asset.quarantine_relpath:
            raise AppError(409, "LORA_NOT_QUARANTINED", "LoRA 不在隔离状态，无法恢复")
        root = self._root_for_quarantine(asset)
        root_resolved = root.resolve()
        quarantined = (root / asset.quarantine_relpath).resolve(strict=False)
        if not quarantined.is_relative_to(root_resolved) or quarantined == root_resolved:
            raise AppError(400, "LORA_RESTORE_PATH_UNSAFE", "隔离路径越界，拒绝恢复")
        if not quarantined.is_file():
            raise AppError(409, "LORA_RESTORE_FILE_MISSING", "隔离文件不存在，保持隔离状态")
        info = dict(asset.info or {})
        original_relpath = normalize_relative_path(
            str(info.get("original_relpath") or asset.filename),
            name="original_relpath",
        )
        base = root_resolved
        target = (base / original_relpath).resolve(strict=False)
        if not target.is_relative_to(base) or target == base:
            raise AppError(400, "LORA_RESTORE_TARGET_UNSAFE", "恢复目标越界，拒绝恢复")
        if target.exists():
            raise AppError(409, "LORA_RESTORE_TARGET_EXISTS", "原位置已有同名文件，拒绝覆盖")
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(quarantined), str(target))
        except Exception as exc:
            logger.warning("LoRA 恢复移动文件失败 asset=%s: %s", asset_id, exc)
            raise AppError(409, "LORA_RESTORE_MOVE_FAILED", "权重文件恢复失败，保持隔离状态") from exc
        try:
            updated = self.asset_store.restore(asset_id)
        except Exception as exc:
            try:
                quarantined.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(target), str(quarantined))
            except Exception:
                logger.exception("LoRA 恢复 DB 失败且文件回滚失败 asset=%s", asset_id)
                raise AppError(
                    500,
                    "LORA_RESTORE_ROLLBACK_FAILED",
                    "恢复记录失败且文件无法退回隔离目录，请检查文件位置",
                ) from exc
            raise AppError(500, "LORA_RESTORE_DB_FAILED", "恢复记录失败，文件仍保持隔离") from exc
        result = self._asset_public(updated)
        if self.on_profiles_changed is not None:
            self.on_profiles_changed()
        return result

    def delete(self, asset_id: int) -> None:
        """仅作内部兼容（删除即隔离复用）；UI/API 不暴露永久删除。"""
        raise AppError(
            405,
            "LORA_PERMANENT_DELETE_DISABLED",
            "永久删除已禁用；请使用隔离功能，以便之后恢复",
        )

    def _set_info_field(self, asset_id: int, key: str, value: Any) -> None:
        asset = self.asset_store.get_by_id(int(asset_id))
        if asset is None:
            return
        info = dict(asset.info or {})
        info[key] = value
        validate_public_json(info, name="info")
        with self._db.transaction():
            self._db.connection.execute(
                "UPDATE lora_assets SET info = ?, updated_at = ? WHERE id = ?",
                (json_dumps(info), utcnow_iso(), int(asset_id)),
            )

    # -- 本机目录扫描登记 ------------------------------------------------------

    _SCAN_SUFFIXES = (".safetensors", ".ckpt", ".pt")

    async def scan_local_dir(self) -> dict:
        """扫描本机 LoRA 目录（local_dir / ComfyUI 根目录推导 / 应用数据目录），
        把已有权重文件登记进本地库并尽量关联角色档案。幂等：已登记的跳过。
        """
        self._require_local_scan()
        dirs = self._source_dirs()
        profiles_by_file: dict[str, tuple[str, str, str]] = {}
        for family in SUPPORTED_MODEL_FAMILIES:
            for rec in self.profile_store.get_family(family):
                profile = dict(rec.profile or {})
                key = lora_path_key(profile.get("lora") or profile.get("lora_name") or "")
                if key and key not in profiles_by_file:
                    character = str(profile.get("character") or rec.display_key or "")
                    profiles_by_file[key] = (family, rec.display_key, character)
        # 文件系统扫描放线程池：大目录 iterdir/is_file/resolve 是同步 IO，
        # 直接跑会阻塞事件循环（启动后台扫描、设置保存自动扫描都会触发）
        candidates = await asyncio.to_thread(self._scan_lora_files, dirs)
        self._require_local_scan()
        profile_names = LoraNameIndex(profiles_by_file)
        candidate_names = LoraNameIndex(filename for filename, _ in candidates)
        known: set[tuple[str, str]] = set()
        for asset in self.asset_store.list(limit=2000):
            name = asset.comfy_key or asset.filename
            known.add((asset.model_family, lora_path_key(candidate_names.resolve(name) or name)))
        added = 0
        matched = 0
        imported_profiles = 0
        refine_items = []
        for filename, parent_lower in candidates:
            self._require_local_scan()
            key = lora_path_key(filename)
            if not key:
                continue
            profile_key = profile_names.resolve(filename, allow_legacy_target=True)
            if profile_key and (
                ("/" in profile_key and profile_key != key)
                or lora_path_key(candidate_names.resolve(profile_key)) != key
            ):
                profile_key = None
            profile_hit = profiles_by_file.get(profile_key)
            if profile_hit is not None:
                family, _display, character = profile_hit
            else:
                family = "anima" if "anima" in parent_lower else "illustrious"
                character = ""
                from .lora_import import local_lora_profile
                path = next((base / filename for base in dirs if (base / filename).is_file()), None)
                if path is not None:
                    family, profile = await asyncio.to_thread(local_lora_profile, path, filename, family)
                    self._require_local_scan()
                    if profile is not None:
                        display_key = str(profile.get("character") or filename)
                        if self.profile_store.get(family, display_key) is not None:
                            display_key = filename
                        self.profile_store.save(family, display_key, profile)
                        character = str(profile.get("character") or "")
                        imported_profiles += 1
                        refine_items.append((family, display_key))
            if (family, key) in known:
                continue
            self.asset_store.register(
                family,
                filename,
                comfy_key=filename,
                display_name=character or Path(filename).stem,
                source="local",
                info={"scanned": True},
            )
            known.add((family, key))
            added += 1
            if profile_hit is not None:
                matched += 1
        if imported_profiles and self.on_profiles_changed is not None:
            self.on_profiles_changed()
        refinement = self.profile_refiner.enqueue(refine_items) if refine_items and self.profile_refiner else None
        return {
            "added": added,
            "matched_profiles": matched,
            "imported_profiles": imported_profiles,
            "scanned_dirs": [str(d) for d in dirs],
            "refinement": refinement,
        }

    def _require_local_scan(self) -> None:
        if self._local_connection is not None and not self._local_connection():
            raise AppError(409, "LORA_REMOTE_SCAN_DISABLED", "当前连接的是远程 ComfyUI，LoRA 以服务器为准")

    @staticmethod
    def _scan_lora_files(dirs: list[Path]) -> list[tuple[str, str]]:
        """Bounded recursive scan preserving paths and refusing symlink escapes."""
        results: list[tuple[str, str]] = []
        seen: set[str] = set()
        for directory in dirs:
            if directory.is_symlink():
                continue
            root = directory.resolve()
            for current, folders, files in os.walk(directory, followlinks=False):
                current_path = Path(current)
                folders[:] = sorted(folder for folder in folders if not folder.startswith(".") and folder != _DELETED_DIR_NAME and not (current_path / folder).is_symlink())
                if len(current_path.relative_to(directory).parts) >= 8:
                    folders[:] = []
                for name in sorted(files):
                    entry = current_path / name
                    try:
                        if entry.is_symlink() or entry.suffix.lower() not in LoraLibraryService._SCAN_SUFFIXES:
                            continue
                        resolved = entry.resolve()
                        resolved.relative_to(root)
                    except (OSError, ValueError):
                        continue
                    if str(resolved) in seen:
                        continue
                    seen.add(str(resolved))
                    results.append((entry.relative_to(directory).as_posix(), str(current_path).lower()))
                    if len(results) >= 10000:
                        return results
        return results

    # -- 匹配预览 ------------------------------------------------------------

    def refine_profiles(self, *, asset_ids=None, family=None, missing_only=False) -> dict:
        if self.profile_refiner is None:
            raise AppError(503, "LORA_REFINE_UNAVAILABLE", "中文别名服务尚未就绪")
        assets = (
            [self._require_asset(asset_id) for asset_id in dict.fromkeys(asset_ids)]
            if asset_ids is not None else self.asset_store.list(model_family=family, limit=_MAX_LIST)
        )
        items = []
        seeded = False
        for asset in assets:
            if ((family and asset.model_family != family) or asset.disabled
                    or asset.state != "installed" or bool((asset.info or {}).get("file_missing"))):
                continue
            rec, profile = self._profile_for_asset(asset)
            if missing_only and re.search(r"[\u3400-\u9fff]", " ".join([
                str(profile.get("character") or ""), *text_list(profile.get("aliases")),
            ])):
                continue
            if rec is None:
                key = asset.comfy_key or asset.filename
                profile = {"lora": key, "character": Path(asset.filename).stem, "aliases": [], "trigger_words": []}
                self.profile_store.save(asset.model_family, key, profile)
                seeded = True
            else:
                key = rec.display_key
            items.append((asset.model_family, key))
        if seeded and self.on_profiles_changed is not None:
            self.on_profiles_changed()
        return self.profile_refiner.enqueue(items, manual=True)

    async def match_preview(self, prompt: str, *, family: str, limit: int = 8) -> dict:
        return await self.resolve_for_prompt(prompt, family=family, limit=limit)

    async def resolve_for_prompts(
        self, prompt: str, *, translated_prompt: str = "", family: str,
        allow_llm: bool = True, limit: int = 8,
    ) -> dict:
        """Merge both texts with raw identity priority and one bounded AI fallback."""
        for attempt in range(2):
            result, revisions = await self._resolve_for_prompts_snapshot(
                prompt, translated_prompt=translated_prompt, family=family,
                allow_llm=allow_llm and attempt == 0, limit=limit,
            )
            revision = self._family_revision(result["family"])
            if all(value == revision for value in revisions):
                return result
        return {
            **result, "matches": [], "revision": revision,
            "reason": "profiles_changed", "reason_text": MATCH_REASONS["profiles_changed"],
        }

    async def _resolve_for_prompts_snapshot(
        self, prompt: str, *, translated_prompt: str, family: str,
        allow_llm: bool, limit: int,
    ) -> tuple[dict, list[int]]:
        raw = await self.resolve_for_prompt(prompt, family=family, allow_llm=False, limit=limit)
        if raw.get("reason") == "ambiguous":
            return raw, [raw["revision"]]
        translated_text = _bounded_text(translated_prompt, PROMPT_MATCH_LIMIT)
        translated = None
        if translated_text and translated_text != raw["prompt"]:
            translated = await self.resolve_for_prompt(
                translated_text, family=family, allow_llm=False, limit=limit,
            )
        if not raw["matches"] and translated and translated.get("reason") == "ambiguous":
            return {**translated, "prompt": raw["prompt"]}, [raw["revision"], translated["revision"]]
        matches, seen = [], {}
        for origin, result in (("raw", raw), ("translated", translated)):
            for item in (result or {}).get("matches", []):
                key = lora_path_key(item.get("name"))
                if key and key not in seen:
                    entry = {**item, "matched_from": origin}
                    seen[key] = entry
                    matches.append(entry)
                elif key and item.get("match_kind") == "exact" and seen[key].get("match_kind") != "exact":
                    entry = seen[key]
                    original_name, original_origin = entry["name"], entry["matched_from"]
                    entry.update(item, name=original_name, matched_from=original_origin, exact_from=origin)
        if not matches and allow_llm and raw.get("reason") == "no_candidates":
            fallback = await self.resolve_for_prompt(
                prompt, family=family, allow_llm=True, limit=limit,
            )
            matches = [{**item, "matched_from": "raw"} for item in fallback["matches"]]
            raw = fallback
        multi = bool(raw.get("multi")) or (
            self._build_service().has_multi_character_intent(prompt) and len(matches) > 1
        )
        matches = matches[:min(3, max(1, int(limit))) if multi else 1]
        diagnostics = raw
        if (not matches and raw.get("reason") == "no_candidates" and translated
                and translated.get("reason") != "no_candidates"):
            diagnostics = translated
        return {
            **raw, "matches": matches, "multi": multi,
            "reason": "" if matches else diagnostics.get("reason"),
            "reason_text": "" if matches else diagnostics.get("reason_text"),
            "cross_family_suggestion": diagnostics.get("cross_family_suggestion"),
            "translated_prompt": translated_text,
        }, [result["revision"] for result in (raw, translated) if result is not None]

    async def resolve_for_prompt(
        self, prompt: str, *, family: str, allow_llm: bool = True, limit: int = 8,
    ) -> dict:
        """The shared matching policy; callers decide whether a suggestion was seen."""
        prompt = _bounded_text(prompt, PROMPT_MATCH_LIMIT)
        if not prompt:
            raise AppError(422, "LORA_MATCH_INVALID", "请输入要匹配的提示词")
        family = str(family or "").strip().lower()
        if family not in SUPPORTED_MODEL_FAMILIES:
            raise AppError(422, "LORA_MATCH_INVALID", f"不支持的模型族: {family}")
        limit = max(1, min(int(limit or 8), 20))
        service = self._build_service()
        revision = self._family_revision(family)
        profiles = service.profiles_for(family)
        # 已安装/未禁用/未隔离且文件在库的资产可进入候选；
        # 无资产记录的档案无禁用/隔离/缺失状态，视为可用。
        assets = {
            lora_path_key(a.comfy_key or a.filename): a
            for a in self.asset_store.list(family, limit=2000)
        }
        asset_names = LoraNameIndex(assets)
        excluded = [
            name for name, asset in assets.items()
            if asset.state != "installed" or asset.disabled or bool((asset.info or {}).get("file_missing"))
        ]
        result = service.match(prompt, family=family, limit=limit, excluded_keys=excluded)

        def _is_eligible(lora_name: str) -> bool:
            if asset_names.ambiguous(lora_name):
                return False
            asset = assets.get(asset_names.resolve(lora_name))
            if asset is None:
                return True
            return (
                asset.state == "installed"
                and not asset.disabled
                and not bool((asset.info or {}).get("file_missing"))
            )

        matches: list[dict[str, Any]] = []
        rejected = []
        if not result.matches and excluded:
            unfiltered = service.match(prompt, family=family, limit=limit)
            if unfiltered.matches or unfiltered.ambiguous:
                rejected.append("disabled")
        for selection in result.matches:
            if not _is_eligible(selection.lora_name):
                rejected.append("disabled")
                continue
            lp = profiles.get(selection.key)
            asset = assets.get(asset_names.resolve(selection.lora_name))
            extra = dict(lp.extra) if lp else {}
            aliases = list(lp.aliases if lp else [])
            triggers = list(selection.trigger_words) or list(lp.trigger_words if lp else [])
            character = _public_text(selection.character or selection.key, 100)
            connector = _public_text(result.connector, 60)
            strength_model = getattr(selection, "strength_model", None)
            strength_clip = getattr(selection, "strength_clip", None)
            if strength_model is None and lp is not None:
                strength_model = lp.strength_model
            if strength_clip is None and lp is not None:
                strength_clip = lp.strength_clip
            matches.append({
                "key": _public_text(selection.key, 100),
                "name": _public_text(selection.lora_name, 200),
                "character": character,
                "aliases": [_public_text(item, 100) for item in aliases if _public_text(item, 100)],
                "triggers": [_public_text(item, 100) for item in triggers if _public_text(item, 100)],
                "score": round(min(1.0, float(selection.score) / 100.0), 3),
                "strength_model": strength_model,
                "strength_clip": strength_clip,
                "relevance": "精确匹配" if selection.match_kind == "exact" else "模糊匹配",
                "connector": connector,
                "nsfw": bool((asset.info if asset else {}).get("nsfw") or extra.get("nsfw")),
                "disabled": bool(asset.disabled if asset else False),
                "family": asset.model_family if asset else selection.family,
                "filename": _public_text(asset.filename if asset else selection.lora_name, 200),
                "id": asset.id if asset else None,
                "source": "rule",
                "match_kind": selection.match_kind,
                "note": _public_text(
                    f"本地命中：{character or selection.key}（{selection.matched_term or selection.key}）",
                    200,
                ),
            })
        reason = "ambiguous" if result.ambiguous else (rejected[0] if rejected else "no_candidates")
        if not matches and not result.ambiguous and not rejected and allow_llm and self.llm_service is not None:
            llm_item = await self._llm_rescue(service, prompt, family, assets, _is_eligible, limit)
            if llm_item is not None:
                matches = [llm_item]
        if self._family_revision(family) != revision:
            return await self.resolve_for_prompt(prompt, family=family, allow_llm=False, limit=limit)
        matches = matches[:min(3, limit) if result.multi else 1]
        cross_family = None
        if not matches and reason == "no_candidates":
            cross_family = service.suggest_cross_family(prompt, current_family=family)
            if cross_family is not None:
                reason = "family_mismatch"
        return {
            "prompt": prompt,
            "family": family,
            "multi": result.multi,
            "connector_found": result.connector_found,
            "connector": _public_text(result.connector, 60),
            "matches": matches,
            "revision": revision,
            "reason": "" if matches else reason,
            "reason_text": "" if matches else MATCH_REASONS.get(reason, ""),
            "cross_family_suggestion": cross_family.to_dict() if cross_family else None,
        }

    # -- LLM 补救层（保守：规则无可靠命中时才调用，结果仍须通过本地校验） ----

    def _family_revision(self, family: str) -> int:
        try:
            # 每条档案各自递增 revision；取 max 会漏掉“修改非最大 revision
            # 档案”的变化。求和在无删除的档案存储中是单调聚合版本。
            return sum(record.revision for record in self.profile_store.get_family(family))
        except Exception:
            return 0

    def _llm_candidates(
        self, service, family: str, assets: dict, is_eligible: Callable, prompt: str = "",
    ) -> list[dict]:
        """从当前 family 已装/未禁用/未隔离且文件在库的档案构造 LLM 候选。

        候选携带解析所需的元数据，但送进 LLM 的净化载荷只含公开安全字段。
        """
        candidates: list[dict] = []
        asset_names = LoraNameIndex(assets)
        for profile in service.profiles_for(family).values():
            lora_name = str(profile.lora_name or "").strip()
            if not lora_name or not is_eligible(lora_name):
                continue
            asset = assets.get(asset_names.resolve(lora_name))
            extra = dict(profile.extra or {})
            candidates.append({
                "key": str(profile.key or profile.lora_name),
                "id": asset.id if asset else None,
                "character": str(profile.character or profile.key or ""),
                "name": str(Path(lora_name).stem),
                "lora": lora_name,
                "lora_name": lora_name,
                "family": family,
                "filename": lora_name,
                "aliases": list(profile.aliases or []),
                "trigger_words": list(profile.trigger_words or []),
                "search_aliases": list(extra.get("search_aliases") or []),
                "tags": list(extra.get("tags") or []),
                "title": str(extra.get("title") or ""),
                "strength_model": profile.strength_model,
                "strength_clip": profile.strength_clip,
                "nsfw": bool((asset.info or {}).get("nsfw") if asset else extra.get("nsfw")),
                "disabled": bool(asset.disabled if asset else False),
            })
        if len(candidates) > LLM_CANDIDATE_LIMIT:
            # Over the cap, keep the names that share the most text with the prompt.
            wanted = _text_pieces(prompt)
            candidates.sort(key=lambda item: -len(wanted & _text_pieces(" ".join([
                item["character"], item["name"], item["title"],
                *map(str, item["aliases"]), *map(str, item["search_aliases"]),
            ]))))
        return candidates[:LLM_CANDIDATE_LIMIT]

    async def _llm_rescue(self, service, prompt: str, family: str, assets: dict, is_eligible: Callable, limit: int) -> dict | None:
        llm = self.llm_service
        if llm is None or not llm.llm_enabled():
            return None
        candidates = self._llm_candidates(service, family, assets, is_eligible, prompt)
        if not candidates:
            return None
        try:
            result = await asyncio.wait_for(llm.match(
                prompt=prompt,
                candidates=candidates,
                family=family,
                revision=self._family_revision(family),
                limit=len(candidates),
            ), timeout=LLM_MATCH_TIMEOUT_SECONDS)
        except Exception:
            return None
        if not isinstance(result, dict):
            return None
        matched = result.get("matched")
        if not isinstance(matched, dict):
            return None
        return self._llm_match_item(matched, result)

    def _llm_match_item(self, matched: dict, result: dict) -> dict:
        key = _public_text(str(matched.get("key") or matched.get("id") or ""), 100)
        lora_name = str(matched.get("lora_name") or matched.get("lora") or "")
        character = _public_text(str(matched.get("character") or key), 100)
        strength_model = matched.get("strength_model")
        strength_clip = matched.get("strength_clip")
        score = 0.0
        try:
            score = float(result.get("confidence") or 0)
        except (TypeError, ValueError):
            score = 0.0
        reason = _public_text(str(result.get("reason") or ""), 200) or f"LLM 辅助命中：{character}"
        return {
            "key": key,
            "name": _public_text(lora_name or str(matched.get("name") or ""), 200),
            "character": character,
            "aliases": [_public_text(x, 100) for x in (matched.get("aliases") or []) if _public_text(x, 100)],
            "triggers": [_public_text(x, 100) for x in (matched.get("trigger_words") or []) if _public_text(x, 100)],
            "score": round(min(1.0, score), 3),
            "strength_model": strength_model,
            "strength_clip": strength_clip,
            "relevance": "LLM 辅助",
            "connector": "",
            "nsfw": bool(matched.get("nsfw")),
            "disabled": bool(matched.get("disabled")),
            "family": str(matched.get("family") or "illustrious"),
            "filename": _public_text(lora_name, 200),
            "id": matched.get("id"),
            "source": "llm",
            "match_kind": "llm",
            "note": reason,
        }


__all__ = ["LoraLibraryService"]
