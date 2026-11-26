"""Prompt translation remains optional, bounded and consistent with preview."""
from __future__ import annotations

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from desktop_runtime.engine import DesktopEngine


class T2PromptPreparationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.settings = {
            "ai_provider": {
                "enabled": True, "base_url": "http://localhost:43210/v1",
                "model": "fixture",
            },
        }
        self.engine = object.__new__(DesktopEngine)
        self.engine.config = SimpleNamespace(
            snapshot=lambda: self.settings, get_secret=lambda name: "",
        )
        self.client = SimpleNamespace(complete=AsyncMock(return_value={
            "choices": [{"message": {"content": "hatsune miku, outdoors"}}],
        }))
        self.factory = patch(
            "desktop_runtime.engine.OpenAICompatibleLLMClient", return_value=self.client,
        )
        self.factory.start()
        self.addCleanup(self.factory.stop)

    async def test_preview_and_submit_reuse_translation_without_sharing_mutable_result(self):
        payload = {"prompt": "初音未来在室外", "family": "illustrious"}
        first = await self.engine._prepare_prompt(payload)
        first.final_prompt = "modified by injection"
        first.warnings.append("request-local warning")
        first.meta["auto_lora"] = {"source": "manual"}
        second = await self.engine._prepare_prompt(payload)
        self.assertEqual(self.client.complete.await_count, 1)
        self.assertEqual(second.final_prompt, "hatsune miku, outdoors")
        self.assertNotIn("request-local warning", second.warnings)
        self.assertNotIn("auto_lora", second.meta)

    async def test_concurrent_preview_and_submit_share_pending_translation(self):
        async def translate(*args, **kwargs):
            await asyncio.sleep(.02)
            return {"choices": [{"message": {"content": "hatsune miku, outdoors"}}]}
        self.client.complete.side_effect = translate
        results = await asyncio.gather(*[
            self.engine._prepare_prompt({"prompt": "初音未来"}) for _ in range(2)
        ])
        self.assertEqual(self.client.complete.await_count, 1)
        self.assertEqual(results[0].final_prompt, results[1].final_prompt)

    async def test_preview_preserves_full_source_for_submit_translation_cache(self):
        source = "初音未来\n  在海边 " + "长描述" * 700
        prompt = " ".join(source.split())[:2000]
        self.engine.lora_library = SimpleNamespace(
            resolve_for_prompts=AsyncMock(return_value={"matches": []}),
        )
        await self.engine.lora_library_match_preview(
            prompt, family="illustrious", source_prompt=source,
        )
        result = await self.engine._prepare_prompt({"prompt": source, "family": "illustrious"})
        self.assertEqual(self.client.complete.await_count, 1)
        self.assertEqual(result.raw_prompt, source)
        self.assertEqual(self.engine.lora_library.resolve_for_prompts.await_args.args[0], prompt)

    async def test_provider_and_family_changes_do_not_reuse_old_translation(self):
        await self.engine._prepare_prompt({"prompt": "初音未来"})
        self.settings["ai_provider"]["model"] = "another-fixture"
        await self.engine._prepare_prompt({"prompt": "初音未来"})
        await self.engine._prepare_prompt({"prompt": "初音未来", "family": "anima"})
        self.assertEqual(self.client.complete.await_count, 3)

    async def test_failure_is_cached_briefly_and_keeps_diagnostics_private(self):
        self.client.complete.side_effect = RuntimeError("api_key=fixture-secret-not-for-output")
        first = await self.engine._prepare_prompt({"prompt": "初音未来"})
        second = await self.engine._prepare_prompt({"prompt": "初音未来"})
        self.assertEqual(self.client.complete.await_count, 1)
        self.assertEqual(first.source, "fallback")
        self.assertEqual(second.final_prompt, "初音未来")
        self.assertTrue(any("提示词 AI" in warning for warning in second.warnings))
        self.assertNotIn("fixture-secret-not-for-output", str(second.to_dict()))

    async def test_outer_timeout_falls_back_even_if_client_does_not_enforce_timeout(self):
        async def stalled(*args, **kwargs):
            await asyncio.sleep(60)
        self.client.complete.side_effect = stalled
        with patch("desktop_runtime.engine.PROMPT_AI_TIMEOUT_SECONDS", .01, create=True):
            result = await asyncio.wait_for(
                self.engine._prepare_prompt({"prompt": "初音未来"}), timeout=.5,
            )
        self.assertEqual(result.source, "fallback")
        self.assertTrue(any("超时" in warning for warning in result.warnings))

    async def test_cancelling_preview_does_not_cancel_translation_used_by_submit(self):
        entered, release = asyncio.Event(), asyncio.Event()
        async def translate(*args, **kwargs):
            entered.set()
            await release.wait()
            return {"choices": [{"message": {"content": "hatsune miku"}}]}
        self.client.complete.side_effect = translate
        preview = asyncio.create_task(self.engine._prepare_prompt({"prompt": "初音未来"}))
        await entered.wait()
        preview.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await preview
        release.set()
        result = await self.engine._prepare_prompt({"prompt": "初音未来"})
        self.assertEqual(result.source, "llm")
        self.assertEqual(self.client.complete.await_count, 1)
