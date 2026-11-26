"""Reproduce local LoRAs leaking into a remote inventory and hidden UNETs."""
from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from desktop_backend.errors import AppError
from desktop_backend.handlers import CTX_KEY, handle_lora_library_list
from desktop_runtime.comfyui_location import comfyui_location
from desktop_runtime.config_adapter import DesktopConfigAdapter
from desktop_runtime.engine import DesktopEngine
from winefox_core.comfyui_types import ModelInventory, ServerProbe
from winefox_core.secrets import MemorySecretBackend, SecretStore
from winefox_core.storage import Database


class RemoteInventoryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory(prefix="winefox_t7_")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.comfy = self.root / "ComfyUI"
        self.local_loras = self.comfy / "models" / "loras"
        self.local_loras.mkdir(parents=True)
        (self.local_loras / "local-hero.safetensors").write_bytes(b"fixture")
        db = Database(self.root / "test.sqlite3")
        db.initialize()
        self.addCleanup(db.close)
        self.config = DesktopConfigAdapter(self.root, SecretStore(backend=MemorySecretBackend()))
        await self.switch("http://127.0.0.1:8188")
        self.engine = DesktopEngine(
            database=db, config=self.config, uploads=None,
            workflow_dir=self.root / "workflows", output_dir=self.root / "output", data_root=self.root,
        )
        self.addAsyncCleanup(self.engine.stop)

    async def switch(self, address):
        await self.config.patch_settings({
            "comfyui": {"server_address": address}, "comfyui_root": str(self.comfy),
            "lora_download": {"local_dir": str(self.local_loras)},
        })

    async def library(self):
        request = SimpleNamespace(query={}, app={CTX_KEY: {"engine": self.engine}})
        result = await handle_lora_library_list(request)
        return json.loads(result.body)["data"]

    async def test_loopback_requires_an_existing_directory_and_supports_address_variants(self):
        for address in ("127.0.0.1:8188", "https://localhost:8188", "::1", "[::1]:8188", "http://[::1]:8188"):
            with self.subTest(address=address):
                settings = {"comfyui": {"server_address": address}, "comfyui_root": str(self.comfy)}
                self.assertEqual(comfyui_location(settings), {"kind": "local", "reason": "loopback_and_root"})
                settings["comfyui_root"] = str(self.root / "absent")
                self.assertEqual(comfyui_location(settings), {"kind": "remote", "reason": "missing_root"})
        for address in ("0.0.0.0:8188", "https://localhost.example.test", "http://192.0.2.10:8188"):
            with self.subTest(address=address):
                self.assertEqual(comfyui_location({
                    "comfyui": {"server_address": address}, "comfyui_root": str(self.comfy),
                }), {"kind": "remote", "reason": "non_loopback"})

    async def test_remote_empty_inventory_hides_registered_local_lora_then_restores_local_view(self):
        self.assertEqual((await self.engine.lora_library_scan_local())["added"], 1)
        self.assertEqual(len((await self.library())["items"]), 1)
        original = self.engine.lora_asset_store.list()
        await self.switch("https://comfy.example.test:8188")
        self.engine.probe_comfyui = AsyncMock(return_value={"online": True, "loras": []})
        remote = await self.library()
        self.assertEqual(remote["items"], [])
        self.assertEqual(remote["hidden_local_count"], 1)
        self.assertEqual(remote["hidden_local"][0]["filename"], "local-hero.safetensors")
        self.assertEqual(self.engine.lora_asset_store.list(), original)
        await self.switch("http://[::1]:8188")
        self.assertEqual(len((await self.library())["items"]), 1)
        self.assertEqual(self.engine.lora_asset_store.list(), original)
        self.assertTrue((self.local_loras / "local-hero.safetensors").is_file())

    async def test_remote_never_scans_local_seed_on_startup_or_manual_scan(self):
        await self.switch("https://comfy.example.test:8188")
        await self.engine._background_scan_local_loras()
        with self.assertRaises(AppError) as raised:
            await self.engine.lora_library_scan_local()
        self.assertEqual(raised.exception.code, "LORA_REMOTE_SCAN_DISABLED")
        self.assertEqual(self.engine.lora_asset_store.list(), [])

    async def test_settings_change_schedules_local_scan_only_for_local_comfyui(self):
        scan = AsyncMock(return_value={"added": 0})
        self.engine.lora_library.scan_local_dir = scan
        await self.switch("https://comfy.example.test:8188")
        self.engine.catalog_settings_changed(rescan=True)
        await asyncio.sleep(0)
        scan.assert_not_awaited()
        await self.switch("http://127.0.0.1:8188")
        self.engine.catalog_settings_changed(rescan=True)
        await self.engine._local_scan_task
        scan.assert_awaited_once_with()

    async def test_remote_new_inventory_entry_is_visible_without_persisting_local_assets(self):
        await self.switch("https://comfy.example.test:8188")
        self.engine.probe_comfyui = AsyncMock(return_value={"online": True, "loras": ["remote/character.safetensors"]})
        result = await self.library()
        self.assertEqual(result["remote_items"][0]["filename"], "remote/character.safetensors")
        self.assertEqual(self.engine.lora_asset_store.list(), [])

    async def test_unet_from_loader_is_listed_and_cannot_select_it_for_generation(self):
        await self.switch("https://comfy.example.test:8188")
        objects = {"UNETLoader": {"input": {"required": {"unet_name": [["qwen_image_2.1.safetensors"]]}}}}
        executor = SimpleNamespace(probe=AsyncMock(return_value=ServerProbe(
            reachable=True, object_info=objects, models=ModelInventory(),
        )))
        manager = AsyncMock()
        manager.__aenter__.return_value = executor
        with patch("desktop_runtime.engine.ComfyUIExecutor", return_value=manager):
            catalog = await self.engine.get_catalog()
        self.assertEqual(catalog["checkpoints"], [])
        item = catalog["diffusion_models"][0]
        self.assertEqual(item["name"], "qwen_image_2.1.safetensors")
        self.assertFalse(item["supported"])
        self.assertIn("暂不支持", item["warning"])
