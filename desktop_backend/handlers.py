"""冻结 API 的请求处理。

冻结接口：
    GET    /api/v1/health
    GET    /api/v1/settings          PATCH  /api/v1/settings
    PUT    /api/v1/secrets/{name}    DELETE /api/v1/secrets/{name}
    POST   /api/v1/comfyui/probe
    GET    /api/v1/catalog
    POST   /api/v1/uploads
    POST   /api/v1/jobs              GET /api/v1/jobs/{id}  POST /api/v1/jobs/{id}/cancel
    GET    /api/v1/history           GET /api/v1/history/{id}/image
    POST   /api/v1/history/{id}/favorite   DELETE /api/v1/history/{id}/favorite
    DELETE /api/v1/history/{id}
    GET    /api/v1/diagnostics
"""

from __future__ import annotations

import json
import logging
import math
import re
import time
import io
from typing import Any

from aiohttp import web

from . import PROTOCOL_VERSION, VERSION
from .errors import AppError, ValidationError, envelope_ok
from .models import HistoryEntry, ImageData, JobRecord
from .security import SESSION_COOKIE_NAME
from .settings import mask_settings, validate_settings_patch
from .uploads import parse_upload

logger = logging.getLogger("winefox.api")

_SECRET_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")

# 内存池：进程内共享的服务依赖
CTX_KEY: web.AppKey[dict] = web.AppKey("winefox", dict)


def _ctx(request: web.Request) -> dict:
    return request.app[CTX_KEY]


async def _json_body(request: web.Request, *, required: bool = True) -> Any:
    """读取 JSON body 并做基本校验。"""
    text = (await request.text()).strip()
    if not text:
        if required:
            raise ValidationError("请求体不能为空")
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise AppError(400, "invalid_json", "JSON 解析失败") from exc


def _json(data: Any = None, status: int = 200) -> web.Response:
    return web.json_response(
        envelope_ok(data),
        status=status,
        dumps=lambda o: json.dumps(o, ensure_ascii=False),
    )


# ---------------- bootstrap ----------------

async def handle_bootstrap(request: web.Request) -> web.Response:
    """GET /bootstrap/{token}：一次性换会话 Cookie。"""
    security = _ctx(request)["security"]
    token = request.match_info["token"]
    session = security.consume_bootstrap(token)
    if session is None:
        raise AppError(404, "bootstrap_not_found", "bootstrap 令牌无效或已使用")
    wants_html = "text/html" in request.headers.get("Accept", "")
    resp = web.Response(status=302, headers={"Location": "/"}) if wants_html else _json({"session": "established"})
    resp.set_cookie(
        SESSION_COOKIE_NAME,
        session,
        httponly=True,
        samesite="Strict",
        path="/",
    )
    logger.info("bootstrap 成功，会话已建立")
    return resp


# ---------------- health / settings / secrets ----------------

async def handle_health(request: web.Request) -> web.Response:
    ctx = _ctx(request)
    return _json(
        {
            "status": "ok",
            "version": VERSION,
            "protocol": PROTOCOL_VERSION,
            "uptime_seconds": round(time.monotonic() - ctx["started_at"], 3),
        }
    )


async def handle_get_settings(request: web.Request) -> web.Response:
    from desktop_runtime.comfyui_location import comfyui_location

    config = _ctx(request).get("config")
    if config is None:
        raise AppError(503, "not_configured", "配置存储未注入")
    settings = await config.get_settings()
    return _json({**mask_settings(settings), "comfyui_location": comfyui_location(settings)})


def _notify_character_settings_changed(request: web.Request) -> None:
    engine = _ctx(request).get("engine")
    callback = getattr(engine, "characters_settings_changed", None)
    if callable(callback):
        callback()


async def handle_patch_settings(request: web.Request) -> web.Response:
    from desktop_runtime.comfyui_location import comfyui_location

    config = _ctx(request).get("config")
    if config is None:
        raise AppError(503, "not_configured", "配置存储未注入")
    patch = validate_settings_patch(await _json_body(request))
    updated = await config.patch_settings(patch)
    if {"character_recognition", "ai_provider", "lora_download"} & patch.keys():
        _notify_character_settings_changed(request)
    rescan = bool({"comfyui", "comfyui_root", "lora_download"} & patch.keys())
    if rescan or {"auth", "tls"} & patch.keys():
        engine = _ctx(request).get("engine")
        notify = getattr(engine, "catalog_settings_changed", None)
        if callable(notify):
            notify(rescan=rescan)
    return _json({**mask_settings(updated), "comfyui_location": comfyui_location(updated)})


async def _resolve_ai_test_client(request: web.Request):
    """按「body 临时值 → 已保存配置」解析 AI 测试客户端。

    body 里可带 base_url / api_key / timeout_seconds / model 用于保存前验证，
    临时 key 只在本次请求内使用，绝不持久化或写日志。
    """
    # 绝对导入：后端以 python -m desktop_backend 启动时 desktop_backend 是顶层包，
    # 相对导入（..desktop_runtime）会越出顶层包直接 ImportError -> 500。
    from desktop_runtime.llm_client import OpenAICompatibleLLMClient

    config = _ctx(request).get("config")
    if config is None:
        raise AppError(503, "not_configured", "配置存储未注入")
    body = await _json_body(request, required=False)
    body = body if isinstance(body, dict) else {}
    base_url = str(body.get("base_url") or "").strip()
    api_key = str(body.get("api_key") or "").strip()
    model = str(body.get("model") or "").strip()
    try:
        timeout_seconds = float(body.get("timeout_seconds") or 0)
    except (TypeError, ValueError):
        timeout_seconds = 0
    if not base_url or not api_key:
        settings = await config.get_settings()
        provider = settings.get("ai_provider") if isinstance(settings.get("ai_provider"), dict) else {}
        base_url = base_url or str(provider.get("base_url") or "").strip()
        model = model or str(provider.get("model") or "").strip()
        if not api_key:
            api_key = str(config.get_secret("ai_api_key") or "")
        if not timeout_seconds:
            try:
                timeout_seconds = float(provider.get("timeout_seconds") or 60)
            except (TypeError, ValueError):
                timeout_seconds = 60.0
    if not timeout_seconds:
        timeout_seconds = 60.0
    try:
        client = OpenAICompatibleLLMClient(base_url, api_key, timeout_seconds=min(timeout_seconds, 60.0))
    except ValueError as exc:
        raise ValidationError(str(exc)) from exc
    return client, model


async def handle_ai_list_models(request: web.Request) -> web.Response:
    client, _model = await _resolve_ai_test_client(request)
    try:
        models = await client.list_models()
    except Exception as exc:  # noqa: BLE001 - 统一转成可读错误
        raise AppError(502, "ai_provider_error", f"获取模型列表失败：{exc}") from exc
    if len(models) > 500:
        models = models[:500]
    return _json({"models": models, "count": len(models)})


async def handle_ai_test_model(request: web.Request) -> web.Response:
    client, model = await _resolve_ai_test_client(request)
    if not model:
        raise ValidationError("请先填写模型名（或保存当前配置）")
    import time as _time

    config = _ctx(request).get("config")
    token = (
        config.ai_test_token(endpoint=client.endpoint, model=model, api_key=client.api_key)
        if hasattr(config, "ai_test_token") else None
    )
    started = _time.monotonic()
    try:
        reply = await client.test_completion(model)
        if not isinstance(reply, str) or not reply.strip():
            raise ValueError("模型未返回有效回复")
    except Exception as exc:  # noqa: BLE001 - 第三方异常可能包含请求凭据
        if hasattr(config, "record_ai_test_result"):
            await config.record_ai_test_result(token, success=False)
        if getattr(exc, "status", None) == 429:
            raise AppError(502, "ai_provider_error", "请求太频繁，请稍等一分钟再测试") from None
        raise AppError(502, "ai_provider_error", "模型测试失败，请检查服务地址、模型和密钥后重试") from None
    tested = (
        await config.record_ai_test_result(token, success=True)
        if hasattr(config, "record_ai_test_result") else False
    )
    return _json({
        "ok": True,
        "model": model,
        "latency_ms": int((_time.monotonic() - started) * 1000),
        "reply": reply,
        "reasoning": client.uses_reasoning(model),
        "tested": tested,
    })


async def handle_put_secret(request: web.Request) -> web.Response:
    config = _ctx(request).get("config")
    if config is None:
        raise AppError(503, "not_configured", "配置存储未注入")
    name = request.match_info["name"]
    if not _SECRET_NAME_RE.match(name):
        raise ValidationError("密钥名称仅允许字母/数字/._-，长度 1-128")
    body = await _json_body(request)
    if not isinstance(body, dict) or "value" not in body or not isinstance(body["value"], str):
        raise ValidationError('密钥请求体需要 {"value": "..."}')
    await config.put_secret(name, body["value"])
    if name == "ai_api_key":
        _notify_character_settings_changed(request)
    return _json({"name": name, "stored": True})


async def handle_delete_secret(request: web.Request) -> web.Response:
    config = _ctx(request).get("config")
    if config is None:
        raise AppError(503, "not_configured", "配置存储未注入")
    name = request.match_info["name"]
    if not _SECRET_NAME_RE.match(name):
        raise ValidationError("密钥名称仅允许字母/数字/._-，长度 1-128")
    deleted = await config.delete_secret(name)
    if not deleted:
        raise AppError(404, "secret_not_found", f"密钥不存在: {name}")
    if name == "ai_api_key":
        _notify_character_settings_changed(request)
    return _json({"name": name, "deleted": True})


async def handle_get_secrets(request: web.Request) -> web.Response:
    config = _ctx(request).get("config")
    if config is None or not hasattr(config, "secret_statuses"):
        return _json({"items": []})
    return _json(await config.secret_statuses())


# ---------------- comfyui / catalog ----------------

async def handle_probe(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    payload: dict = {}
    body = await _json_body(request, required=False)
    if body is not None:
        if not isinstance(body, dict):
            raise ValidationError("probe 请求体需要 JSON 对象")
        payload = body
    result = await engine.probe_comfyui(payload)
    return _json(result)


async def handle_catalog(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    result = await engine.get_catalog()
    # 节点列表改由本地文件系统枚举（已安装 + 清单缺失），ComfyUI 离线也可见。
    setup = _ctx(request).get("setup")
    if setup is not None:
        try:
            result["nodes"] = await setup.nodes_overview()
        except Exception:
            logger.warning("节点枚举失败，回退引擎数据", exc_info=True)
    return _json(result)


async def handle_lora_search(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "search_loras"):
        raise AppError(503, "lora_download_not_configured", "LoRA 下载服务未配置")
    query = str(request.query.get("q") or "").strip()
    family = str(request.query.get("family") or "illustrious").strip().lower()
    try:
        limit = int(request.query.get("limit") or 20)
    except ValueError as exc:
        raise ValidationError("limit 必须是整数") from exc
    try:
        page = int(request.query.get("page") or 1)
    except ValueError as exc:
        raise ValidationError("page 必须是整数") from exc
    if not query or len(query) > 120:
        raise ValidationError("LoRA 搜索词长度必须为 1-120 个字符")
    if family not in {"anima", "illustrious"}:
        raise ValidationError("模型族必须是 anima 或 illustrious")
    sources = [s.strip().lower() for s in request.query.getall("source", []) if s.strip()] or None
    adult_consent = str(request.query.get("adult_consent") or "").strip().lower() in {
        "1", "true", "yes", "on"
    }
    return _json(await engine.search_loras(
        query,
        family=family,
        limit=max(1, min(limit, 20)),
        page=max(1, min(page, 20)),
        sources=sources,
        adult_consent=adult_consent,
    ))


async def handle_start_lora_download(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "start_lora_download"):
        raise AppError(503, "lora_download_not_configured", "LoRA 下载服务未配置")
    body = await _json_body(request)
    if not isinstance(body, dict):
        raise ValidationError("LoRA 下载请求体必须是 JSON 对象")
    result_id = str(body.get("result_id") or "").strip()
    alias = str(body.get("alias") or "").strip()
    # JSON 接口只接受真正的 boolean true；"false" 等非空字符串不能绕过门禁。
    adult_consent = body.get("adult_consent") is True
    if not re.fullmatch(r"[0-9a-f]{32}", result_id):
        raise ValidationError("搜索结果 ID 无效，请重新搜索")
    if len(alias) > 80:
        raise ValidationError("中文别称不能超过 80 个字符")
    return _json(await engine.start_lora_download(result_id, alias=alias, adult_consent=adult_consent), status=202)


async def handle_get_lora_download(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "get_lora_download"):
        raise AppError(503, "lora_download_not_configured", "LoRA 下载服务未配置")
    job_id = str(request.match_info.get("id") or "").strip()
    if not re.fullmatch(r"[0-9a-f]{32}", job_id):
        raise ValidationError("LoRA 下载任务 ID 无效")
    return _json(await engine.get_lora_download(job_id))


async def handle_lora_preview(request: web.Request) -> web.Response:
    """GET /api/v1/lora/preview：同源返回 LoRA 预览图字节。

    token 即缓存键；图片数据一律来自后端 LoraPreviewService 校验结果，
    绝不直接加载或转发第三方 URL。
    """
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "lora_preview"):
        raise AppError(503, "lora_preview_not_configured", "LoRA 预览服务未配置")
    token = str(request.query.get("token") or "").strip()
    if not token or len(token) > 128:
        raise AppError(404, "lora_preview_not_found", "预览图不存在或已过期")
    service = engine.lora_preview
    if service is None:
        raise AppError(503, "lora_preview_not_configured", "LoRA 预览服务未配置")
    result = await service.fetch(token)
    if result is None:
        raise AppError(404, "lora_preview_not_found", "预览图不存在或已过期")
    content_type, data = result
    if not isinstance(content_type, str) or not isinstance(data, bytes):
        raise AppError(500, "invalid_engine_result", "引擎返回了无效的预览图数据")
    logger.info("LoRA 预览已返回: token=%s...", token[:8])
    return web.Response(
        body=data,
        content_type=content_type,
        headers={
            # token 由预览 URL 派生且后端有磁盘缓存；放宽到 1 小时避免
            # 反复滚动列表时重复请求同一缩略图。
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
        },
    )


async def handle_probe_lora_bridge(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "probe_lora_bridge"):
        raise AppError(503, "lora_download_not_configured", "LoRA 下载服务未配置")
    return _json(await engine.probe_lora_bridge())


async def handle_test_lora_connection(request: web.Request) -> web.Response:
    """POST /api/v1/lora/test-connection：诊断代理/Civitai 连通性与凭证。"""
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "test_lora_connection"):
        raise AppError(503, "lora_download_not_configured", "LoRA 下载服务未配置")
    return _json(await engine.test_lora_connection())


# ---------------- local lora library ----------------

def _library_id(request: web.Request) -> int:
    raw = str(request.match_info.get("id") or "").strip()
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValidationError("LoRA 资产 ID 无效") from exc
    if value <= 0:
        raise ValidationError("LoRA 资产 ID 无效")
    return value


async def handle_lora_library_list(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "lora_library_list"):
        raise AppError(503, "lora_library_not_configured", "本地 LoRA 库服务未配置")
    family = str(request.query.get("family") or "").strip().lower() or None
    if family is not None and family not in {"anima", "illustrious"}:
        raise ValidationError("模型族必须是 anima 或 illustrious")
    include_quarantined = str(request.query.get("include_quarantined") or "").strip().lower() in {"1", "true", "yes", "on"}
    view = getattr(engine, "lora_library_view", None)
    if callable(view):
        return _json(await view(family, include_quarantined=include_quarantined))
    return _json({"items": engine.lora_library_list(family, include_quarantined=include_quarantined)})


async def handle_lora_profiles_import_json(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "lora_profiles_import_json"):
        raise AppError(503, "lora_library_not_configured", "LoRA 档案服务未配置")
    return _json(engine.lora_profiles_import_json())


async def handle_lora_profiles_export_json(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "lora_profiles_export_json"):
        raise AppError(503, "lora_library_not_configured", "LoRA 档案服务未配置")
    return _json(engine.lora_profiles_export_json())


async def handle_lora_library_get(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "lora_library_get"):
        raise AppError(503, "lora_library_not_configured", "本地 LoRA 库服务未配置")
    return _json(engine.lora_library_get(_library_id(request)))


async def handle_lora_library_update(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "lora_library_update"):
        raise AppError(503, "lora_library_not_configured", "本地 LoRA 库服务未配置")
    body = await _json_body(request)
    if not isinstance(body, dict):
        raise ValidationError("LoRA 编辑请求体必须是 JSON 对象")
    aliases = body.get("aliases")
    role = body.get("role")
    triggers = body.get("triggers")
    disabled = body.get("disabled")
    if aliases is not None and (not isinstance(aliases, list) or not all(isinstance(x, str) for x in aliases)):
        raise ValidationError("aliases 必须是字符串数组")
    if triggers is not None and (not isinstance(triggers, list) or not all(isinstance(x, str) for x in triggers)):
        raise ValidationError("triggers 必须是字符串数组")
    if role is not None and not isinstance(role, str):
        raise ValidationError("role 必须是字符串")
    if disabled is not None and not isinstance(disabled, bool):
        raise ValidationError("disabled 必须是布尔值")
    strengths = {}
    for name in ("strength_model", "strength_clip"):
        if name in body:
            value = body[name]
            if type(value) not in (int, float) or not 0 < value <= 1.5 or not math.isfinite(value):
                raise ValidationError("LoRA 默认强度必须大于 0 且不超过 1.5")
            strengths[name] = float(value)
    return _json(
        engine.lora_library_update(
            _library_id(request),
            aliases=aliases,
            role=role,
            triggers=triggers,
            disabled=disabled,
            **strengths,
        )
    )


async def handle_lora_library_delete(request: web.Request) -> web.Response:
    """Compatibility handler kept for direct callers; no DELETE route is registered."""
    raise AppError(
        405,
        "LORA_PERMANENT_DELETE_DISABLED",
        "永久删除已禁用；请使用隔离功能，以便之后恢复",
    )


async def handle_lora_library_quarantine(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "lora_library_quarantine"):
        raise AppError(503, "lora_library_not_configured", "本地 LoRA 库服务未配置")
    body = await _json_body(request, required=False)
    reason = str(body.get("reason") or "").strip() if isinstance(body, dict) else ""
    if len(reason) > 200:
        raise ValidationError("隔离原因不能超过 200 个字符")
    return _json(engine.lora_library_quarantine(_library_id(request), reason=reason))


async def handle_lora_library_restore(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "lora_library_restore"):
        raise AppError(503, "lora_library_not_configured", "本地 LoRA 库服务未配置")
    return _json(engine.lora_library_restore(_library_id(request)))


async def handle_lora_library_match_preview(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "lora_library_match_preview"):
        raise AppError(503, "lora_library_not_configured", "本地 LoRA 库服务未配置")
    body = await _json_body(request)
    if not isinstance(body, dict):
        raise ValidationError("匹配预览请求体必须是 JSON 对象")
    prompt = str(body.get("prompt") or "").strip()
    family = str(body.get("family") or "illustrious").strip().lower()
    if not prompt or len(prompt) > 2000:
        raise ValidationError("提示词长度必须为 1-2000 个字符")
    if family not in {"anima", "illustrious"}:
        raise ValidationError("模型族必须是 anima 或 illustrious")
    source_options = {}
    if "source_prompt" in body:
        source_prompt = body["source_prompt"]
        if not isinstance(source_prompt, str) or not source_prompt.strip() or len(source_prompt) > 4000:
            raise ValidationError("原始提示词长度必须为 1-4000 个字符")
        expected = re.sub(r"\s+", " ", source_prompt.strip())[:2000].strip()
        if re.sub(r"\s+", " ", prompt) != expected:
            raise ValidationError("匹配提示词必须与原始提示词一致")
        source_options["source_prompt"] = source_prompt
    limit = 8
    raw_limit = body.get("limit")
    if raw_limit is not None:
        try:
            limit = int(raw_limit)
        except (TypeError, ValueError) as exc:
            raise ValidationError("limit 必须是整数") from exc
    return _json(await engine.lora_library_match_preview(
        prompt, family=family, limit=max(1, min(limit, 20)), **source_options,
    ))


async def handle_lora_library_scan_local(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "lora_library_scan_local"):
        raise AppError(503, "lora_library_not_configured", "本地 LoRA 库服务未配置")
    return _json(await engine.lora_library_scan_local())

def _refine_engine(request: web.Request):
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "lora_library_refine"):
        raise AppError(503, "lora_refine_not_configured", "中文别名服务尚未就绪")
    return engine


async def handle_lora_library_refine(request: web.Request) -> web.Response:
    engine = _refine_engine(request)
    body = await _json_body(request)
    if not isinstance(body, dict):
        raise ValidationError("补全请求必须是 JSON 对象")
    ids = body.get("asset_ids")
    family = body.get("family")
    missing_only = body.get("missing_only", False)
    if ids is not None and (
        not isinstance(ids, list) or len(ids) > 2000
        or any(type(value) is not int or value <= 0 for value in ids)
    ):
        raise ValidationError("请选择有效的 LoRA，单次最多 2000 个")
    if family is not None and (not isinstance(family, str) or family not in {"anima", "illustrious"}):
        raise ValidationError("模型族必须是 anima 或 illustrious")
    if not isinstance(missing_only, bool):
        raise ValidationError("缺少中文名筛选必须是布尔值")
    return _json(engine.lora_library_refine(asset_ids=ids, family=family, missing_only=missing_only), status=202)


async def handle_lora_library_refine_job(request: web.Request) -> web.Response:
    return _json(_refine_engine(request).lora_library_refine_job(request.match_info["job_id"]))


async def handle_lora_library_refine_cancel(request: web.Request) -> web.Response:
    return _json(_refine_engine(request).lora_library_refine_cancel(request.match_info["job_id"]))


# ---------------- uploads ----------------

def _character_engine(request: web.Request):
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "characters_not_configured", "角色库尚未就绪")
    return engine


def _character_tag(value: Any) -> str:
    if (
        not isinstance(value, str) or not value or len(value) > 200
        or any(ch.isspace() or ord(ch) < 32 for ch in value)
        or any(ch in value for ch in "/\\?#<>")
        or value in {".", ".."}
    ):
        raise ValidationError("角色标签格式无效")
    return value


def _character_options(body: dict) -> None:
    if "include_character_appearance" in body and not isinstance(body["include_character_appearance"], bool):
        raise ValidationError("补全角色外貌必须是布尔值")
    if "character_confirmations" in body:
        values = body["character_confirmations"]
        if not isinstance(values, list) or len(values) > 8:
            raise ValidationError("一次最多选择 8 个角色")
        body["character_confirmations"] = list(dict.fromkeys(_character_tag(value) for value in values))


async def handle_characters_preview(request: web.Request) -> web.Response:
    body = await _json_body(request)
    if not isinstance(body, dict):
        raise ValidationError("识别预览请求体必须是 JSON 对象")
    prompt = body.get("prompt")
    family = body.get("family", "illustrious")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt.strip()) > 2000:
        raise ValidationError("提示词长度必须为 1-2000 个字符")
    if not isinstance(family, str) or family.strip().lower() not in {"anima", "illustrious"}:
        raise ValidationError("模型族必须是 anima 或 illustrious")
    options = {}
    if "source_prompt" in body:
        raw = body["source_prompt"]
        if not isinstance(raw, str) or not raw.strip() or len(raw) > 4000:
            raise ValidationError("原始提示词长度必须为 1-4000 个字符")
        if re.sub(r"\s+", " ", prompt.strip()) != re.sub(r"\s+", " ", raw.strip())[:2000].strip():
            raise ValidationError("匹配提示词必须与原始提示词一致")
        options["source_prompt"] = raw
    _character_options(body)
    if "include_character_appearance" in body:
        options["include_character_appearance"] = body["include_character_appearance"]
    limit = body.get("limit", 8)
    if type(limit) is not int:
        raise ValidationError("limit 必须是整数")
    return _json(await _character_engine(request).characters_preview(
        prompt.strip(), family=family.strip().lower(), limit=max(1, min(limit, 20)), **options,
    ))


async def handle_characters_search(request: web.Request) -> web.Response:
    query = request.query.get("q", "").strip()
    if len(query) > 100:
        raise ValidationError("角色搜索不能超过 100 个字符")
    try:
        limit = int(request.query.get("limit", "20"))
    except (TypeError, ValueError):
        raise ValidationError("limit 必须是整数") from None
    return _json(await _character_engine(request).characters_search(query, limit=max(1, min(limit, 50))))


async def handle_characters_update(request: web.Request) -> web.Response:
    body = await _json_body(request)
    names = body.get("zh_names") if isinstance(body, dict) else None
    if (
        not isinstance(names, list) or len(names) > 16
        or any(not isinstance(name, str) or not name.strip() or len(name) > 100
               or any(ord(ch) < 32 for ch in name) for name in names)
    ):
        raise ValidationError("中文别名需要最多 16 个名称，每个不超过 100 字")
    return _json(_character_engine(request).characters_update(
        _character_tag(request.match_info["tag"]), list(dict.fromkeys(name.strip() for name in names)),
    ))


async def handle_character_thumbnail(request: web.Request) -> web.Response:
    image = await _character_engine(request).character_thumbnail(_character_tag(request.match_info["tag"]))
    if image is None:
        raise AppError(404, "character_thumbnail_missing", "角色缩略图暂不可用")
    content_type, data = image
    return web.Response(body=data, content_type=content_type, headers={"Cache-Control": "private, max-age=3600"})


async def handle_characters_test(request: web.Request) -> web.Response:
    from desktop_runtime.character_catalog import validate_base_url, validate_source_urls

    body = await _json_body(request, required=False)
    if body is not None and not isinstance(body, dict):
        raise ValidationError("测试连接请求体必须是 JSON 对象")
    engine = _character_engine(request)
    if "base_urls" in (body or {}):
        try:
            base_urls = validate_source_urls(body["base_urls"])
        except ValueError:
            raise ValidationError("角色数据源必须是受支持的官方 HTTPS 地址") from None
        return _json(await engine.characters_test(base_urls=base_urls))
    base_url = (body or {}).get("base_url")
    if base_url is not None:
        try:
            base_url = validate_base_url(base_url)
        except (TypeError, ValueError):
            raise ValidationError("角色数据源必须是受支持的官方 HTTPS 地址") from None
    return _json(await engine.characters_test(base_url=base_url))


async def handle_characters_source_status(request: web.Request) -> web.Response:
    return _json(_character_engine(request).characters_source_status())


async def handle_characters_clear_cache(request: web.Request) -> web.Response:
    body = await _json_body(request)
    if not isinstance(body, dict) or body.get("confirm") is not True:
        raise ValidationError("请确认清空角色缓存；手动添加的中文名会保留")
    return _json(_character_engine(request).characters_clear_cache())


async def handle_upload(request: web.Request) -> web.Response:
    uploads = _ctx(request).get("uploads")
    if uploads is None:
        raise AppError(503, "not_configured", "上传存储未注入")
    max_bytes = _ctx(request)["max_upload_bytes"]
    parsed = await parse_upload(request, max_bytes)
    data = parsed.pop("data")
    try:
        await uploads.save(
            parsed["uploadId"],
            data,
            filename=parsed["filename"],
            content_type=parsed["contentType"],
            kind=parsed["kind"],
        )
    except AppError:
        raise
    except Exception as exc:
        logger.exception("上传保存失败")
        raise AppError(500, "upload_store_error", "上传保存失败") from exc
    parsed["name"] = parsed["filename"]
    try:
        from PIL import Image

        with Image.open(io.BytesIO(data)) as image:
            parsed["width"], parsed["height"] = image.size
    except Exception:
        pass
    # 只返回 ID 和本地 API URL，绝不返回绝对路径
    return _json(parsed, status=201)


async def handle_get_upload(request: web.Request) -> web.Response:
    uploads = _ctx(request).get("uploads")
    if uploads is None:
        raise AppError(503, "not_configured", "上传存储未注入")
    image = await uploads.get(request.match_info["id"])
    if image is None:
        raise AppError(404, "upload_not_found", "上传不存在或已失效")
    return web.Response(body=image.data, content_type=image.content_type or "application/octet-stream")


# ---------------- jobs ----------------

def _validate_job_payload(body: Any) -> dict:
    if not isinstance(body, dict):
        raise ValidationError("任务请求体需要 JSON 对象")
    body = dict(body)
    _character_options(body)
    mode = body.get("mode", "txt2img")
    if not isinstance(mode, str) or mode not in {"txt2img", "img2img"}:
        raise ValidationError("mode 必须是 txt2img 或 img2img")
    prompt = body.get("prompt", "")
    if not isinstance(prompt, str) or (mode == "txt2img" and not prompt.strip()):
        raise ValidationError("prompt 必须是非空字符串")
    if "upload_ids" in body and body["upload_ids"] is not None:
        ids = body["upload_ids"]
        if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
            raise ValidationError("upload_ids 需要字符串数组")
    if mode == "img2img":
        ref = body.get("ref_image")
        has_ref = isinstance(ref, dict) and isinstance(ref.get("url"), str) and bool(re.fullmatch(r"/api/v1/uploads/[^/?#]+", ref["url"]))
        if not has_ref and not body.get("upload_ids"):
            raise ValidationError("图生图需要先上传参考图")
        body["prompt"] = prompt
    for key in ("width", "height", "steps", "seed"):
        value = body.get(key)
        if value is None:
            continue
        try:
            number = int(value)
            if isinstance(value, bool) or (isinstance(value, float) and value != number) or number < (-1 if key == "seed" else 1):
                raise ValueError
            if key in {"width", "height"} and (number < 64 or number % 8):
                raise ValueError
            if key == "seed" and number >= 2**63 - 1:
                raise ValueError
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValidationError(f"{key} 需要有效整数") from exc
        body[key] = number
    if body.get("cfg") is not None:
        try:
            value = body["cfg"]
            cfg = float(value)
            if isinstance(value, bool) or not math.isfinite(cfg) or cfg < 0:
                raise ValueError
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValidationError("cfg 需要非负有限数值") from exc
        body["cfg"] = cfg
    return body


async def handle_submit_job(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    payload = _validate_job_payload(await _json_body(request))
    job = await engine.submit_job(payload)
    if not isinstance(job, JobRecord):
        raise AppError(500, "invalid_engine_result", "引擎返回了无效的任务记录")
    return _json(job.to_dict(), status=202)


async def handle_get_job(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    job = await engine.get_job(request.match_info["id"])
    if job is None:
        raise AppError(404, "job_not_found", "任务不存在")
    return _json(job.to_dict())


async def handle_cancel_job(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    ok = await engine.cancel_job(request.match_info["id"])
    if not ok:
        raise AppError(404, "job_not_found", "任务不存在或已结束")
    return _json({"id": request.match_info["id"], "cancelled": True})


# ---------------- history ----------------

def _history_query(request: web.Request) -> tuple[int, int, bool]:
    def _int_param(name: str, default: int, lo: int, hi: int) -> int:
        raw = request.query.get(name)
        if raw is None or raw == "":
            return default
        try:
            val = int(raw)
        except ValueError:
            raise ValidationError(f"参数 {name} 需要整数")
        return max(lo, min(val, hi))

    limit = _int_param("limit", 50, 1, 500)
    offset = _int_param("offset", 0, 0, 10_000_000)
    favorite = request.query.get("favorite", "").lower() in {"1", "true", "yes"}
    return limit, offset, favorite


async def handle_list_history(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    limit, offset, favorite = _history_query(request)
    cursor = request.query.get("cursor")
    if cursor:
        try:
            int(cursor)
        except (TypeError, ValueError):
            raise AppError(422, "invalid_cursor", "cursor 需要为整数")
    if hasattr(engine, "list_history_page"):
        page = await engine.list_history_page(
            limit=limit,
            offset=offset,
            favorite_only=favorite,
            cursor=cursor,
            q=request.query.get("q"),
            status=request.query.get("status"),
            trash=request.query.get("trash"),
        )
        page.pop("_rows", None)
        return _json(page)
    items = await engine.list_history(limit=limit, offset=offset, favorite_only=favorite)
    return _json([it.to_dict() if isinstance(it, HistoryEntry) else it for it in items])


async def handle_history_stats(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    return _json(await engine.history_stats())


async def handle_history_image(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    img = await engine.get_history_image(request.match_info["id"])
    if img is None:
        raise AppError(404, "history_not_found", "历史记录不存在")
    if not isinstance(img, ImageData):
        raise AppError(500, "invalid_engine_result", "引擎返回了无效的图片数据")
    return web.Response(body=img.data, content_type=img.content_type or "image/png")


async def handle_set_favorite(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    hid = request.match_info["id"]
    ok = await engine.set_favorite(hid, True)
    if not ok:
        raise AppError(404, "history_not_found", "历史记录不存在")
    return _json({"id": hid, "favorite": True})


async def handle_unset_favorite(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    hid = request.match_info["id"]
    ok = await engine.set_favorite(hid, False)
    if not ok:
        raise AppError(404, "history_not_found", "历史记录不存在")
    return _json({"id": hid, "favorite": False})


async def handle_delete_history(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    hid = request.match_info["id"]
    ok = await engine.delete_history(hid)  # 删除必须走 CoreEngine
    if not ok:
        raise AppError(404, "history_not_found", "历史记录不存在")
    return _json({"id": hid, "deleted": True})


async def handle_restore_history(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "restore_history"):
        raise AppError(501, "not_implemented", "当前引擎不支持恢复历史")
    hid = request.match_info["id"]
    if not await engine.restore_history(hid):
        raise AppError(404, "history_not_found", "历史记录不存在")
    return _json({"id": hid, "restored": True})


async def handle_purge_history(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "purge_history"):
        raise AppError(501, "not_implemented", "当前引擎不支持彻底删除历史")
    hid = request.match_info["id"]
    if not await engine.purge_history(hid):
        raise AppError(404, "history_not_found", "历史记录不存在")
    return _json({"id": hid, "purged": True})


async def handle_categories(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "categories"):
        return _json({"items": []})
    return _json(await engine.categories())


async def handle_favorites(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "list_favorites"):
        return _json({"items": [], "total": 0})
    return _json(await engine.list_favorites(request.query))


async def handle_create_favorite(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "create_favorite"):
        raise AppError(501, "not_implemented", "当前引擎不支持提示词收藏")
    body = await _json_body(request)
    if not isinstance(body, dict):
        raise ValidationError("收藏内容需要 JSON 对象")
    return _json(await engine.create_favorite(body), status=201)


async def handle_update_favorite(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "update_favorite"):
        raise AppError(501, "not_implemented", "当前引擎不支持编辑收藏")
    body = await _json_body(request)
    if not isinstance(body, dict):
        raise ValidationError("收藏内容需要 JSON 对象")
    if not await engine.update_favorite(request.match_info["id"], body):
        raise AppError(404, "favorite_not_found", "收藏不存在")
    return _json({"id": request.match_info["id"], "updated": True})


async def handle_delete_favorite(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None or not hasattr(engine, "delete_favorite"):
        raise AppError(501, "not_implemented", "当前引擎不支持删除收藏")
    if not await engine.delete_favorite(request.match_info["id"]):
        raise AppError(404, "favorite_not_found", "收藏不存在")
    return _json({"id": request.match_info["id"], "deleted": True})


# ---------------- diagnostics ----------------

def _normalize_diagnostics_contract(result: Any) -> dict[str, Any]:
    """Keep the public diagnostics payload stable across engine adapters."""
    if not isinstance(result, dict):
        raise AppError(500, "invalid_engine_result", "诊断引擎返回了无效数据")
    payload = dict(result)
    version = str(payload.get("version") or VERSION)

    app = payload.get("app") if isinstance(payload.get("app"), dict) else {}
    payload["app"] = {
        **app,
        "name": str(app.get("name") or "WineFox Desktop"),
        "version": str(app.get("version") or version),
        "build": str(app.get("build") or "desktop"),
    }
    plugin = payload.get("plugin") if isinstance(payload.get("plugin"), dict) else {}
    payload["plugin"] = {
        **plugin,
        "name": str(plugin.get("name") or "astrbot_plugin_comfyui_pro_UltraPlusMax"),
        "version": str(plugin.get("version") or version),
    }

    comfy = payload.get("comfyui") if isinstance(payload.get("comfyui"), dict) else {}
    connected = bool(comfy.get("connected", comfy.get("online", comfy.get("status") == "ok")))
    payload["comfyui"] = {
        "connected": connected,
        "status": "ok" if connected else str(comfy.get("status") or "fail"),
        "url": str(comfy.get("url") or comfy.get("server") or ""),
        "version": str(comfy.get("version") or ""),
        "latency_ms": comfy.get("latency_ms"),
        "queue": comfy.get("queue") if isinstance(comfy.get("queue"), dict) else {},
        "error": comfy.get("error"),
    }

    nodes = payload.get("nodes")
    if isinstance(nodes, list):
        nodes = {"total": len(nodes), "items": nodes, "missing": []}
    elif not isinstance(nodes, dict):
        nodes = {}
    missing = nodes.get("missing")
    if not isinstance(missing, list):
        missing = list(payload.get("missing_nodes") or [])
    payload["nodes"] = {
        **nodes,
        "total": nodes.get("total"),
        "missing": missing,
        "status": str(nodes.get("status") or ("warn" if missing else "ok")),
        "detail": str(nodes.get("detail") or ""),
    }

    catalog = payload.get("catalog") if isinstance(payload.get("catalog"), dict) else {}
    payload["catalog"] = {
        **catalog,
        "workflows": int(catalog.get("workflows") or 0),
        "valid_workflows": int(catalog.get("valid_workflows") or 0),
        "compatible_workflows": catalog.get("compatible_workflows"),
        "checkpoints": int(catalog.get("checkpoints") or 0),
        "loras": int(catalog.get("loras") or 0),
        "lora_profiles": int(catalog.get("lora_profiles") or 0),
        "status": str(catalog.get("status") or "unknown"),
    }

    health = payload.get("config_health")
    if not isinstance(health, list):
        health = payload.get("checks") if isinstance(payload.get("checks"), list) else []
    payload["config_health"] = [item for item in health if isinstance(item, dict)]
    failures = payload.get("failures")
    if not isinstance(failures, list):
        failures = payload.get("errors") if isinstance(payload.get("errors"), list) else []
    payload["failures"] = [item for item in failures if isinstance(item, dict)]
    log_tail = payload.get("log_tail") if isinstance(payload.get("log_tail"), dict) else {}
    lines = log_tail.get("lines") if isinstance(log_tail.get("lines"), list) else []
    payload["log_tail"] = {
        "available": bool(log_tail.get("available", lines)),
        "lines": [str(line) for line in lines],
        "truncated": bool(log_tail.get("truncated")),
        "detail": str(log_tail.get("detail") or ("暂无运行日志" if not lines else "")),
    }
    return payload


async def handle_diagnostics(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    result = _normalize_diagnostics_contract(await engine.diagnostics())
    return _json(result)


async def handle_diagnostics_export(request: web.Request) -> web.Response:
    engine = _ctx(request).get("engine")
    if engine is None:
        raise AppError(503, "core_engine_not_configured", "核心引擎未注入")
    result = _normalize_diagnostics_contract(await engine.diagnostics())
    return _json({
        "filename": "winefox-diagnostics.json",
        "content": json.dumps(result, ensure_ascii=False, indent=2),
    })


# ---------------- 路由表 ----------------

def register_routes(app: web.Application) -> None:
    app.router.add_get("/bootstrap/{token}", handle_bootstrap)
    app.router.add_get("/api/v1/health", handle_health)
    app.router.add_get("/api/health", handle_health)
    app.router.add_get("/api/v1/settings", handle_get_settings)
    app.router.add_patch("/api/v1/settings", handle_patch_settings)
    app.router.add_put("/api/v1/settings", handle_patch_settings)
    app.router.add_post("/api/v1/ai/models", handle_ai_list_models)
    app.router.add_post("/api/v1/ai/test", handle_ai_test_model)
    app.router.add_get("/api/v1/secrets", handle_get_secrets)
    app.router.add_put("/api/v1/secrets/{name}", handle_put_secret)
    app.router.add_delete("/api/v1/secrets/{name}", handle_delete_secret)
    app.router.add_post("/api/v1/comfyui/probe", handle_probe)
    app.router.add_get("/api/v1/comfyui", handle_probe)
    app.router.add_post("/api/v1/probe", handle_probe)
    app.router.add_get("/api/v1/catalog", handle_catalog)
    app.router.add_get("/api/v1/models", handle_catalog)
    app.router.add_get("/api/v1/lora/search", handle_lora_search)
    app.router.add_post("/api/v1/lora/downloads", handle_start_lora_download)
    app.router.add_get("/api/v1/lora/downloads/{id}", handle_get_lora_download)
    app.router.add_get("/api/v1/lora/preview", handle_lora_preview)
    app.router.add_post("/api/v1/lora/bridge/probe", handle_probe_lora_bridge)
    app.router.add_post("/api/v1/lora/test-connection", handle_test_lora_connection)
    app.router.add_get("/api/v1/lora/library", handle_lora_library_list)
    app.router.add_post("/api/v1/lora/library/refine", handle_lora_library_refine)
    app.router.add_get("/api/v1/lora/library/refine/{job_id}", handle_lora_library_refine_job)
    app.router.add_post("/api/v1/lora/library/refine/{job_id}/cancel", handle_lora_library_refine_cancel)
    app.router.add_get("/api/v1/lora/library/{id}", handle_lora_library_get)
    app.router.add_patch("/api/v1/lora/library/{id}", handle_lora_library_update)
    app.router.add_post("/api/v1/lora/library/{id}/quarantine", handle_lora_library_quarantine)
    app.router.add_post("/api/v1/lora/library/{id}/restore", handle_lora_library_restore)
    app.router.add_post("/api/v1/lora/library/match-preview", handle_lora_library_match_preview)
    app.router.add_post("/api/v1/lora/library/scan-local", handle_lora_library_scan_local)
    app.router.add_post("/api/v1/lora/profiles/import-json", handle_lora_profiles_import_json)
    app.router.add_get("/api/v1/lora/profiles/export-json", handle_lora_profiles_export_json)
    app.router.add_post("/api/v1/characters/preview", handle_characters_preview)
    app.router.add_get("/api/v1/characters", handle_characters_search)
    app.router.add_post("/api/v1/characters/test", handle_characters_test)
    app.router.add_get("/api/v1/characters/sources", handle_characters_source_status)
    app.router.add_post("/api/v1/characters/cache/clear", handle_characters_clear_cache)
    app.router.add_patch("/api/v1/characters/{tag}", handle_characters_update)
    app.router.add_get("/api/v1/characters/{tag}/thumbnail", handle_character_thumbnail)
    app.router.add_post("/api/v1/uploads", handle_upload)
    app.router.add_get("/api/v1/uploads/{id}", handle_get_upload)
    app.router.add_post("/api/v1/jobs", handle_submit_job)
    app.router.add_get("/api/v1/jobs/{id}", handle_get_job)
    app.router.add_post("/api/v1/jobs/{id}/cancel", handle_cancel_job)
    app.router.add_get("/api/v1/history", handle_list_history)
    app.router.add_get("/api/v1/history/stats", handle_history_stats)
    app.router.add_get("/api/v1/history/{id}/image", handle_history_image)
    app.router.add_post("/api/v1/history/{id}/favorite", handle_set_favorite)
    app.router.add_delete("/api/v1/history/{id}/favorite", handle_unset_favorite)
    app.router.add_delete("/api/v1/history/{id}", handle_delete_history)
    app.router.add_post("/api/v1/history/{id}/unfavorite", handle_unset_favorite)
    app.router.add_post("/api/v1/history/{id}/trash", handle_delete_history)
    app.router.add_post("/api/v1/history/{id}/restore", handle_restore_history)
    app.router.add_post("/api/v1/history/{id}/purge", handle_purge_history)
    app.router.add_get("/api/v1/categories", handle_categories)
    app.router.add_get("/api/v1/favorites", handle_favorites)
    app.router.add_post("/api/v1/favorites", handle_create_favorite)
    app.router.add_put("/api/v1/favorites/{id}", handle_update_favorite)
    app.router.add_delete("/api/v1/favorites/{id}", handle_delete_favorite)
    app.router.add_get("/api/v1/diagnostics", handle_diagnostics)
    app.router.add_post("/api/v1/diagnostics/export", handle_diagnostics_export)
