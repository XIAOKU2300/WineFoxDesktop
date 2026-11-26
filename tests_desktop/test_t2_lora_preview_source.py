"""The bounded preview text must remain tied to its full translation source."""
from __future__ import annotations

import json
import re
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from desktop_backend import handlers
from desktop_backend.errors import AppError
from tests_desktop.test_lora_library_api import FakeRequest


class T2PreviewSourceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.engine = SimpleNamespace(lora_library_match_preview=AsyncMock(return_value={"matches": []}))

    async def preview(self, body):
        return await handlers.handle_lora_library_match_preview(FakeRequest(
            {"engine": self.engine}, body=json.dumps(body),
        ))

    async def test_legacy_request_retains_old_engine_call(self):
        response = await self.preview({"prompt": "Alpha", "family": "illustrious"})
        self.assertEqual(response.status, 200)
        self.engine.lora_library_match_preview.assert_awaited_once_with(
            "Alpha", family="illustrious", limit=8,
        )

    async def test_full_source_is_forwarded_without_changing_whitespace(self):
        source = "Alpha\n at   the beach"
        await self.preview({
            "prompt": "Alpha at the beach", "source_prompt": source, "family": "anima",
        })
        self.engine.lora_library_match_preview.assert_awaited_once_with(
            "Alpha at the beach", family="anima", limit=8, source_prompt=source,
        )

    async def test_long_source_must_match_the_bounded_prefix(self):
        source = "Alpha  \n" + "seaside " * 300
        prefix = re.sub(r"\s+", " ", source.strip())[:2000].strip()
        await self.preview({"prompt": prefix, "source_prompt": source})
        self.assertEqual(
            self.engine.lora_library_match_preview.call_args.kwargs["source_prompt"], source,
        )

    async def test_prefix_ending_in_space_is_accepted_after_normalization(self):
        source = "a" * 1999 + " tail"
        await self.preview({"prompt": "a" * 1999, "source_prompt": source})
        self.assertEqual(
            self.engine.lora_library_match_preview.call_args.kwargs["source_prompt"], source,
        )

    async def test_invalid_or_conflicting_sources_are_rejected_before_engine(self):
        for source in (None, True, 123, [], {}, "", " \n ", "x" * 4001, "Beta"):
            with self.subTest(source_type=type(source).__name__, length=len(source) if isinstance(source, str) else None):
                with self.assertRaises(AppError) as caught:
                    await self.preview({"prompt": "Alpha", "source_prompt": source})
                self.assertEqual(caught.exception.status, 422)
        self.engine.lora_library_match_preview.assert_not_awaited()

    async def test_source_cannot_hide_a_different_suffix_inside_match_prefix(self):
        with self.assertRaises(AppError):
            await self.preview({"prompt": "Alpha", "source_prompt": "Alpha Beta"})
        self.engine.lora_library_match_preview.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
