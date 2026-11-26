"""Independent regressions for ambiguity and request lifecycle boundaries."""
from __future__ import annotations

import asyncio
import json
import unittest
from urllib.parse import urlparse
from unittest.mock import AsyncMock

from desktop_runtime.character_catalog import CharacterHTTPResponse
from tests_desktop import test_t4_character_generation as generation


class T4CharacterReviewTests(unittest.IsolatedAsyncioTestCase):
    setUp = generation.T4CharacterGenerationTests.setUp
    cache_character = generation.T4CharacterGenerationTests.cache_character

    async def test_a_limited_search_does_not_turn_a_known_ambiguous_name_into_an_auto_match(self):
        rows = {
            "alice_(first_work)": {"name": "alice_(first_work)", "category": 4, "post_count": 200},
            "alice_(second_work)": {"name": "alice_(second_work)", "category": 4, "post_count": 100},
        }
        pages = [{"title": tag, "other_names": ["爱丽丝"]} for tag in rows]

        async def requester(url, *, params, **kwargs):
            if urlparse(url).path == "/wiki_pages.json":
                data = pages if params.get("search[other_names_match]") else [
                    page for page in pages if page["title"] == params.get("search[title]")
                ]
            elif urlparse(url).path == "/tags.json":
                item = rows.get(params.get("search[name_or_alias_matches]"))
                data = [item] if item else []
            else:
                data = []
            return CharacterHTTPResponse(200, {"Content-Type": "application/json"}, json.dumps(data).encode())

        self.catalog._requester = requester
        page = await self.catalog.search("爱丽丝", limit=1)
        self.assertEqual(len(page["items"]), 1)
        result = await self.catalog.recognize("爱丽丝 在海边")
        self.assertEqual(result["matches"], [], "A display limit must not erase ambiguity evidence")
        self.assertEqual({item["tag"] for item in result["candidates"]}, set(rows))

    async def test_a_complete_chinese_identity_does_not_match_another_characters_short_prefix(self):
        self.cache_character("miyuki_(example)", names=["星野美月"])
        self.cache_character("hoshino_(other)", names=["星野"])
        result = await self.catalog.recognize("星野美月 在海边", offline=True)
        self.assertEqual([item["tag"] for item in result["matches"]], ["miyuki_(example)"])

    async def test_cache_invalidation_does_not_cancel_the_generation_waiter(self):
        entered = asyncio.Event()
        release = asyncio.Event()

        async def requester(*args, **kwargs):
            entered.set()
            await release.wait()
            return CharacterHTTPResponse(200, {"Content-Type": "application/json"}, b"[]")

        self.catalog._requester = requester
        pending = asyncio.create_task(self.engine._recognize_characters({"prompt": "陌生角色 在海边"}))
        try:
            await asyncio.wait_for(entered.wait(), 1)
            self.catalog.clear_cache()
            result = await asyncio.wait_for(pending, 1)
            self.assertEqual(result["matches"], [])
            self.assertTrue(result["degraded"])
            self.assertTrue(result["reason"])
        finally:
            release.set()
            await self.catalog.stop()
            if not pending.done():
                pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)

    async def test_cancelling_a_preview_does_not_cancel_another_waiter_or_leave_shutdown_tasks(self):
        entered = asyncio.Event()
        release = asyncio.Event()

        async def requester(*args, **kwargs):
            entered.set()
            await release.wait()
            return CharacterHTTPResponse(200, {"Content-Type": "application/json"}, b"[]")

        self.catalog._requester = AsyncMock(side_effect=requester)
        preview = asyncio.create_task(self.catalog.recognize("陌生角色"))
        submit = asyncio.create_task(self.catalog.recognize("陌生角色"))
        try:
            await asyncio.wait_for(entered.wait(), 1)
            preview.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await preview
            self.assertFalse(submit.done())
            release.set()
            result = await asyncio.wait_for(submit, 1)
            self.assertEqual(result["matches"], [])
        finally:
            release.set()
            await self.catalog.stop()
            await asyncio.gather(preview, submit, return_exceptions=True)
        self.assertEqual(self.catalog._inflight, {})
        self.assertEqual(self.catalog._refreshes, {})
