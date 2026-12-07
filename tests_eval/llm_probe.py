"""Measure the real prompt-AI call sites without ComfyUI or image generation.

Each sample runs the production method with its production timeout. The provider
file is read only in this process; its values are never printed or written.
Request bodies, reasoning text and provider errors are not recorded.
"""
from __future__ import annotations

import argparse
import asyncio
from collections import defaultdict
import json
from pathlib import Path
import statistics
import sys
import tempfile
import time
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import aiohttp  # noqa: E402

from desktop_runtime import llm_client  # noqa: E402
from desktop_runtime.character_catalog import REQUEST_TIMEOUT_SECONDS  # noqa: E402
from desktop_runtime.engine import DesktopEngine  # noqa: E402
from desktop_runtime.lora_llm_match import LoraLlmMatchService  # noqa: E402
from desktop_runtime.lora_profile_refine import LoraProfileRefineService  # noqa: E402
from desktop_runtime.lora_search import LoraSearchService  # noqa: E402
from tests_eval.run_eval import append_jsonl, effective_prompt, read_json, read_jsonl  # noqa: E402

CHARACTER_QUERIES = {
    "蒂法": "tifa_lockhart", "闲云": "xianyun_(genshin_impact)",
    "留云借风真君": "xianyun_(genshin_impact)", "坎蒂丝": "candace_(genshin_impact)",
    "初音未来": "hatsune_miku", "雷电将军": "raiden_shogun", "青岚测试员甲乙丙": None,
}
SEARCH_QUERIES = ("维里奈", "原神 闲云", "岩泽雅美", "鸣潮 爱弥斯")
# The first two limits mirror the hard-coded callers in lora_library / lora_search.
LORA_MATCH_SECONDS = 10.0
SEARCH_PLAN_SECONDS = 5.0


class Config:
    def __init__(self, base_url: str, model: str, key: str) -> None:
        self._settings = {"ai_provider": {
            "enabled": True, "base_url": base_url, "model": model, "timeout_seconds": 60,
        }}
        self._key = key

    def snapshot(self):
        return self._settings

    def get_secret(self, name):
        return self._key if name == "ai_api_key" else None


class HttpLog:
    """Record one row per HTTP request, including requests cut off by a timeout."""

    def __init__(self) -> None:
        self.rows: list[dict] = []
        original_post = aiohttp.ClientSession.post
        original_read = llm_client._read_response
        log = self

        def post(session, url, **kwargs):
            body = kwargs.get("json") or {}
            log.rows.append({"max_tokens": body.get("max_tokens"), "started": time.monotonic(),
                             "finish_reason": "interrupted"})
            return original_post(session, url, **kwargs)

        async def read(response, *args, **kwargs):
            row = log.rows[-1]
            raw = await original_read(response, *args, **kwargs)
            row.update(seconds=round(time.monotonic() - row["started"], 2), status=response.status,
                       finish_reason="error")
            try:
                data = json.loads(raw)
                choice = data["choices"][0]
                usage = data.get("usage") or {}
                row.update(
                    finish_reason=choice.get("finish_reason"),
                    empty=not str(choice["message"].get("content") or "").strip(),
                    has_reasoning=bool(choice["message"].get("reasoning_content")),
                    prompt_tokens=usage.get("prompt_tokens"),
                    completion_tokens=usage.get("completion_tokens"),
                    reasoning_tokens=(usage.get("completion_tokens_details") or {}).get("reasoning_tokens"),
                )
            except (KeyError, IndexError, TypeError, ValueError):
                pass
            return raw

        aiohttp.ClientSession.post = post
        llm_client._read_response = read

    def take(self) -> list[dict]:
        rows, self.rows = self.rows, []
        for row in rows:
            row.pop("started")
        return rows


def samples(document: dict, config: Config, repeat: int):
    loras = document["inventory_loras"]

    def candidates(family):
        return [{
            "key": key, "character": item["role"], "name": Path(item["name"]).stem,
            "lora_name": item["name"], "aliases": item["aliases"], "trigger_words": item["triggers"],
        } for key, item in loras.items() if item["family"] == family]

    async def connection():
        client = llm_client.OpenAICompatibleLLMClient(
            config.snapshot()["ai_provider"]["base_url"], config.get_secret("ai_api_key"))
        reply = await client.test_completion(config.snapshot()["ai_provider"]["model"])
        return {"ok": bool(reply), "reply_is_ok": reply.strip(" .\"'").upper() == "OK"}

    def prompt(case):
        async def run():
            result = await DesktopEngine._prepare_prompt(
                SimpleNamespace(config=config), {"prompt": effective_prompt(case), "family": case["family"]})
            return {"ok": result.source == "llm", "output": result.final_prompt[:1500],
                    "warnings": result.warnings}
        return run

    def character(query, expected):
        async def run():
            tags = await asyncio.wait_for(
                DesktopEngine._character_ai_candidates(SimpleNamespace(config=config), query),
                REQUEST_TIMEOUT_SECONDS)
            return {"ok": expected in tags if expected else not tags, "output": tags}
        return run

    def match(case):
        async def run():
            # Every sample gets an empty cache, as on the user's first request.
            with tempfile.TemporaryDirectory() as root:
                service = LoraLlmMatchService(config=config, data_root=Path(root))
                try:
                    result = await asyncio.wait_for(service.match(
                        prompt=case["prompt"], candidates=candidates(case["family"]),
                        family=case["family"], limit=8), LORA_MATCH_SECONDS)
                finally:
                    cached = len(list(Path(root).rglob("*.json")))
                matched = (result.get("matched") or {}).get("lora_name")
                expected = case["expectation"]["lora_names"]
                return {"ok": matched in expected if expected else matched is None,
                        "output": matched, "cached_files": cached}
        return run

    def refine(item):
        async def run():
            refiner = LoraProfileRefineService(db=None, config=config, data_root=Path("."))
            result = await refiner.refine_profile({
                "character": Path(item["name"]).stem, "lora_name": item["name"],
                "trigger_words": item["triggers"], "aliases": []}, manual=True)
            return {"ok": result["refinement"]["status"] == "completed",
                    "output": {key: result.get(key) for key in ("character", "aliases")}}
        return run

    def search(query):
        async def run():
            with tempfile.TemporaryDirectory() as root:
                service = LoraSearchService(config=config, data_root=Path(root))
                plan = await asyncio.wait_for(
                    service._llm_civitai_search_terms(query, "illustrious"), SEARCH_PLAN_SECONDS)
            return {"ok": bool(plan.get("queries")), "output": plan}
        return run

    for index in range(repeat):
        for number in range(3):
            yield "connection_test", f"try{number}", index, connection
        for case in document["cases"]:
            if case["category"] != "abnormal":
                yield "prompt", case["id"], index, prompt(case)
        for query, expected in CHARACTER_QUERIES.items():
            yield "character", query, index, character(query, expected)
        for case in document["cases"]:
            if case["category"] in {"auto_lora", "character"}:
                yield "lora_match", case["id"], index, match(case)
        for key, item in loras.items():
            if item["triggers"]:
                yield "lora_refine", key, index, refine(item)
        for query in SEARCH_QUERIES:
            yield "lora_search", query, index, search(query)


def summarize(records: list[dict]) -> None:
    groups = defaultdict(list)
    for record in records:
        groups[(record["phase"], record["site"])].append(record)
    print("phase | site | ok/total | calls | empty | cut | avg s | max s | avg completion tokens")
    for (phase, site), rows in groups.items():
        calls = [call for row in rows for call in row["calls"]]
        seconds = [row["seconds"] for row in rows]
        tokens = sum(call.get("completion_tokens") or 0 for call in calls)
        print(" | ".join(map(str, (
            phase, site, f"{sum(row['ok'] for row in rows)}/{len(rows)}", len(calls),
            sum(bool(call.get("empty")) for call in calls),
            sum(call["finish_reason"] == "interrupted" for call in calls),
            round(statistics.mean(seconds), 1), round(max(seconds), 1), round(tokens / len(rows)),
        ))))


async def run(args) -> None:
    secret = json.loads(args.provider.read_text(encoding="utf-8-sig"))
    model = args.model or secret["model"]
    if args.list_models:
        client = llm_client.OpenAICompatibleLLMClient(secret["base_url"], secret["api_key"])
        print("\n".join(await client.list_models()))
        return
    config = Config(secret["base_url"], model, secret["api_key"])
    log = HttpLog()
    history = read_jsonl(args.output)
    used = sum(len(record["calls"]) for record in history)
    rate_limited = 0
    done = {(r["phase"], r["site"], r["sample"], r["repeat"]) for r in history}
    for site, sample, index, action in samples(read_json(args.cases), config, args.repeat):
        if args.sites and site not in args.sites or (args.phase, site, sample, index) in done:
            continue
        if used >= args.max_calls:
            print("AI call limit reached")
            break
        for attempt in range(4):
            await asyncio.sleep(args.interval)
            started = time.monotonic()
            try:
                outcome = await action()
            except Exception as exc:  # noqa: BLE001 - only the type is safe to keep
                outcome = {"ok": False, "error": type(exc).__name__}
            seconds = time.monotonic() - started
            calls = log.take()
            used += len(calls)
            if not any(call.get("status") == 429 for call in calls):
                break
            # A rate-limited sample says nothing about the model: wait, then repeat it.
            rate_limited += 1
            await asyncio.sleep(65)
        else:
            print("Provider rate limit persists; stopped")
            break
        record = {"phase": args.phase, "model": model, "site": site, "sample": sample, "repeat": index,
                  "seconds": round(seconds, 2), **outcome, "calls": calls}
        append_jsonl(args.output, record)
        history.append(record)
    summarize([record for record in history if record["phase"] == args.phase])
    print(f"total AI calls: {used}; rate-limited samples repeated: {rate_limited}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--provider", type=Path, required=True)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--cases", type=Path, default=Path(__file__).with_name("cases.json"))
    parser.add_argument("--phase", default="before")
    parser.add_argument("--model", default="")
    parser.add_argument("--sites", nargs="*", default=[])
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument("--max-calls", type=int, default=900)
    parser.add_argument("--interval", type=float, default=4.0, help="pause before each sample")
    parser.add_argument("--list-models", action="store_true")
    asyncio.run(run(parser.parse_args()))
