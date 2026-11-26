"""Quick draw readiness uses persisted consent and current, observed resources."""
from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from aiohttp import web

from desktop_backend import handlers
from desktop_backend.errors import AppError
from desktop_runtime.config_adapter import DesktopConfigAdapter
from desktop_runtime.engine import DesktopEngine
from tests_desktop.test_lora_library_api import FakeRequest
from winefox_core.comfyui_types import ModelInventory, ServerProbe
from winefox_core.secrets import MemorySecretBackend, SecretStore
from winefox_core.storage import Database, HistoryStore
from winefox_core.workflow_service import WorkflowService


ROOT = Path(__file__).resolve().parents[1]


class T3ConsentAndAITests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="winefox_t3_config_")
        self.addCleanup(self.temp.cleanup)
        self.config_dir = Path(self.temp.name)
        self.secrets = SecretStore(backend=MemorySecretBackend())
        self.config = DesktopConfigAdapter(self.config_dir, self.secrets)
        await self.config.patch_settings({
            "ai_provider": {
                "enabled": True, "base_url": "https://example.invalid/v1", "model": "current",
            },
        })
        await self.config.put_secret("ai_api_key", "fixture-key")

    async def model_test(self, body=None):
        return await handlers.handle_ai_test_model(FakeRequest(
            {"config": self.config}, body=json.dumps(body or {}),
        ))

    async def test_consent_defaults_unaccepted_and_persists_exact_version(self):
        self.assertEqual(self.config.snapshot()["consents"]["adult_content"], "")
        response = await handlers.handle_patch_settings(FakeRequest(
            {"config": self.config}, body=json.dumps({
                "consents": {"adult_content": "adult-content-v1"},
            }),
        ))
        self.assertEqual(json.loads(response.body)["data"]["consents"]["adult_content"], "adult-content-v1")
        reloaded = DesktopConfigAdapter(self.config_dir, self.secrets)
        self.assertEqual(reloaded.snapshot()["consents"]["adult_content"], "adult-content-v1")

    async def test_invalid_consent_rejected_without_partial_settings_write(self):
        for value in (None, True, False, 1, [], {}, "", "adult-content-v2", " adult-content-v1 "):
            with self.subTest(value=value):
                with self.assertRaises(AppError) as error:
                    await self.config.patch_settings({
                        "consents": {"adult_content": value}, "defaults": {"width": 1024},
                    })
                self.assertEqual(error.exception.status, 422)
        for value in (None, [], True, "adult-content-v1"):
            with self.subTest(container=value), self.assertRaises(AppError):
                await self.config.patch_settings({"consents": value})
        self.assertEqual(self.config.snapshot()["defaults"]["width"], 832)

    async def test_success_marks_only_saved_model_and_survives_restart(self):
        with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.test_completion", new=AsyncMock(return_value="OK")):
            response = await self.model_test()
        self.assertTrue(json.loads(response.body)["data"]["tested"])
        self.assertTrue(self.config.snapshot()["ai_provider"]["tested"])
        reloaded = DesktopConfigAdapter(self.config_dir, self.secrets)
        self.assertTrue(reloaded.snapshot()["ai_provider"]["tested"])
        self.assertNotIn("fixture-key", (self.config_dir / "desktop.json").read_text(encoding="utf-8"))
        self.assertFalse(any(key.startswith("_") for key in reloaded.snapshot()))

    async def test_client_cannot_forge_tested_state(self):
        result = await self.config.patch_settings({"ai_provider": {"tested": True}})
        self.assertFalse(result["ai_provider"]["tested"])

    async def test_model_list_success_does_not_count_as_completion_test(self):
        with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.list_models", new=AsyncMock(return_value=["current"])):
            await handlers.handle_ai_list_models(FakeRequest({"config": self.config}, body="{}"))
        self.assertFalse(self.config.snapshot()["ai_provider"]["tested"])

    async def test_unsaved_test_model_endpoint_or_secret_cannot_mark_current_config(self):
        for body in (
            {"model": "different"},
            {"base_url": "https://another.invalid/v1"},
            {"api_key": "different-fixture-key"},
        ):
            with self.subTest(body_keys=list(body)):
                with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.test_completion", new=AsyncMock(return_value="OK")):
                    response = await self.model_test(body)
                self.assertFalse(json.loads(response.body)["data"]["tested"])
                self.assertFalse(self.config.snapshot()["ai_provider"]["tested"])

    async def test_provider_changes_and_secret_changes_invalidate_success(self):
        for provider_patch in (
            {"model": "another"}, {"base_url": "https://another.invalid/v1"},
            {"utility_model": "another-utility"}, {"timeout_seconds": 35}, {"enabled": False},
        ):
            with self.subTest(provider_patch=provider_patch):
                with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.test_completion", new=AsyncMock(return_value="OK")):
                    await self.model_test()
                self.assertTrue(self.config.snapshot()["ai_provider"]["tested"])
                await self.config.patch_settings({"ai_provider": provider_patch})
                self.assertFalse(self.config.snapshot()["ai_provider"]["tested"])
        with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.test_completion", new=AsyncMock(return_value="OK")):
            await self.model_test()
        await self.config.put_secret("ai_api_key", "replacement-fixture")
        self.assertFalse(self.config.snapshot()["ai_provider"]["tested"])
        with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.test_completion", new=AsyncMock(return_value="OK")):
            await self.model_test()
        await self.config.delete_secret("ai_api_key")
        self.assertFalse(self.config.snapshot()["ai_provider"]["tested"])

    async def test_unrelated_settings_do_not_invalidate_success(self):
        with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.test_completion", new=AsyncMock(return_value="OK")):
            await self.model_test()
        await self.config.patch_settings({"consents": {"adult_content": "adult-content-v1"}})
        self.assertTrue(self.config.snapshot()["ai_provider"]["tested"])

    async def test_failed_current_test_clears_prior_success(self):
        with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.test_completion", new=AsyncMock(return_value="OK")):
            await self.model_test()
        with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.test_completion", new=AsyncMock(side_effect=RuntimeError("fixture unavailable"))):
            with self.assertRaises(AppError):
                await self.model_test()
        self.assertFalse(self.config.snapshot()["ai_provider"]["tested"])

    async def test_empty_completion_is_not_a_successful_model_test(self):
        with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.test_completion", new=AsyncMock(return_value="")):
            with self.assertRaises(AppError) as error:
                await self.model_test()
        self.assertEqual(error.exception.status, 502)
        self.assertFalse(self.config.snapshot()["ai_provider"]["tested"])

    async def test_model_test_failure_does_not_echo_provider_exception(self):
        marker = "fixture-sensitive-value"
        with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.test_completion", new=AsyncMock(side_effect=RuntimeError(f"api_key={marker}"))):
            with self.assertRaises(AppError) as error:
                await self.model_test()
        self.assertNotIn(marker, str(error.exception))

    async def test_configuration_changed_during_test_cannot_be_marked_successful(self):
        entered, finish = asyncio.Event(), asyncio.Event()

        async def completion(*_args):
            entered.set()
            await finish.wait()
            return "OK"

        with patch("desktop_runtime.llm_client.OpenAICompatibleLLMClient.test_completion", new=completion):
            task = asyncio.create_task(self.model_test())
            try:
                await asyncio.wait_for(entered.wait(), 2)
                await self.config.patch_settings({"ai_provider": {"model": "changed-in-flight"}})
                finish.set()
                response = await task
            finally:
                finish.set()
                await asyncio.gather(task, return_exceptions=True)
        self.assertFalse(json.loads(response.body)["data"]["tested"])
        self.assertFalse(self.config.snapshot()["ai_provider"]["tested"])

    async def test_download_and_search_reuse_saved_consent_and_accept_legacy_boolean(self):
        engine = DesktopEngine.__new__(DesktopEngine)
        engine.config = self.config
        engine.lora_download = SimpleNamespace(search=AsyncMock(return_value={}), start_download=Mock(return_value={}))
        for saved, supplied, expected in (
            ("", False, False), ("", True, True), ("adult-content-v1", False, True),
        ):
            if saved:
                await self.config.patch_settings({"consents": {"adult_content": saved}})
            await engine.search_loras("fixture", adult_consent=supplied)
            await engine.start_lora_download("fixture", adult_consent=supplied)
            self.assertIs(engine.lora_download.search.call_args.kwargs["adult_consent"], expected)
            self.assertIs(engine.lora_download.start_download.call_args.kwargs["adult_consent"], expected)


class T3HistoryStatsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = Database(":memory:")
        self.db.initialize()
        self.addCleanup(self.db.close)
        self.engine = DesktopEngine.__new__(DesktopEngine)
        self.engine.db = self.db
        self.history = HistoryStore(self.db)

    def add_history(self, stamp, *, state="completed", deleted=False):
        cursor = self.db.connection.execute(
            "INSERT INTO jobs(client_request_id,mode,state,request_json,created_at,updated_at) "
            "VALUES (?, 'txt2img', ?, '{}', ?, ?)",
            (str(self.db.connection.total_changes), state, stamp, stamp),
        )
        record = self.history.add(cursor.lastrowid, "fixture.png")
        self.db.connection.execute(
            "UPDATE history SET created_at=?,deleted_at=? WHERE id=?",
            (stamp, stamp if deleted else None, record.id),
        )

    async def test_count_is_all_completed_outputs_in_24h_not_history_page_size(self):
        now = datetime.now(timezone.utc)
        recent = (now - timedelta(hours=1)).isoformat()
        for _ in range(510):
            self.add_history(recent)
        self.add_history(recent, deleted=True)
        self.add_history((now - timedelta(hours=25)).isoformat())
        self.add_history((now + timedelta(hours=1)).isoformat())
        self.add_history(recent, state="failed")
        self.add_history(recent, state="queued")
        self.assertEqual(await self.engine.history_stats(), {"generated_24h": 511})

    async def test_stats_api_returns_only_observed_count_and_registers_get(self):
        engine = SimpleNamespace(history_stats=AsyncMock(return_value={"generated_24h": 7}))
        response = await handlers.handle_history_stats(FakeRequest({"engine": engine}))
        self.assertEqual(json.loads(response.body)["data"], {"generated_24h": 7})
        engine.history_stats.assert_awaited_once_with()
        app = web.Application()
        handlers.register_routes(app)
        routes = {(route.method, route.resource.canonical) for route in app.router.routes()}
        self.assertIn(("GET", "/api/v1/history/stats"), routes)

    async def test_stats_missing_engine_is_service_unavailable(self):
        with self.assertRaises(AppError) as error:
            await handlers.handle_history_stats(FakeRequest({}))
        self.assertEqual(error.exception.status, 503)


class T3CatalogReadinessTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.engine = DesktopEngine.__new__(DesktopEngine)
        self.engine.workflows = WorkflowService(ROOT / "workflow")
        self.engine.workflows.scan()
        self.engine.loaded_lora_profiles = SimpleNamespace(count=1, sources=[])
        self.engine._lora_metadata_task = None
        self.engine._schedule_lora_metadata_refresh = Mock()
        self.engine._reconcile_lora_assets = Mock()
        self.engine.lora_download = SimpleNamespace(capabilities=lambda: {})
        self.engine.config = SimpleNamespace(snapshot=lambda: {}, get_secret=lambda _name: None)
        self.fast = self.engine.workflows.get(name="finish_illustrious_fast_api.json")
        self.anima = self.engine.workflows.get(name="finish_optimized_api.json")
        source = json.loads(Path(self.fast.path).read_text(encoding="utf-8"))
        self.checkpoint = next(node["inputs"]["ckpt_name"] for node in source.values() if "ckpt_name" in node.get("inputs", {}))
        self.anima_unet = "anima_baseV10.safetensors"

    def probe(self, **updates):
        value = {
            "online": True, "installed_nodes": list(self.fast.node_classes),
            "checkpoints": [self.checkpoint], "unet": [], "vae": [], "text_encoders": [],
            "loras": [], "missing_nodes": ["modelsamplingauraflow"],
        }
        value.update(updates)
        self.engine.probe_comfyui = AsyncMock(return_value=value)

    async def test_missing_anima_nodes_do_not_block_illustrious_workflow(self):
        self.probe()
        catalog = await self.engine.get_catalog()
        entries = {item["name"]: item for item in catalog["workflows"]}
        self.assertTrue(entries[self.fast.name]["compatible"])
        self.assertEqual(entries[self.fast.name]["missing_nodes"], [])
        self.assertFalse(entries[self.anima.name]["compatible"])
        self.assertIn("modelsamplingauraflow", entries[self.anima.name]["missing_nodes"])

    async def test_mixed_case_node_classes_match_server_inventory(self):
        source = json.loads(Path(self.fast.path).read_text(encoding="utf-8"))
        entry = replace(self.fast, node_classes={
            node["class_type"]: 1 for node in source.values() if "class_type" in node
        })
        self.engine.workflows = SimpleNamespace(all_entries=lambda: [entry])
        self.probe()
        workflow = (await self.engine.get_catalog())["workflows"][0]
        self.assertTrue(workflow["compatible"])
        self.assertEqual(workflow["missing_nodes"], [])

    async def test_offline_or_missing_node_inventory_never_claims_ready(self):
        for updates in ({"online": False}, {"installed_nodes": []}):
            with self.subTest(updates=updates):
                self.probe(**updates)
                catalog = await self.engine.get_catalog()
                self.assertFalse(any(item["compatible"] for item in catalog["workflows"]))

    async def test_only_observed_workflow_bound_unet_is_exposed_as_anima_model(self):
        self.probe(
            installed_nodes=list(set(self.fast.node_classes) | set(self.anima.node_classes)),
            unet=[self.anima_unet, "unrelated_diffusion.safetensors"],
            vae=["qwen_image_vae.safetensors"],
            text_encoders=["qwen_3_06b_base.safetensors"],
        )
        catalog = await self.engine.get_catalog()
        models = {item["name"]: item for item in catalog["checkpoints"]}
        self.assertEqual(models[self.anima_unet]["family"], "anima")
        self.assertEqual(models[self.anima_unet]["kind"], "unet")
        self.assertEqual(models[self.anima_unet]["compat"], "ready")
        self.assertIn(self.anima.workflow_id, models[self.anima_unet]["workflow_ids"])
        self.assertNotIn("unrelated_diffusion.safetensors", models)
        workflow = next(item for item in catalog["workflows"] if item["id"] == self.anima.workflow_id)
        self.assertEqual(workflow["missing_models"], [])

    async def test_absent_anima_unet_is_not_fabricated_and_missing_aux_models_are_reported(self):
        self.probe(installed_nodes=list(self.anima.node_classes))
        catalog = await self.engine.get_catalog()
        self.assertFalse(any(item["family"] == "anima" for item in catalog["checkpoints"]))
        workflow = next(item for item in catalog["workflows"] if item["id"] == self.anima.workflow_id)
        self.assertIn(self.anima_unet, workflow["missing_models"])
        self.assertIn("qwen_image_vae.safetensors", workflow["missing_models"])
        self.assertIn("qwen_3_06b_base.safetensors", workflow["missing_models"])

    async def test_unrecognized_checkpoint_is_not_assigned_a_family(self):
        self.probe(checkpoints=[self.checkpoint, "unclassified.safetensors"])
        catalog = await self.engine.get_catalog()
        models = {item["name"]: item for item in catalog["checkpoints"]}
        self.assertEqual(models[self.checkpoint]["family"], "illustrious")
        self.assertEqual(models["unclassified.safetensors"]["family"], "unknown")

    async def test_probe_retains_real_inventory_and_loader_combos_for_legacy_servers(self):
        objects = {
            "CheckpointLoaderSimple": {"input": {"required": {"ckpt_name": [[self.checkpoint]]}}},
            "UNETLoader": {"input": {"required": {"unet_name": [[self.anima_unet]]}}},
            "CLIPLoader": {"input": {"required": {"clip_name": [["qwen_3_06b_base.safetensors"]]}}},
            "VAELoader": {"input": {"required": {"vae_name": [["qwen_image_vae.safetensors"]]}}},
        }
        for inventory in (
            ModelInventory(),
            ModelInventory(unet=(self.anima_unet,), text_encoders=("qwen_3_06b_base.safetensors",), vae=("qwen_image_vae.safetensors",)),
        ):
            with self.subTest(inventory=inventory):
                executor = SimpleNamespace(probe=AsyncMock(return_value=ServerProbe(
                    reachable=True, object_info=objects, models=inventory,
                )))
                manager = AsyncMock()
                manager.__aenter__.return_value = executor
                with patch("desktop_runtime.engine.ComfyUIExecutor", return_value=manager):
                    result = await self.engine._probe_comfyui_once()
                self.assertIn("checkpointloadersimple", result["installed_nodes"])
                self.assertIn(self.checkpoint, result["checkpoints"])
                self.assertEqual(result["unet"], [self.anima_unet])
                self.assertEqual(result["vae"], ["qwen_image_vae.safetensors"])
                self.assertEqual(result["text_encoders"], ["qwen_3_06b_base.safetensors"])


if __name__ == "__main__":
    unittest.main()
