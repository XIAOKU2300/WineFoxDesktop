"""Serial, resumable evaluation through the real WineFox HTTP API.

Connection credentials belong in a private JSON file, never command arguments.
This runner does not read provider secrets, start ComfyUI, or change production
files. The owner of the runtime must enforce the shared 400-image/1500-AI budget.
Use --dry-run to validate the frozen cases without any network requests.
"""
from __future__ import annotations

import argparse
import asyncio
from collections import Counter
from contextlib import asynccontextmanager
import copy
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
import re
import sys
import time
from typing import Any
from urllib.parse import urlsplit
import uuid


TERMINAL_STATES = frozenset({"completed", "failed", "cancelled"})
PRIVATE_KEYS = frozenset({
    "apikey", "authorization", "cookie", "sessioncookie", "sessiontoken",
    "bootstrappath", "controltoken", "password", "secret",
})
KEY_PATTERN = re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b", re.I)
BEARER_PATTERN = re.compile(r"(?i)\bBearer\s+[^\s,;\"']+")
THINK_PATTERN = re.compile(r"<think(?:ing)?>.*?(?:</think(?:ing)?>|$)", re.I | re.S)


def sanitize(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            str(key): sanitize(item)
            for key, item in value.items()
            if re.sub(r"[_-]", "", str(key)).casefold() not in PRIVATE_KEYS
        }
    if isinstance(value, (list, tuple)):
        return [sanitize(item) for item in value]
    if isinstance(value, str):
        value = KEY_PATTERN.sub("[redacted]", value)
        value = BEARER_PATTERN.sub("Bearer [redacted]", value)
        return THINK_PATTERN.sub("[reasoning omitted]", value)
    return value


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def read_jsonl(path: Path | None) -> list[dict[str, Any]]:
    if path is None or not path.is_file():
        return []
    records = []
    with path.open("r", encoding="utf-8-sig") as source:
        for line in source:
            try:
                record = json.loads(line)
            except (ValueError, TypeError):
                continue
            if isinstance(record, dict):
                records.append(record)
    return records


def append_jsonl(path: Path, record: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8", newline="\n") as output:
        output.write(json.dumps(sanitize(record), ensure_ascii=False) + "\n")
        output.flush()


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def local_base_url(value: str) -> str:
    parsed = urlsplit(value)
    if (
        parsed.scheme != "http"
        or parsed.hostname not in {"127.0.0.1", "localhost", "::1"}
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("Evaluation HTTP endpoints must be owned loopback services")
    return value.rstrip("/")


def effective_prompt(case: dict[str, Any]) -> str:
    prompt = case["prompt"]
    repeat = case.get("input_transform", {}).get("repeat", 1)
    if type(repeat) is not int or not 1 <= repeat <= 3000:
        raise ValueError("Invalid input repeat count")
    return prompt * repeat


def build_payload(document: dict[str, Any], case: dict[str, Any], seed: int) -> dict[str, Any]:
    defaults = document["defaults"]
    payload = copy.deepcopy(defaults["payload"])
    payload.update({
        "family": case["family"],
        "workflow": defaults["workflow_by_family"][case["family"]],
        "negative_prompt": defaults.get("negative_prompt", ""),
    })
    payload.update(copy.deepcopy(case.get("payload", {})))
    payload.update({"prompt": effective_prompt(case), "seed": seed})
    return payload


def validate_document(document: dict[str, Any]) -> dict[str, Any]:
    cases = document.get("cases")
    seeds = document.get("fixed_seeds")
    if not isinstance(cases, list) or len(cases) < 40:
        raise ValueError("At least 40 cases are required")
    if not isinstance(seeds, list) or len(seeds) != 2 or len(set(seeds)) != 2:
        raise ValueError("Exactly two distinct fixed seeds are required")
    if any(type(seed) is not int or not 0 <= seed < 2**63 - 1 for seed in seeds):
        raise ValueError("Invalid fixed seed")
    ids = [case["id"] for case in cases]
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate case IDs")
    long_counts = {}
    for case in cases:
        if not re.fullmatch(r"[A-Z]\d{2}", case["id"]):
            raise ValueError("Invalid case ID")
        if case.get("family") not in {"illustrious", "anima"}:
            raise ValueError("Unsupported family in case")
        if case.get("entry") not in {"quickdraw", "advanced", "img2img", "character_replace"}:
            raise ValueError("Unknown UI entry")
        if not isinstance(case.get("prompt"), str) or not isinstance(case.get("expectation"), dict):
            raise ValueError("Missing input or expectation")
        if case.get("reference_case") and case["reference_case"] not in ids[:ids.index(case["id"])]:
            raise ValueError("Reference must identify an earlier case")
        effective_prompt(case)
        if case["category"] == "long_text":
            count = len(re.findall(r"[\u4e00-\u9fff]", case["prompt"]))
            if count < 300:
                raise ValueError("Long prompts must contain at least 300 Chinese characters")
            long_counts[case["id"]] = count
    controls = sum(case.get("no_ai_control") is True for case in cases)
    if controls < 20:
        raise ValueError("At least 20 no-AI controls are required")
    return {
        "cases": len(cases),
        "categories": dict(Counter(case["category"] for case in cases)),
        "no_ai_controls": controls,
        "ui_samples": sum(bool(case.get("ui_sample")) for case in cases),
        "fixed_seeds": seeds,
        "long_chinese_characters": long_counts,
    }


class ApiFailure(Exception):
    def __init__(self, status: int, body: Any):
        self.status = status
        self.body = sanitize(body)
        super().__init__(f"HTTP request returned status {status}")


class WineFoxClient:
    def __init__(self, connection: dict[str, Any]) -> None:
        import aiohttp

        self.connection = connection
        raw_url = connection.get("base_url") or connection.get("url")
        if not raw_url:
            raw_url = f"http://{connection.get('host', '127.0.0.1')}:{int(connection['port'])}"
        self.base_url = local_base_url(str(raw_url))
        self.session = aiohttp.ClientSession(
            cookie_jar=aiohttp.CookieJar(unsafe=True),
            headers={"X-WineFox-Client": "1"},
            timeout=aiohttp.ClientTimeout(total=180),
            trust_env=False,
        )

    async def bootstrap(self) -> None:
        cookie = self.connection.get("session_cookie") or self.connection.get("session_token")
        if cookie:
            self.session.cookie_jar.update_cookies({"winefox_session": str(cookie)})
        else:
            path = self.connection.get("bootstrapPath") or self.connection.get("bootstrap_path")
            if not isinstance(path, str) or not path.startswith("/bootstrap/") or "?" in path:
                raise ValueError("Private connection file needs bootstrap path or session cookie")
            await self.request("GET", path)
        await self.request("GET", "/api/v1/settings")

    async def request(
        self, method: str, path: str, *, payload: Any = None, data: Any = None,
    ) -> Any:
        if not path.startswith("/") or path.startswith("//"):
            raise ValueError("WineFox API path must be local")
        options = {}
        if payload is not None:
            options["json"] = payload
        if data is not None:
            options["data"] = data
        async with self.session.request(method, self.base_url + path, **options) as response:
            try:
                body = await response.json(content_type=None)
            except (ValueError, UnicodeDecodeError):
                body = {"ok": False, "error": {"message": "Non-JSON response"}}
            if response.status >= 400 or not isinstance(body, dict) or body.get("ok") is not True:
                raise ApiFailure(response.status, body)
            return body.get("data")

    async def image(self, path: str) -> bytes:
        if not path.startswith("/api/v1/history/") or not path.endswith("/image"):
            raise ValueError("Result image must come from WineFox history")
        async with self.session.get(self.base_url + path) as response:
            if response.status != 200:
                raise ApiFailure(response.status, {"error": {"message": "Image download failed"}})
            return await response.read()

    async def upload(self, path: Path) -> str:
        import aiohttp

        form = aiohttp.FormData()
        form.add_field("kind", "image")
        form.add_field("file", path.read_bytes(), filename=path.name, content_type="image/png")
        result = await self.request("POST", "/api/v1/uploads", data=form)
        return f"/api/v1/uploads/{result['uploadId']}"

    async def label(self, labels: dict[str, Any]) -> None:
        path = self.connection.get("context_path")
        if path:
            await self.request("POST", str(path), payload=labels)

    async def close(self) -> None:
        await self.session.close()


@asynccontextmanager
async def delayed_ai_fixture(delay: float):
    from aiohttp import web

    async def delayed_reply(request):
        # Consume but never retain or log authorization headers or request text.
        await request.read()
        await asyncio.sleep(delay)
        return web.json_response({
            "choices": [{"message": {"content": "blue teapot, white table"}, "finish_reason": "stop"}],
        })

    app = web.Application(client_max_size=1024 * 1024)
    app.router.add_post("/v1/chat/completions", delayed_reply)
    runner = web.AppRunner(app, access_log=None, shutdown_timeout=1)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    address = runner.addresses[0]
    try:
        yield f"http://127.0.0.1:{address[1]}/v1"
    finally:
        await runner.cleanup()


def empty_scores() -> dict[str, Any]:
    return {
        "viewed": False,
        "status": "unverified",
        "description_score": None,
        "negation_score": None,
        "character_score": None,
        "lora_score": None,
        "quality_score": None,
        "reasons": [],
    }


def png_execution_evidence(data: bytes) -> dict[str, Any]:
    from PIL import Image

    with Image.open(io.BytesIO(data)) as image:
        image.load()
        result: dict[str, Any] = {
            "format": image.format, "width": image.width, "height": image.height,
            "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data),
        }
        raw_prompt = image.info.get("prompt")
    try:
        graph = json.loads(raw_prompt) if isinstance(raw_prompt, str) else None
    except ValueError:
        graph = None
    if not isinstance(graph, dict):
        result["workflow_metadata"] = "unavailable"
        return result
    models = []
    sampling = []
    loras = []
    texts = []
    for node_id, node in graph.items():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs") or {}
        if not isinstance(inputs, dict):
            continue
        node_type = str(node.get("class_type") or "")
        for key in ("ckpt_name", "unet_name", "clip_name", "vae_name"):
            if isinstance(inputs.get(key), str):
                models.append({"node_id": node_id, "kind": key, "name": inputs[key]})
        if "Sampler" in node_type and any(key in inputs for key in ("steps", "seed", "noise_seed")):
            sampling.append({
                "node_id": node_id, "class_type": node_type,
                **{key: inputs[key] for key in (
                    "seed", "noise_seed", "steps", "cfg", "sampler_name", "scheduler",
                    "denoise", "start_at_step", "end_at_step",
                ) if key in inputs},
            })
        if "LoraLoader" in node_type:
            loras.append({
                "node_id": node_id, "class_type": node_type,
                **{key: inputs[key] for key in ("lora_name", "strength_model", "strength_clip")
                   if key in inputs},
            })
        if "CLIPTextEncode" in node_type and isinstance(inputs.get("text"), str):
            texts.append({"node_id": node_id, "text": inputs["text"]})
    result.update({
        "workflow_metadata": "png_prompt",
        "models": models, "sampling": sampling,
        "lora_nodes": loras, "text_nodes": texts,
    })
    return result


def save_new_image(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        if hashlib.sha256(path.read_bytes()).digest() != hashlib.sha256(data).digest():
            raise FileExistsError("Refusing to overwrite a different evaluation image")
        return
    with path.open("xb") as output:
        output.write(data)


def make_report_image(path: Path, data: bytes) -> dict[str, Any]:
    from PIL import Image

    with Image.open(io.BytesIO(data)) as source:
        image = source.convert("RGB")
    image.thumbnail((1280, 1280))
    output = b""
    while True:
        for quality in (88, 80, 72, 64, 56):
            buffer = io.BytesIO()
            image.save(buffer, format="JPEG", quality=quality, optimize=True)
            output = buffer.getvalue()
            if len(output) <= 500 * 1024:
                break
        if len(output) <= 500 * 1024:
            break
        if min(image.size) <= 256:
            raise ValueError("Unable to keep report image within 500 KB")
        image.thumbnail((int(image.width * .8), int(image.height * .8)))
    save_new_image(path, output)
    return {"path": str(path.resolve()), "bytes": len(output), "width": image.width, "height": image.height}


def relevant_events(
    paths: list[Path], *, sample_id: str, job_id: str | None,
    start_ns: int, end_ns: int,
) -> list[dict[str, Any]]:
    selected = []
    for path in paths:
        for event in read_jsonl(path):
            matches = event.get("sample_id") == sample_id
            if job_id is not None and str(event.get("job_id", "")) == job_id:
                matches = True
            if not matches and not event.get("sample_id") and not event.get("job_id"):
                timestamp = event.get("wall_time_ns")
                matches = isinstance(timestamp, int) and start_ns <= timestamp <= end_ns
            if matches:
                selected.append(sanitize(event))
    return selected


def observer_summary(events: list[dict[str, Any]]) -> dict[str, Any]:
    stages: dict[str, list[float]] = {}
    for event in events:
        if event.get("event") == "end" and isinstance(event.get("elapsed_ms"), (int, float)):
            stages.setdefault(str(event.get("stage", "unknown")), []).append(event["elapsed_ms"])
    llm = [
        event for event in events
        if event.get("stage") == "llm_request" and event.get("event") == "end"
    ]
    usage_events = [
        event for event in events
        if isinstance(event.get("usage"), dict) or event.get("finish_reason") is not None
    ]
    return {
        "stage_durations_ms": stages,
        "llm_observed_calls": len(llm),
        "llm_calls": llm,
        "provider_usage_events": usage_events,
        "usage_status": "recorded" if usage_events else "unavailable",
        "source_events": events,
    }


class Evaluator:
    def __init__(self, args: argparse.Namespace, document: dict[str, Any], connection: dict[str, Any]):
        self.args = args
        self.document = document
        self.connection = connection
        self.client = WineFoxClient(connection)
        self.catalog: dict[str, Any] = {}
        self.saved_settings: dict[str, Any] = {}
        self.history = read_jsonl(args.output)
        self.reference_history = [
            row for path in args.reference_results for row in read_jsonl(path)
        ]
        self.new_image_attempts = 0
        self.new_images = 0
        self.gpu_url = local_base_url(args.comfy_url or connection["comfy_url"]) if (
            args.comfy_url or connection.get("comfy_url")
        ) else None

    async def start(self) -> None:
        await self.client.bootstrap()
        self.saved_settings = await self.client.request("GET", "/api/v1/settings")
        self.catalog = await self.client.request("GET", "/api/v1/catalog")

    async def set_variant(self, variant: str) -> None:
        ai = dict(self.saved_settings.get("ai_provider") or {})
        vision = dict(self.saved_settings.get("vision_provider") or {})
        if variant == "no_ai":
            ai["enabled"] = False
            vision["enabled"] = False
        await self.client.request("PATCH", "/api/v1/settings", payload={
            "ai_provider": ai, "vision_provider": vision,
        })

    async def close(self) -> None:
        try:
            if self.saved_settings:
                await self.client.request("PATCH", "/api/v1/settings", payload={
                    "ai_provider": self.saved_settings.get("ai_provider", {}),
                    "vision_provider": self.saved_settings.get("vision_provider", {}),
                })
        finally:
            await self.client.close()

    def existing(self, case_id: str, variant: str, seed: int) -> dict[str, Any] | None:
        for record in reversed(self.history):
            if (
                record.get("phase") == self.args.phase
                and record.get("case_id") == case_id
                and record.get("variant") == variant
                and record.get("seed") == seed
                and record.get("status") not in {"runner_error", "runner_timeout"}
            ):
                return record
        return None

    def reference(self, case_id: str, variant: str, seed: int) -> Path | None:
        for pool in (self.reference_history, self.history):
            for record in reversed(pool):
                if (
                    record.get("case_id") == case_id and record.get("seed") == seed
                    and record.get("variant") == variant and record.get("image_path")
                ):
                    path = Path(record["image_path"])
                    if path.is_file():
                        return path
        return None

    def catalog_problem(self, payload: dict[str, Any]) -> dict[str, Any] | None:
        workflow = str(payload.get("workflow") or "")
        entry = next((
            item for item in self.catalog.get("workflows", [])
            if workflow in {item.get("name"), item.get("id")}
        ), None)
        if entry is None:
            return {"reason": "workflow_not_in_catalog", "workflow": workflow}
        if not entry.get("valid") or entry.get("missing_nodes") or entry.get("missing_models"):
            return {"reason": "workflow_prerequisites_unavailable", "workflow": entry}
        return None

    async def gpu_sample(self) -> dict[str, Any] | None:
        if not self.gpu_url:
            return None
        import aiohttp

        try:
            async with self.client.session.get(
                self.gpu_url + "/system_stats", timeout=aiohttp.ClientTimeout(total=3),
            ) as response:
                if response.status != 200:
                    return None
                data = await response.json()
            devices = []
            for device in data.get("devices", []):
                total, free = device.get("vram_total"), device.get("vram_free")
                devices.append({
                    "name": device.get("name"), "type": device.get("type"),
                    "index": device.get("index"), "vram_total": total, "vram_free": free,
                    "vram_used": total - free if isinstance(total, (int, float)) and isinstance(free, (int, float)) else None,
                    "torch_vram_total": device.get("torch_vram_total"),
                    "torch_vram_free": device.get("torch_vram_free"),
                })
            return {"wall_time_ns": time.time_ns(), "devices": devices}
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError):
            return None

    async def run_one(self, case: dict[str, Any], variant: str, seed: int) -> dict[str, Any]:
        sample_id = f"{self.args.phase}-{variant}-{case['id']}-{seed}"
        if self.args.rerun:
            sample_id += "-" + uuid.uuid4().hex[:8]
        started_ns = time.time_ns()
        started = time.perf_counter()
        payload = build_payload(self.document, case, seed)
        kind = case.get("kind", "generation")
        record: dict[str, Any] = {
            "schema": "winefox-real-eval-result-v1",
            "phase": self.args.phase, "case_id": case["id"], "sample_id": sample_id,
            "variant": variant, "seed": seed, "category": case["category"],
            "entry": case["entry"], "family": case["family"], "kind": kind,
            "started_at": utc_now(), "started_ns": started_ns,
            "input": payload["prompt"], "input_characters": len(payload["prompt"]),
            "expectation": copy.deepcopy(case["expectation"]), "payload": payload,
            "scores": empty_scores(), "status": "unverified",
            "provider_model": self.saved_settings.get("ai_provider", {}).get("model"),
        }
        await self.client.label({
            "phase": self.args.phase, "run_id": self.args.phase,
            "case_id": case["id"], "sample_id": sample_id, "variant": variant,
            "family": case["family"], "seed": seed,
        })
        if kind == "generation":
            problem = self.catalog_problem(payload)
            if problem:
                record["unverified_reason"] = problem
                return record
        if case.get("reference_case"):
            path = self.reference(case["reference_case"], variant, seed)
            if path is None:
                record["unverified_reason"] = {"reason": "reference_image_unavailable", "reference_case": case["reference_case"]}
                return record
            record["reference"] = {
                "case_id": case["reference_case"], "path": str(path.resolve()),
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            }
            payload["ref_image"] = {"url": await self.client.upload(path)}
        try:
            if kind == "preview":
                preview_payload = {
                    "prompt": payload["prompt"], "family": case["family"],
                    "include_character_appearance": payload["include_character_appearance"],
                }
                record["response"] = await self.client.request(
                    "POST", case["endpoint"], payload=preview_payload,
                )
                record["status"] = "preview_completed"
            elif case.get("fault", {}).get("type") == "ai_timeout":
                current = await self.client.request("GET", "/api/v1/settings")
                try:
                    async with delayed_ai_fixture(float(case["fault"]["fixture_delay_seconds"])) as endpoint:
                        await self.client.request("PATCH", "/api/v1/settings", payload={
                            "ai_provider": {"enabled": True, "base_url": endpoint, "timeout_seconds": case["fault"]["timeout_seconds"]},
                        })
                        record["fault"] = {**case["fault"], "provider_requests_are_local_fixture": True}
                        await self.generate(payload, record)
                finally:
                    await self.client.request("PATCH", "/api/v1/settings", payload={
                        "ai_provider": current["ai_provider"],
                    })
            else:
                await self.generate(payload, record)
        except ApiFailure as exc:
            record.update({"status": "rejected", "http_status": exc.status, "api_error": exc.body})
        except Exception as exc:
            # Third-party exceptions can contain URLs or request credentials.
            record.update({"status": "runner_error", "error_type": type(exc).__name__})
        finished_ns = time.time_ns()
        record.update({
            "finished_at": utc_now(), "finished_ns": finished_ns,
            "total_seconds": round(time.perf_counter() - started, 3),
        })
        events = relevant_events(
            self.args.events, sample_id=sample_id, job_id=record.get("job_id"),
            start_ns=started_ns, end_ns=finished_ns,
        )
        record["observability"] = observer_summary(events)
        record["technical_check"] = technical_check(record)
        return record

    async def generate(self, payload: dict[str, Any], record: dict[str, Any]) -> None:
        if self.new_image_attempts >= self.args.max_new_images:
            record.update({"status": "unverified", "unverified_reason": {"reason": "runner_image_attempt_limit"}})
            return
        self.new_image_attempts += 1
        payload["client_request_id"] = record["sample_id"]
        job = await self.client.request("POST", "/api/v1/jobs", payload=payload)
        record["job_id"] = str(job["id"])
        if self.connection.get("job_context_path"):
            await self.client.request("POST", str(self.connection["job_context_path"]), payload={
                "job_id": record["job_id"], "sample_id": record["sample_id"],
                "case_id": record["case_id"], "phase": record["phase"],
                "variant": record["variant"], "seed": record["seed"],
            })
        polls = []
        gpu_samples = []
        deadline = time.monotonic() + self.args.job_timeout
        last_gpu_sample = 0.0
        previous_status = None
        while True:
            status = job.get("status")
            if status != previous_status:
                polls.append({"status": status, "wall_time_ns": time.time_ns()})
                previous_status = status
            if time.monotonic() - last_gpu_sample >= self.args.gpu_interval:
                sample = await self.gpu_sample()
                if sample is not None:
                    gpu_samples.append(sample)
                last_gpu_sample = time.monotonic()
            if status in TERMINAL_STATES:
                break
            if time.monotonic() >= deadline:
                await self.client.request("POST", f"/api/v1/jobs/{job['id']}/cancel", payload={})
                record.update({"status": "runner_timeout", "job": job})
                break
            await asyncio.sleep(self.args.poll_interval)
            job = await self.client.request("GET", f"/api/v1/jobs/{job['id']}")
        record["job"] = job
        record["job_status_poll_observations"] = polls
        record["gpu_samples"] = gpu_samples
        used = [
            device["vram_used"] for sample in gpu_samples for device in sample["devices"]
            if isinstance(device.get("vram_used"), (int, float))
        ]
        record["sampled_vram_used_peak_bytes"] = max(used) if used else None
        if record["status"] != "runner_timeout":
            record["status"] = str(job.get("status") or "unknown")
        debug = (job.get("meta") or {}).get("prompt_debug") or {}
        record["prompt_debug"] = debug
        record["final_positive"] = debug.get("final_prompt")
        record["final_negative"] = debug.get("negative_prompt")
        record["loras"] = debug.get("loras")
        record["character_recognition"] = debug.get("character_recognition")
        record["auto_lora"] = debug.get("auto_lora")
        record["user_error"] = job.get("error")
        if record["status"] != "completed" or not isinstance(job.get("image"), dict):
            return
        data = await self.client.image(job["image"]["url"])
        evidence = png_execution_evidence(data)
        image_path = self.args.images / f"{record['sample_id']}.png"
        save_new_image(image_path, data)
        record["image_path"] = str(image_path.resolve())
        record["image_evidence"] = evidence
        self.new_images += 1
        if self.args.report_images is not None:
            record["report_image"] = make_report_image(
                self.args.report_images / f"{record['sample_id']}.jpg", data,
            )
        page = await self.client.request("GET", f"/api/v1/history?limit=10&q={record['seed']}")
        record["history"] = next((
            item for item in page.get("items", [])
            if str(item.get("job_id")) == record["job_id"]
        ), None)
        if self.args.verify_favorites and record["case_id"] in self.args.favorite_cases:
            history_id = str(job["image"]["id"])
            await self.client.request("POST", f"/api/v1/history/{history_id}/favorite", payload={})
            favorite_page = await self.client.request("GET", "/api/v1/history?favorite=1&limit=500")
            record["favorite_verified"] = any(str(item.get("id")) == history_id for item in favorite_page.get("items", []))


def technical_check(record: dict[str, Any]) -> dict[str, Any]:
    expected = record["expectation"]
    outcome = expected.get("outcome")
    status = record["status"]
    result: dict[str, Any] = {
        "status_matches_expected": None, "visual_expectations": "unverified",
        "expected_loras": expected.get("lora_names", []),
        "actual_loras": [item.get("name") for item in record.get("loras") or []],
    }
    if outcome == "rejected":
        result["status_matches_expected"] = status == "rejected" and record.get("http_status") == expected.get("http_status")
    elif outcome == "rejected_or_failed":
        error_text = str(record.get("user_error") or record.get("api_error") or "")
        result["status_matches_expected"] = status in {"failed", "rejected"} and expected.get("error_text_contains", "") in error_text
    elif outcome == "bounded_validation_or_generation":
        result["status_matches_expected"] = status in {"failed", "rejected", "completed"}
        result["accepted_semantically_empty_or_oversize_input"] = status == "completed"
    elif outcome == "fallback_generation":
        result["status_matches_expected"] = status == "completed" and record.get("prompt_debug", {}).get("source") != "llm"
    elif record.get("kind") == "preview":
        result["status_matches_expected"] = status == "preview_completed"
    elif status != "unverified":
        result["status_matches_expected"] = status == "completed" and bool(record.get("image_path"))
    normalize = lambda name: str(name or "").replace("\\", "/").casefold()
    actual = {normalize(name) for name in result["actual_loras"]}
    required = {normalize(name) for name in result["expected_loras"]}
    forbidden = {normalize(name) for name in expected.get("forbidden_lora_names", [])}
    result["expected_loras_loaded"] = required <= actual if required else None
    result["forbidden_loras_loaded"] = sorted(forbidden & actual)
    return result


async def run(args: argparse.Namespace, document: dict[str, Any]) -> int:
    connection = read_json(args.connection)
    evaluator = Evaluator(args, document, connection)
    try:
        await evaluator.start()
        for variant in args.variants:
            await evaluator.set_variant(variant)
            for case in document["cases"]:
                if args.case_ids and case["id"] not in args.case_ids:
                    continue
                if variant == "no_ai" and case.get("no_ai_control") is not True:
                    continue
                for seed in document["fixed_seeds"]:
                    if args.seeds and seed not in args.seeds:
                        continue
                    if not args.rerun and evaluator.existing(case["id"], variant, seed):
                        print(f"{case['id']} {variant} {seed}: existing", flush=True)
                        continue
                    result = await evaluator.run_one(case, variant, seed)
                    append_jsonl(args.output, result)
                    evaluator.history.append(result)
                    print(
                        f"{case['id']} {variant} {seed}: {result['status']} "
                        f"images={evaluator.new_images} attempts={evaluator.new_image_attempts}",
                        flush=True,
                    )
    finally:
        await evaluator.close()
    print(json.dumps({
        "phase": args.phase, "new_images": evaluator.new_images,
        "new_image_attempts": evaluator.new_image_attempts,
        "results": str(args.output.resolve()),
    }, ensure_ascii=False), flush=True)
    return 0


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument("--cases", type=Path, default=Path(__file__).with_name("cases.json"))
    result.add_argument("--dry-run", action="store_true")
    result.add_argument("--connection", type=Path)
    result.add_argument("--output", type=Path)
    result.add_argument("--images", type=Path)
    result.add_argument("--report-images", type=Path)
    result.add_argument("--events", type=Path, action="append", default=[])
    result.add_argument("--reference-results", type=Path, action="append", default=[])
    result.add_argument("--phase", default="t13")
    result.add_argument("--variants", default="ai,no_ai")
    result.add_argument("--case-ids", default="")
    result.add_argument("--seeds", default="")
    result.add_argument("--comfy-url")
    result.add_argument("--max-new-images", type=int, default=140)
    result.add_argument("--job-timeout", type=float, default=900)
    result.add_argument("--poll-interval", type=float, default=1)
    result.add_argument("--gpu-interval", type=float, default=3)
    result.add_argument("--rerun", action="store_true")
    result.add_argument("--verify-favorites", action="store_true")
    result.add_argument("--favorite-cases", default="S01,S03,C07,L17,I37")
    return result


def main() -> int:
    args = parser().parse_args()
    try:
        document = read_json(args.cases)
        validation = validate_document(document)
        if args.dry_run:
            print(json.dumps(validation, ensure_ascii=False, indent=2))
            return 0
        if not args.connection or not args.output or not args.images:
            raise ValueError("Execution needs --connection, --output and --images")
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,48}", args.phase):
            raise ValueError("Invalid phase")
        if not 1 <= args.max_new_images <= 400:
            raise ValueError("Image attempt limit must be between 1 and 400")
        if args.job_timeout <= 0 or args.poll_interval <= 0 or args.gpu_interval <= 0:
            raise ValueError("Timeout and polling intervals must be positive")
        args.variants = [item.strip() for item in args.variants.split(",") if item.strip()]
        if not args.variants or any(item not in {"ai", "no_ai"} for item in args.variants):
            raise ValueError("Variants must be ai or no_ai")
        args.case_ids = {item for item in args.case_ids.split(",") if item}
        if args.case_ids - {case["id"] for case in document["cases"]}:
            raise ValueError("Unknown case ID")
        args.seeds = {int(item) for item in args.seeds.split(",") if item}
        if args.seeds - set(document["fixed_seeds"]):
            raise ValueError("Seeds must come from frozen case data")
        args.favorite_cases = {item for item in args.favorite_cases.split(",") if item}
        return asyncio.run(run(args, document))
    except KeyboardInterrupt:
        print("Evaluation interrupted", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"Evaluation stopped: {type(exc).__name__}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
