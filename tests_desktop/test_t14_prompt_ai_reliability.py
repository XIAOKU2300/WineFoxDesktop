"""T14: prompt AI behaviour with reasoning models and rate limits.

The reasoning fixture keeps the shape recorded from a real provider on
2026-12-07: every allowed token went to reasoning, so the reply was empty.
"""

import json
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase

from aiohttp import web

from desktop_runtime import llm_client
from desktop_runtime.engine import DesktopEngine
from desktop_runtime.llm_client import AIProviderError, OpenAICompatibleLLMClient
from desktop_runtime.lora_llm_match import LoraLlmMatchService

CANDIDATES = [{"key": "tifa", "character": "Tifa Lockhart", "aliases": ["蒂法"],
               "lora_name": "tifa.safetensors", "trigger_words": ["tifa lockhart"]}]
MATCH = json.dumps({"key": "tifa", "confidence": 0.99, "matched_text": "蒂法", "reason": "named"})


def reply(content, *, finish="stop", reasoning=0, tokens=20):
    message = {"role": "assistant", "content": content}
    if reasoning:
        message["reasoning_content"] = "The user wants OK"
    return {"choices": [{"message": message, "finish_reason": finish}],
            "usage": {"completion_tokens": tokens,
                      "completion_tokens_details": {"reasoning_tokens": reasoning}}}


class ProviderCase(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.limits = []
        self.answer = "OK"
        self.needs = 0  # reasoning tokens the fake model spends before answering
        self.status = 200
        getattr(llm_client, "_reasoning_models", set()).clear()

        async def handle(request):
            limit = (await request.json())["max_tokens"]
            self.limits.append(limit)
            if self.status != 200:
                return web.json_response({"error": "busy"}, status=self.status)
            if self.needs and limit <= self.needs:
                return web.json_response(reply("", finish="length", reasoning=limit, tokens=limit))
            return web.json_response(reply(self.answer, reasoning=self.needs))

        app = web.Application()
        app.router.add_post("/v1/chat/completions", handle)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", 0).start()
        self.addAsyncCleanup(self.runner.cleanup)
        self.base_url = f"http://127.0.0.1:{self.runner.addresses[0][1]}/v1"
        self.client = OpenAICompatibleLLMClient(self.base_url, "fixture")
        settings = {"ai_provider": {"enabled": True, "base_url": self.base_url, "model": "m"}}
        self.config = SimpleNamespace(snapshot=lambda: settings, get_secret=lambda name: "fixture")


class ReasoningModels(ProviderCase):
    async def test_exhausted_budget_retries_once_then_is_remembered(self):
        self.needs = 650
        for _ in range(2):
            data = await self.client.complete([], model="m", max_tokens=180)
            self.assertEqual(data["choices"][0]["message"]["content"], "OK")
        self.assertEqual(len(self.limits), 3)
        self.assertEqual(self.limits[0], 180)
        self.assertGreater(self.limits[2], 650)

    async def test_plain_model_keeps_its_small_budget(self):
        for _ in range(2):
            await self.client.complete([], model="m", max_tokens=180)
        self.assertEqual(self.limits, [180, 180])

    async def test_never_ending_reasoning_stops_after_one_retry(self):
        self.needs = 10**6
        await self.client.complete([], model="m", max_tokens=180)
        self.assertEqual(len(self.limits), 2)

    async def test_connection_test_does_not_accept_reasoning_as_reply(self):
        self.needs = 10**6
        self.assertEqual(await self.client.test_completion("m"), "")

    async def test_connection_test_passes_for_usable_reasoning_model(self):
        self.needs = 650
        self.assertEqual(await self.client.test_completion("m"), "OK")
        self.assertTrue(self.client.uses_reasoning("m"))


class LoraMatchCache(ProviderCase):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.service = LoraLlmMatchService(config=self.config, data_root=Path(root.name))

    async def match(self):
        return await self.service.match(prompt="蒂法在咖啡馆", candidates=CANDIDATES)

    async def test_failed_request_is_not_remembered_as_no_match(self):
        self.status = 429
        self.assertIsNone((await self.match())["matched"])
        self.status, self.answer = 200, MATCH
        self.assertEqual((await self.match())["matched"]["key"], "tifa")

    async def test_real_no_match_is_still_cached(self):
        self.answer = json.dumps({"key": "", "confidence": 0, "matched_text": "", "reason": ""})
        await self.match()
        self.assertTrue((await self.match())["used_cache"])
        self.assertEqual(len(self.limits), 1)

    async def test_request_stays_small_with_many_loras(self):
        candidates = [{
            "key": f"hero {index}", "character": f"Hero {index}", "name": f"hero_{index}",
            "lora_name": f"hero_{index}.safetensors", "aliases": [f"英雄{index}", f"Hero {index}"],
            "trigger_words": [f"hero {index}", "1girl", "blue hair"], "tags": ["character"] * 20,
        } for index in range(200)]
        sent = []
        client = SimpleNamespace(complete=None)

        async def complete(messages, **kwargs):
            sent.append(messages[1]["content"])
            return {"choices": [{"message": {"content": json.dumps({
                "key": "hero 199", "confidence": 0.99, "matched_text": "英雄199"})}}]}

        client.complete = complete
        self.service.llm_client_factory = lambda *args, **kwargs: client
        result = await self.service.match(prompt="英雄199在海边", candidates=candidates, limit=200)
        self.assertEqual(result["matched"]["lora_name"], "hero_199.safetensors")
        self.assertLess(len(sent[0]), 200 * 100)

    async def test_rate_limit_is_not_retried_immediately(self):
        self.status = 429
        await self.match()
        self.assertEqual(len(self.limits), 1)


class RateLimitMessage(ProviderCase):
    async def test_error_exposes_status(self):
        self.status = 429
        with self.assertRaises(AIProviderError) as caught:
            await self.client.complete([], model="m")
        self.assertEqual(caught.exception.status, 429)

    async def test_generation_warning_names_the_rate_limit(self):
        self.status = 429
        result = await DesktopEngine._prepare_prompt(
            SimpleNamespace(config=self.config), {"prompt": "海边灯塔"})
        self.assertEqual(result.source, "fallback")
        self.assertEqual(result.warnings, ["提示词 AI 请求太频繁，已使用原始提示词，请稍等一分钟再试"])
