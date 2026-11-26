"""T1 refinement API validation and the actual library selection contract."""
import asyncio
import json
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from desktop_backend import handlers
from desktop_backend.errors import AppError
from desktop_runtime.engine import DesktopEngine
from desktop_runtime.lora_library import LoraLibraryService
from desktop_runtime.lora_profile_refine import LoraProfileRefineService
from tests_desktop.test_lora_library_api import FakeRequest
from tests_desktop.test_t1_lora_refine import Client, Config
from winefox_core.storage import Database, LoraAssetStore, LoraProfileStore


class RefineApiTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.engine = Mock()
        self.engine.lora_library_refine.return_value = {"id": "abc", "status": "queued"}
        self.engine.lora_library_refine_job.return_value = {"id": "abc", "status": "running"}
        self.engine.lora_library_refine_cancel.return_value = {"id": "abc", "status": "cancelled"}

    def request(self, body=None, job_id="abc"):
        return FakeRequest({"engine": self.engine}, body=json.dumps(body), match={"job_id": job_id})

    async def test_start_delegates_validated_asset_ids(self):
        response = await handlers.handle_lora_library_refine(self.request({
            "asset_ids": [3, 7], "family": "anima", "missing_only": True,
        }))
        self.assertEqual(response.status, 202)
        self.engine.lora_library_refine.assert_called_once_with(
            asset_ids=[3, 7], family="anima", missing_only=True,
        )

    async def test_invalid_payloads_do_not_reach_engine(self):
        for value in ([], None, {"asset_ids": "1"}, {"asset_ids": [True]},
                      {"asset_ids": [0]}, {"asset_ids": [1.5]}, {"asset_ids": [1] * 2001},
                      {"family": "unknown"}, {"family": []}, {"family": {}},
                      {"missing_only": "false"}):
            with self.subTest(value=value):
                with self.assertRaises(AppError):
                    await handlers.handle_lora_library_refine(self.request(value))
        self.engine.lora_library_refine.assert_not_called()

    async def test_poll_and_cancel_are_separate_commands(self):
        response = await handlers.handle_lora_library_refine_job(self.request())
        self.assertEqual(json.loads(response.body)["data"]["status"], "running")
        response = await handlers.handle_lora_library_refine_cancel(self.request())
        self.assertEqual(json.loads(response.body)["data"]["status"], "cancelled")
        self.engine.lora_library_refine_job.assert_called_once_with("abc")
        self.engine.lora_library_refine_cancel.assert_called_once_with("abc")

    async def test_missing_service_returns_friendly_error(self):
        with self.assertRaises(AppError) as error:
            await handlers.handle_lora_library_refine(FakeRequest({}, body="{}"))
        self.assertEqual(error.exception.status, 503)


class RefineWiringTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="t1-refine-wiring-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = Database(self.root / "test.db")
        self.db.initialize()
        self.addCleanup(self.db.close)
        self.profiles = LoraProfileStore(self.db)
        self.assets = LoraAssetStore(self.db)

    def library(self, refiner):
        return LoraLibraryService(
            db=self.db, data_root=self.root, profile_store=self.profiles,
            asset_store=self.assets, profile_refiner=refiner,
        )

    def asset(self, filename, *, family="illustrious", character="", aliases=None, info=None):
        asset = self.assets.register(family, filename, comfy_key=filename, info=info)
        if character or aliases:
            self.profiles.save(family, filename, {
                "lora": filename, "character": character,
                "aliases": aliases or [], "trigger_words": [],
            })
        return asset

    async def test_batch_only_selects_eligible_missing_chinese_names(self):
        ready = self.asset("a.safetensors", character="English Character")
        self.asset("b.safetensors", character="中文角色")
        self.asset("c.safetensors", character="English", aliases=["中文别名"])
        disabled = self.asset("d.safetensors", character="Disabled Character")
        self.assets.set_disabled(disabled.id)
        quarantined = self.asset("e.safetensors", character="Quarantined Character")
        self.assets.quarantine(quarantined.id, "quarantine/e.safetensors")
        self.asset("f.safetensors", family="anima", character="Other Family")
        self.asset("g.safetensors", character="Missing Character", info={"file_missing": True})
        refiner = Mock()
        refiner.enqueue.return_value = {"id": "batch", "status": "queued"}
        self.library(refiner).refine_profiles(family="illustrious", missing_only=True)
        refiner.enqueue.assert_called_once_with(
            [("illustrious", ready.filename)], manual=True,
        )

    async def test_single_selection_creates_minimal_profile_and_deduplicates(self):
        asset = self.asset("nested/char.safetensors")
        refiner = Mock()
        refiner.enqueue.return_value = {"id": "single", "status": "queued"}
        result = self.library(refiner).refine_profiles(asset_ids=[asset.id, asset.id])
        record = self.profiles.get("illustrious", asset.filename)
        self.assertEqual(record.profile["lora"], "nested/char.safetensors")
        self.assertEqual(record.profile["trigger_words"], [])
        refiner.enqueue.assert_called_once_with(
            [("illustrious", asset.filename)], manual=True,
        )
        self.assertEqual(result["id"], "single")

    async def test_scan_registers_then_queues_once_and_refreshes_matching(self):
        directory = self.root / "models" / "loras"
        directory.mkdir(parents=True)
        filename = "Test_Character.safetensors"
        header = json.dumps({"__metadata__": {"modelspec.title": "Test Character"}}).encode()
        (directory / filename).write_bytes(struct.pack("<Q", len(header)) + header)
        changed = Mock()
        client = Client()
        refiner = LoraProfileRefineService(
            db=self.db, config=Config(True), data_root=self.root,
            on_profiles_changed=changed, llm_client_factory=lambda *a, **k: client,
        )
        self.addAsyncCleanup(refiner.stop)
        library = self.library(refiner)
        result = await library.scan_local_dir()
        self.assertEqual(result["added"], 1)
        self.assertEqual(result["imported_profiles"], 1)
        job_id = result["refinement"]["id"]

        async def wait_completed():
            while refiner.get_job(job_id)["status"] != "completed":
                await asyncio.sleep(0.001)
        await asyncio.wait_for(wait_completed(), 2)
        self.assertEqual(refiner.get_job(job_id)["updated"], 1)
        changed.assert_called_once()
        preview = await library.match_preview("测试角色 在海边", family="illustrious")
        self.assertEqual(preview["matches"][0]["filename"], filename)
        again = await library.scan_local_dir()
        self.assertEqual(again["added"], 0)
        self.assertEqual(again["imported_profiles"], 0)
        self.assertIsNone(again["refinement"])
        self.assertEqual(len(client.calls), 1)

    async def test_engine_shares_one_refiner_for_download_and_scan(self):
        with patch("desktop_runtime.engine.import_lora_profiles_into_db"):
            engine = DesktopEngine(
                database=self.db, config=Config(), uploads=Mock(),
                workflow_dir=self.root / "workflows", output_dir=self.root / "output",
                data_root=self.root,
            )
        self.addAsyncCleanup(engine.stop)
        self.assertIs(engine.lora_library.profile_refiner, engine.lora_profile_refiner)
        self.assertIs(engine.lora_download._profile_refiner, engine.lora_profile_refiner)

    async def test_engine_stop_cancels_startup_scan_before_refiner(self):
        engine = DesktopEngine.__new__(DesktopEngine)
        engine._accepting = True
        engine.lora_download = Mock(stop=AsyncMock())
        engine.lora_profile_refiner = Mock(stop=AsyncMock())
        engine.character_catalog = Mock(stop=AsyncMock())
        engine._lora_metadata_task = None
        engine._worker = None
        engine._current_job_id = None
        release = asyncio.Event()
        scan = asyncio.create_task(release.wait())
        engine._bg_tasks = {scan}
        await asyncio.sleep(0)
        try:
            await engine.stop()
            self.assertTrue(scan.cancelled())
            engine.lora_profile_refiner.stop.assert_awaited_once()
            engine.character_catalog.stop.assert_awaited_once()
        finally:
            scan.cancel()
            await asyncio.gather(scan, return_exceptions=True)

    async def test_engine_reports_unknown_refinement_job_as_404(self):
        engine = DesktopEngine.__new__(DesktopEngine)
        engine.lora_profile_refiner = Mock()
        engine.lora_profile_refiner.get_job.side_effect = KeyError("unknown")
        for method in (engine.lora_library_refine_job, engine.lora_library_refine_cancel):
            with self.assertRaises(AppError) as error:
                method("unknown")
            self.assertEqual(error.exception.status, 404)
        engine.lora_profile_refiner.cancel.assert_not_called()
