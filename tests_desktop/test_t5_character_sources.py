"""Regression coverage for the ordered official character sources."""
from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from urllib.parse import urlparse

from desktop_runtime.character_catalog import CharacterCatalogService
from tests_desktop.test_character_catalog import Source, response
from winefox_core.storage import Database


PRIMARY = "https://danbooru.donmai.us"
BACKUP = "https://safebooru.donmai.us"


class CharacterSourceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory(prefix="winefox_t5_")
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        db = Database(root / "characters.sqlite3")
        db.initialize()
        self.addCleanup(db.close)
        self.settings = {"character_recognition": {}}
        self.source = Source()
        self.replies = {}
        self.calls = []
        self.service = CharacterCatalogService(
            database=db, data_root=root, settings_provider=lambda: self.settings, requester=self.request,
        )
        self.addAsyncCleanup(self.service.stop)

    async def request(self, url, **kwargs):
        origin = "https://" + urlparse(url).hostname
        self.calls.append((origin, urlparse(url).path, kwargs.get("params")))
        result = self.replies.get(origin, 200)
        if isinstance(result, Exception):
            raise result
        if result != 200:
            return response([], status=result)
        return await self.source(url, **kwargs)

    async def query(self, path="/tags.json"):
        return await self.service._json(path, {"limit": 1}, self.service._context())

    async def test_403_retries_same_request_and_next_request_starts_at_success(self):
        self.replies[PRIMARY] = 403
        result = await self.service.search("初音未来")
        self.assertEqual([item["tag"] for item in result["items"]], ["hatsune_miku"])
        self.assertFalse(result["degraded"])
        self.assertEqual(self.calls[0][0], PRIMARY)
        self.assertIn((BACKUP, *self.calls[0][1:]), self.calls)
        self.assertEqual(self.service.source_status()["active_source"], BACKUP)
        self.calls.clear()
        await self.query()
        self.assertEqual([origin for origin, *_ in self.calls], [BACKUP])

    async def test_primary_is_retried_after_24_hours_even_when_backup_works(self):
        self.replies[PRIMARY] = 403
        await self.query()
        self.replies[PRIMARY] = 200
        self.service._last_primary_probe -= 24 * 60 * 60 + 1
        self.calls.clear()
        self.assertIsNotNone(await self.query())
        self.assertEqual([origin for origin, *_ in self.calls], [PRIMARY])
        self.assertEqual(self.service.source_status()["active_source"], PRIMARY)

    async def test_all_network_failures_give_proxy_hint_and_local_names_still_match(self):
        self.assertTrue((await self.service.search("初音未来"))["items"])
        self.replies.update({PRIMARY: OSError(), BACKUP: asyncio.TimeoutError()})
        result = await self.service.recognize("初音未来, 雷电将军")
        self.assertEqual([item["tag"] for item in result["matches"]], ["hatsune_miku"])
        self.assertTrue(result["degraded"])
        self.assertEqual(result["reason"], "proxy_required")
        status = self.service.source_status()
        self.assertEqual(status["reason"], "proxy_required")
        self.assertEqual([item["reason"] for item in status["sources"]], ["connection_failed", "timeout"])

    async def test_all_forbidden_reports_rejections_and_sanitized_source_status(self):
        self.replies.update({PRIMARY: 403, BACKUP: 403})
        result = await self.service.search("初音未来")
        self.assertTrue(result["degraded"])
        self.assertEqual(result["reason"], "forbidden")
        status = self.service.source_status()
        self.assertEqual(status["reason"], "forbidden")
        self.assertEqual([item["status_code"] for item in status["sources"]], [403, 403])
        self.assertTrue(all(item["checked_at"] for item in status["sources"]))
        self.assertNotIn("/tags.json", json.dumps(status))
        self.assertNotIn("search[", json.dumps(status))

    async def test_429_retries_with_backoff_without_switching_sources(self):
        self.replies[PRIMARY] = 429
        sleeps = []

        async def sleep(delay):
            sleeps.append(delay)

        self.service._sleep = sleep
        self.assertIsNone(await self.query())
        self.assertEqual([origin for origin, *_ in self.calls], [PRIMARY] * 3)
        self.assertEqual(sleeps, [0.5, 1])

    async def test_legacy_url_stays_first_and_uses_automatic_backup(self):
        self.settings["character_recognition"] = {"base_url": BACKUP + "/"}
        self.replies[BACKUP] = 503
        self.assertIsNotNone(await self.query())
        self.assertEqual([origin for origin, *_ in self.calls], [BACKUP, PRIMARY])
        self.assertEqual(self.service.source_status()["active_source"], PRIMARY)

    async def test_connection_test_reports_every_source_without_switching_a_probe(self):
        self.replies[PRIMARY] = 403
        self.replies[BACKUP] = asyncio.TimeoutError()
        result = await self.service.test_connection()
        self.assertFalse(result["ok"])
        self.assertEqual(
            [(row["base_url"], row["reason"], row["status_code"]) for row in result["sources"]],
            [(PRIMARY, "forbidden", 403), (BACKUP, "timeout", None)],
        )
        self.assertCountEqual([origin for origin, *_ in self.calls], [PRIMARY, BACKUP])
