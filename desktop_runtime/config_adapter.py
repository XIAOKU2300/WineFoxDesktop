"""Adapters joining the versioned settings and OS secret stores to the backend API."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from copy import deepcopy
from pathlib import Path
from typing import Any

from desktop_backend.errors import AppError
from winefox_core.config import ConfigError, ConfigStatus, SettingsStore
from winefox_core.secrets import SecretStore, SecretStoreError


SECRET_NAMES = (
    "comfyui_api_key",
    "comfyui_password",
    "comfyui_username",
    "comfyui_custom_header",
    "ai_api_key",
    "vision_api_key",
    "civitai_api_token",
    "civitai_cookie",
    "comfyui_bridge_token",
    "huggingface_api_token",
)
ADULT_CONTENT_CONSENT_VERSION = "adult-content-v1"

_PROVIDER_FIELDS = {
    "ai_provider": frozenset({"enabled", "base_url", "model", "utility_model", "timeout_seconds"}),
    "vision_provider": frozenset(
        {"enabled", "follow_text_provider", "base_url", "model", "timeout_seconds", "max_tokens"}
    ),
}

_LORA_DOWNLOAD_FIELDS = frozenset({
    "mode", "local_dir", "proxy", "bridge_endpoint", "bridge_proxy",
    "request_timeout", "download_timeout", "split",
})


def _merge(target: dict[str, Any], patch: dict[str, Any]) -> None:
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(target.get(key), dict):
            _merge(target[key], value)
        else:
            target[key] = deepcopy(value)


def _provider_patch(name: str, value: dict[str, Any]) -> dict[str, Any]:
    """Return only public provider fields; credentials always use SecretStore."""

    allowed = _PROVIDER_FIELDS[name]
    cleaned: dict[str, Any] = {}
    for key, item in value.items():
        if key not in allowed:
            continue
        if key in {"enabled", "follow_text_provider"}:
            cleaned[key] = bool(item)
        elif key in {"timeout_seconds", "max_tokens"}:
            try:
                number = int(item)
            except (TypeError, ValueError):
                continue
            cleaned[key] = max(5, min(number, 180)) if key == "timeout_seconds" else max(128, min(number, 4096))
        else:
            cleaned[key] = str(item or "").strip()
    return cleaned


def _lora_download_patch(value: dict[str, Any]) -> dict[str, Any]:
    cleaned: dict[str, Any] = {}
    for key, item in value.items():
        if key not in _LORA_DOWNLOAD_FIELDS:
            continue
        if key == "mode":
            mode = str(item or "auto").strip().lower()
            if mode in {"auto", "local", "comfyui_bridge"}:
                cleaned[key] = mode
        elif key in {"request_timeout", "download_timeout", "split"}:
            try:
                number = int(item)
            except (TypeError, ValueError):
                continue
            if key == "request_timeout":
                cleaned[key] = max(10, min(number, 180))
            elif key == "download_timeout":
                cleaned[key] = max(60, min(number, 24 * 60 * 60))
            else:
                cleaned[key] = max(1, min(number, 8))
        else:
            limit = 1024 if key == "local_dir" else 512
            cleaned[key] = str(item or "").strip()[:limit]
    return cleaned


def _character_settings_patch(value: Any) -> dict[str, Any]:
    from .character_catalog import validate_base_url, validate_source_urls

    allowed = {"enabled", "base_url", "base_urls", "appearance_default"}
    if not isinstance(value, dict) or set(value) - allowed:
        raise AppError(422, "CONFIG_INVALID", "角色识别设置格式无效")
    cleaned = {}
    for key in ("enabled", "appearance_default"):
        if key in value:
            item = value[key]
            if not isinstance(item, bool):
                raise AppError(422, "CONFIG_INVALID", "角色识别开关必须是布尔值")
            cleaned[key] = item
    try:
        legacy_url = validate_base_url(value["base_url"]) if "base_url" in value else None
        sources = value.get("base_urls", [legacy_url] if legacy_url else None)
        if sources is not None or "base_urls" in value:
            cleaned["base_urls"] = list(validate_source_urls(sources))
            cleaned["base_url"] = cleaned["base_urls"][0]
    except ValueError:
        raise AppError(422, "CONFIG_INVALID", "角色数据源必须是受支持的官方 HTTPS 地址") from None
    return cleaned


def normalize_civitai_cookie(value: Any) -> str:
    """把用户随手粘贴的内容清洗成 Cookie 请求头值。

    支持：整段复制的浏览器请求头（自动提取 ``Cookie:`` 行）、带
    ``Cookie:`` 前缀的单行、多行断开的 cookie 串、首尾引号与分号。
    """
    text = str(value or "").replace("\r", "\n")
    lines = [line.strip() for line in text.split("\n") if line.strip()]
    if not lines:
        return ""
    cookie_lines = [line for line in lines if re.match(r"(?i)^cookie\s*:", line)]
    if cookie_lines:
        text = "; ".join(re.sub(r"(?i)^cookie\s*:\s*", "", line) for line in cookie_lines)
    else:
        text = " ".join(lines)
    text = re.sub(r"(?i)^cookie\s*:\s*", "", text.strip())
    # 循环剥离成对出现的引号与分号（"a=1;" / '"a=1"' 等混合粘贴形态）
    for _ in range(3):
        stripped = text.strip().strip('"').strip("'").strip().rstrip(";").strip()
        if stripped == text:
            break
        text = stripped
    text = re.sub(r"\s+", " ", text)
    return text[:8192]


def normalize_secret_value(name: str, value: Any) -> str:
    """按密钥类型做最小清洗；未知类型只去首尾空白。"""
    name = str(name or "").strip()
    if name == "civitai_cookie":
        return normalize_civitai_cookie(value)
    text = re.sub(r"\s+", " ", str(value or "").strip())
    return text[:8192]


class DesktopConfigAdapter:
    """Expose Agent 03 stores through Agent 07's asynchronous protocol.

    UI-only preferences which are outside the frozen Agent 03 schema live in a
    separate non-sensitive ``desktop.json`` file. Secrets never enter either
    JSON file.
    """

    def __init__(self, config_dir: Path, secret_store: SecretStore | None = None) -> None:
        self._store = SettingsStore(config_dir)
        self._secret_store = secret_store or SecretStore()
        self._desktop_path = Path(config_dir) / "desktop.json"
        self._lock = asyncio.Lock()
        self._desktop: dict[str, Any] = {
            "auth": {"mode": "none"},
            "tls": {"enabled": False, "verify": True, "ca_configured": False},
            "ai_provider": {
                "enabled": False,
                "base_url": "https://api.openai.com/v1",
                "model": "gpt-4.1-mini",
                "utility_model": "gpt-4.1-mini",
                "timeout_seconds": 60,
            },
            "vision_provider": {
                "enabled": False,
                "follow_text_provider": True,
                "base_url": "https://api.openai.com/v1",
                "model": "gpt-4.1-mini",
                "timeout_seconds": 90,
                "max_tokens": 700,
            },
            "lora_download": {
                "mode": "auto",
                "local_dir": "",
                "proxy": "",
                "bridge_endpoint": "/astrbot/lora",
                "bridge_proxy": "",
                "request_timeout": 60,
                "download_timeout": 7200,
                "split": 4,
            },
            "defaults": {"family": "illustrious", "workflow": "workflow_api.json", "width": 832, "height": 1216},
            "wizard": {"completed": False},
            "consents": {"adult_content": ""},
            "character_recognition": {
                "enabled": True,
                **_character_settings_patch({"base_url": "https://danbooru.donmai.us"}),
                "appearance_default": False,
            },
        }
        self._load_desktop()

    def _load_desktop(self) -> None:
        if not self._desktop_path.is_file():
            return
        try:
            import json

            value = json.loads(self._desktop_path.read_text(encoding="utf-8"))
            if isinstance(value, dict):
                public_value = {
                    key: item
                    for key, item in value.items()
                    if key not in _PROVIDER_FIELDS and key not in {"lora_download", "consents", "character_recognition"}
                }
                _merge(self._desktop, public_value)
                if "character_recognition" in value:
                    try:
                        _merge(self._desktop["character_recognition"], _character_settings_patch(value["character_recognition"]))
                    except AppError:
                        pass
                consents = value.get("consents")
                if isinstance(consents, dict) and consents.get("adult_content") == ADULT_CONTENT_CONSENT_VERSION:
                    self._desktop["consents"]["adult_content"] = ADULT_CONTENT_CONSENT_VERSION
                for name in _PROVIDER_FIELDS:
                    provider = value.get(name)
                    if isinstance(provider, dict):
                        _merge(self._desktop[name], _provider_patch(name, provider))
                lora_download = value.get("lora_download")
                if isinstance(lora_download, dict):
                    _merge(self._desktop["lora_download"], _lora_download_patch(lora_download))

                # Older desktop builds placed the visual model inside ai_provider.
                # Preserve that preference while moving it into the separate contract.
                if not isinstance(value.get("vision_provider"), dict):
                    legacy = value.get("ai_provider")
                    if isinstance(legacy, dict) and legacy.get("vision_model"):
                        self._desktop["vision_provider"]["model"] = str(legacy["vision_model"])
        except (OSError, ValueError):
            # A damaged UI preference file must not make connection settings unusable.
            pass

    def _save_desktop(self) -> None:
        import json
        import os

        self._desktop_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._desktop_path.with_suffix(".json.tmp")
        with tmp.open("w", encoding="utf-8", newline="\n") as handle:
            json.dump(self._desktop, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, self._desktop_path)

    def _core(self) -> dict[str, Any]:
        loaded = self._store.load()
        if loaded.status is ConfigStatus.NOT_FOUND:
            data = self._store.require()
            # TLS verification is secure by default for new desktop installs.
            data["comfyui"]["ssl_verify"] = True
            self._store.save(data)
            return data
        if not loaded.ok:
            raise AppError(500, "CONFIG_INVALID", loaded.error or "配置文件不可用")
        return loaded.config or {}

    def snapshot(self) -> dict[str, Any]:
        core = self._core()
        comfy = core.get("comfyui", {})
        desktop = deepcopy(self._desktop)
        wizard = desktop.get("wizard")
        wizard = wizard if isinstance(wizard, dict) else {}
        desktop["wizard"] = {
            **wizard,
            "show_on_start": wizard.get("completed") is not True and (
                wizard.get("in_progress") is True or not self._desktop_path.is_file()
            ),
        }
        tested_fingerprint = desktop.pop("_ai_test_fingerprint", None)
        desktop["ai_provider"]["tested"] = bool(
            tested_fingerprint and tested_fingerprint == self._ai_test_fingerprint()
        )
        desktop["comfyui"] = {
            "server_address": comfy.get("address", "127.0.0.1:8188"),
            "address": comfy.get("address", "127.0.0.1:8188"),
            "ssl_verify": bool(comfy.get("ssl_verify", True)),
        }
        desktop["model_family"] = core.get("model_family", "illustrious")
        desktop["workflows"] = deepcopy(core.get("workflows", {}))
        desktop["size"] = deepcopy(core.get("size", {}))
        desktop["queue"] = deepcopy(core.get("queue", {}))
        desktop["ui"] = deepcopy(core.get("ui", {}))
        desktop["data_path"] = r"%LOCALAPPDATA%\WineFox"
        return desktop

    async def get_settings(self) -> dict[str, Any]:
        async with self._lock:
            return self.snapshot()

    async def patch_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(patch, dict):
            raise AppError(422, "CONFIG_INVALID", "设置必须是 JSON 对象")
        character_patch = (
            _character_settings_patch(patch["character_recognition"])
            if "character_recognition" in patch else None
        )
        if "consents" in patch:
            consents = patch["consents"]
            if (
                not isinstance(consents, dict)
                or set(consents) - {"adult_content"}
                or ("adult_content" in consents and consents["adult_content"] != ADULT_CONTENT_CONSENT_VERSION)
            ):
                raise AppError(422, "CONFIG_INVALID", "成人内容确认版本无效，请重新确认")
        async with self._lock:
            core_patch: dict[str, Any] = {}
            comfy = patch.get("comfyui")
            if isinstance(comfy, dict):
                mapped: dict[str, Any] = {}
                address = comfy.get("server_address", comfy.get("address"))
                if address is not None:
                    mapped["address"] = str(address).strip()
                if "ssl_verify" in comfy:
                    mapped["ssl_verify"] = bool(comfy["ssl_verify"])
                if mapped:
                    core_patch["comfyui"] = mapped
            for key in ("model_family", "workflows", "size", "queue", "ui"):
                if key in patch:
                    core_patch[key] = deepcopy(patch[key])
            defaults = patch.get("defaults")
            if isinstance(defaults, dict):
                _merge(self._desktop.setdefault("defaults", {}), defaults)
                if "family" in defaults:
                    core_patch["model_family"] = defaults["family"]
                size_patch = {k: defaults[k] for k in ("width", "height") if k in defaults}
                if size_patch:
                    core_patch.setdefault("size", {}).update(size_patch)
                if "workflow" in defaults:
                    core_patch.setdefault("workflows", {})["active"] = defaults["workflow"]
            for key in ("auth", "tls", "wizard"):
                value = patch.get(key)
                if isinstance(value, dict):
                    _merge(self._desktop.setdefault(key, {}), value)
            # 用户在环境中心选择/从零装机指定的 ComfyUI 根目录：
            # 持久化后供 LoRA 下载 auto 模式推导本机 models/loras
            comfy_root = patch.get("comfyui_root")
            if isinstance(comfy_root, str):
                cleaned_root = comfy_root.strip()[:600]
                if cleaned_root:
                    self._desktop["comfyui_root"] = cleaned_root
            for key in _PROVIDER_FIELDS:
                value = patch.get(key)
                if isinstance(value, dict):
                    cleaned = _provider_patch(key, value)
                    if key == "ai_provider" and any(self._desktop[key].get(k) != v for k, v in cleaned.items()):
                        self._desktop.pop("_ai_test_fingerprint", None)
                    _merge(self._desktop[key], cleaned)
            if "consents" in patch:
                _merge(self._desktop["consents"], patch["consents"])
            if character_patch is not None:
                _merge(self._desktop["character_recognition"], character_patch)
            lora_download = patch.get("lora_download")
            if isinstance(lora_download, dict):
                _merge(self._desktop["lora_download"], _lora_download_patch(lora_download))
            tls = self._desktop.get("tls", {})
            if isinstance(tls, dict) and "verify" in tls:
                core_patch.setdefault("comfyui", {})["ssl_verify"] = bool(tls["verify"])
            try:
                if core_patch:
                    self._store.update(core_patch)
                self._save_desktop()
            except ConfigError as exc:
                raise AppError(422, "CONFIG_INVALID", str(exc)) from exc
            return self.snapshot()

    async def put_secret(self, name: str, value: str) -> None:
        try:
            # 用户常常直接粘贴整段浏览器请求头或带前缀的 Cookie 行，
            # 这里统一清洗，避免“照抄格式不对导致 401”。
            async with self._lock:
                cleaned = normalize_secret_value(name, value)
                changed_ai = name == "ai_api_key" and self._secret_store.get(name) != cleaned
                self._secret_store.set(name, cleaned)
                if changed_ai and self._desktop.pop("_ai_test_fingerprint", None) is not None:
                    self._save_desktop()
        except SecretStoreError as exc:
            raise AppError(500, "SECRET_STORE_FAILED", exc.message) from exc

    async def delete_secret(self, name: str) -> bool:
        try:
            async with self._lock:
                deleted = bool(self._secret_store.delete(name))
                if name == "ai_api_key" and self._desktop.pop("_ai_test_fingerprint", None) is not None:
                    self._save_desktop()
                return deleted
        except SecretStoreError as exc:
            raise AppError(500, "SECRET_STORE_FAILED", exc.message) from exc

    def get_secret(self, name: str) -> str | None:
        try:
            return self._secret_store.get(name)
        except SecretStoreError as exc:
            raise AppError(500, "SECRET_STORE_FAILED", exc.message) from exc

    def _ai_test_fingerprint(self) -> str:
        payload = {
            "provider": _provider_patch("ai_provider", self._desktop["ai_provider"]),
            "key": self.get_secret("ai_api_key") or "",
        }
        return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()

    def ai_test_token(self, *, endpoint: str, model: str, api_key: str) -> str | None:
        """Tie a completion test to the saved provider without persisting credentials."""
        from .llm_client import OpenAICompatibleLLMClient

        provider = self._desktop["ai_provider"]
        key = self.get_secret("ai_api_key") or ""
        try:
            saved_client = OpenAICompatibleLLMClient(provider["base_url"], key)
        except ValueError:
            return None
        if (saved_client.endpoint, str(provider["model"]), key) != (endpoint, model, api_key):
            return None
        return self._ai_test_fingerprint()

    async def record_ai_test_result(self, token: str | None, *, success: bool) -> bool:
        async with self._lock:
            if not token or token != self._ai_test_fingerprint():
                return False
            if success:
                self._desktop["_ai_test_fingerprint"] = token
            else:
                self._desktop.pop("_ai_test_fingerprint", None)
            self._save_desktop()
            return success

    async def secret_statuses(self) -> dict[str, Any]:
        items = []
        for name in SECRET_NAMES:
            try:
                configured = bool(self._secret_store.has(name))
            except SecretStoreError:
                configured = False
            items.append({"name": name, "key": name, "configured": configured})
        return {"items": items}
