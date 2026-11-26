"""T1 regressions for local metadata refinement, preservation, and bounded work."""
from __future__ import annotations

import asyncio
import json
import struct
import tempfile
import unittest
from pathlib import Path

from desktop_runtime.lora_import import local_lora_profile
from desktop_runtime.lora_download import LoraDownloadService
from winefox_core.lora_service import LoraService
from winefox_core.storage import Database, LoraProfileStore


class Config:
    def __init__(self, enabled=False):
        self.enabled = enabled

    def snapshot(self):
        return {"ai_provider": {
            "enabled": self.enabled, "base_url": "http://localhost:1234/v1",
            "model": "test-model", "timeout_seconds": 60,
        }}

    def get_secret(self, name):
        return "test-secret" if self.enabled else ""


class Client:
    def __init__(self, content=None, *, block=None, error=None):
        self.content = content or {
            "character": "测试角色", "aliases": ["测试角色", "Test Character"],
            "activation_tags": ["test_character"], "identity_appearance": ["blue eyes"],
            "default_outfit": ["white dress"],
        }
        self.block = block
        self.error = error
        self.calls = []
        self.active = 0
        self.peak = 0

    async def complete(self, messages, **kwargs):
        self.calls.append(messages)
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            if self.block is not None:
                await self.block.wait()
            if self.error is not None:
                raise self.error
            content = self.content if isinstance(self.content, str) else json.dumps(self.content)
            return {"choices": [{"message": {"content": content}}]}
        finally:
            self.active -= 1


class RefineTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="t1-refine-")
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.db = Database(self.root / "test.db")
        self.db.initialize()
        self.addCleanup(self.db.close)
        self.store = LoraProfileStore(self.db)
        self.changed = 0

    def _changed(self):
        self.changed += 1

    def service(self, client=None, enabled=True, **kwargs):
        from desktop_runtime.lora_profile_refine import LoraProfileRefineService
        service = LoraProfileRefineService(
            db=self.db, config=Config(enabled), data_root=self.root,
            llm_client_factory=lambda *a, **k: client or Client(),
            on_profiles_changed=self._changed, **kwargs,
        )
        self.addAsyncCleanup(service.stop)
        return service

    def profile(self, key="Test Character", **extra):
        return {
            "character": key, "lora": f"{key}.safetensors", "aliases": [],
            "trigger_words": [], "source": "local_metadata", **extra,
        }

    def weight(self, name, metadata):
        path = self.root / name
        header = json.dumps({"__metadata__": metadata}).encode("utf-8")
        path.write_bytes(struct.pack("<Q", len(header)) + header)
        return path

    async def finished(self, service, job_id):
        async def poll():
            while service.get_job(job_id)["status"] not in {"completed", "cancelled", "failed"}:
                await asyncio.sleep(0.001)
            return service.get_job(job_id)
        return await asyncio.wait_for(poll(), 2)

    def test_local_english_metadata_has_offline_chinese_alias(self):
        path = self.weight("Hatsune_Miku.safetensors", {
            "modelspec.title": "Hatsune Miku", "ss_base_model_version": "sdxl",
        })
        family, profile = local_lora_profile(path, path.name, "illustrious")
        self.assertIn("初音未来", profile["aliases"])
        service = LoraService({family: {"miku": profile}})
        self.assertTrue(service.match("初音未来 在海边", family=family))

    def test_local_refine_input_includes_bounded_description_and_frequencies(self):
        path = self.weight("character.safetensors", {
            "modelspec.title": "Test Character", "ss_base_model_version": "sdxl",
            "ss_tag_frequency": json.dumps({"train": {"test_character": 50, "blue eyes": 20}}),
        })
        path.with_suffix(".civitai.info").write_text(json.dumps({
            "name": "Test Character", "description": "character biography " * 300,
            "trainedWords": ["test_character"],
        }), encoding="utf-8")
        _, profile = local_lora_profile(path, path.name, "illustrious")
        evidence = profile["refine_input"]
        self.assertLessEqual(len(evidence["description"]), 2500)
        self.assertIn("test_character", str(evidence["training_tags"]))
        self.assertEqual(evidence["trigger_words"], ["test_character"])

    async def test_mock_refinement_makes_chinese_name_match(self):
        path = self.weight("Test_Character.safetensors", {
            "modelspec.title": "Test Character", "ss_base_model_version": "sdxl",
        })
        family, profile = local_lora_profile(path, path.name, "illustrious")
        self.store.save(family, "test", profile)
        result = await self.service().refine(family, "test")
        self.assertTrue(result["updated"])
        saved = self.store.get(family, "test").profile
        self.assertEqual(saved["character"], "测试角色")
        self.assertIn("Test Character", saved["aliases"])
        self.assertTrue(LoraService({family: {"test": saved}}).match("测试角色", family=family))
        self.assertEqual(self.changed, 1)

    async def test_unconfigured_llm_has_offline_fallback(self):
        result = await self.service(enabled=False).refine_profile(self.profile("Hatsune Miku"))
        self.assertIn("初音未来", result["aliases"])
        self.assertIn("Hatsune Miku", result["aliases"])

    async def test_franchise_is_never_a_character_alias(self):
        result = await self.service(enabled=False).refine_profile(self.profile(
            "Unknown Person | Genshin Impact", source_title="Unknown Person | Genshin Impact",
        ))
        for alias in result["aliases"]:
            self.assertNotIn(alias, {"原神", "Genshin Impact", "genshin impact"})

    async def test_automatic_refinement_preserves_authoritative_profile(self):
        client = Client()
        profile = self.profile(
            aliases=["用户别名"], aliases_authoritative=True,
            trigger_words=["user_trigger"], trigger_source="user",
        )
        self.store.save("illustrious", "test", profile)
        result = await self.service(client).refine("illustrious", "test")
        self.assertFalse(result["updated"])
        self.assertEqual(self.store.get("illustrious", "test").profile, profile)
        self.assertEqual(client.calls, [])

    async def test_manual_refinement_appends_and_preserves_user_fields(self):
        profile = self.profile(
            aliases=["用户别名"], aliases_authoritative=True,
            trigger_words=["user_trigger"], trigger_source="user",
            role_terms=["用户角色词"], strength_model=0.35,
        )
        result = await self.service().refine_profile(profile, manual=True)
        self.assertEqual(result["aliases"][0], "用户别名")
        self.assertIn("测试角色", result["aliases"])
        self.assertEqual(result["trigger_words"], ["user_trigger"])
        self.assertEqual(result["role_terms"], ["用户角色词"])
        self.assertEqual(result["strength_model"], 0.35)
        self.assertEqual(result["character"], profile["character"])

    async def test_user_edit_during_llm_call_wins(self):
        release = asyncio.Event()
        client = Client(block=release)
        service = self.service(client)
        self.store.save("illustrious", "test", self.profile())
        task = asyncio.create_task(service.refine("illustrious", "test"))
        while not client.calls:
            await asyncio.sleep(0)
        edited = self.profile(aliases=["只保留我"], aliases_authoritative=True)
        self.store.save("illustrious", "test", edited)
        release.set()
        await task
        self.assertEqual(self.store.get("illustrious", "test").profile, edited)

    async def test_llm_result_is_cached(self):
        client = Client()
        service = self.service(client)
        first = await service.refine_profile(self.profile())
        second = await service.refine_profile(self.profile())
        self.assertEqual(first, second)
        self.assertEqual(len(client.calls), 1)

    async def test_timeout_falls_back_without_retry_storm(self):
        client = Client(block=asyncio.Event())
        service = self.service(client, timeout_seconds=0.01)
        result = await asyncio.wait_for(service.refine_profile(self.profile()), 0.5)
        self.assertIn("Test Character", result["aliases"])
        await service.refine_profile(self.profile())
        self.assertEqual(len(client.calls), 1)

    async def test_failure_log_does_not_leak_credentials_or_url(self):
        client = Client(error=RuntimeError("Authorization: super-secret https://host.test/token=secret"))
        service = self.service(client)
        with self.assertLogs("winefox.runtime.lora_profile_refine", level="WARNING") as logs:
            result = await service.refine_profile(self.profile())
        self.assertIn("Test Character", result["aliases"])
        self.assertNotIn("super-secret", str(logs.output))
        self.assertNotIn("https://", str(logs.output))
        self.assertNotIn("token=", str(logs.output))

    async def test_generated_aliases_and_prompt_groups_are_bounded(self):
        client = Client({
            "character": "测试角色", "aliases": ["Test Character", *[f"别名{i}" for i in range(30)]],
            "activation_tags": [f"activate_{i}" for i in range(20)],
            "identity_appearance": [f"appearance_{i}" for i in range(30)],
            "default_outfit": [f"outfit_{i}" for i in range(30)],
        })
        result = await self.service(client).refine_profile(self.profile())
        self.assertLessEqual(len(result["aliases"]), 8)
        self.assertLessEqual(len(result["activation_tags"]), 6)
        self.assertLessEqual(len(result["identity_appearance"]), 16)
        self.assertLessEqual(len(result["default_outfit"]), 16)

    async def test_batch_concurrency_progress_and_cancellation(self):
        release = asyncio.Event()
        client = Client(block=release)
        service = self.service(client)
        items = []
        for i in range(5):
            key = f"Character {i}"
            self.store.save("illustrious", key, self.profile(key))
            items.append(("illustrious", key))
        job = service.enqueue(items)
        for _ in range(100):
            if len(client.calls) >= 2:
                break
            await asyncio.sleep(0.001)
        self.assertEqual(client.peak, 2)
        service.cancel(job["id"])
        result = await self.finished(service, job["id"])
        self.assertEqual(result["status"], "cancelled")
        self.assertEqual(result["total"], 5)
        self.assertEqual(result["updated"], 0)
        release.set()

    async def test_batch_completion_reports_updates(self):
        service = self.service()
        for key in ("A", "B", "C"):
            self.store.save("illustrious", key, self.profile(f"Character {key}"))
        job = service.enqueue([("illustrious", key) for key in ("A", "B", "C")])
        result = await self.finished(service, job["id"])
        self.assertEqual(result["completed"], 3)
        self.assertEqual(result["updated"], 3)
        self.assertEqual(result["status"], "completed")

    async def test_download_profiling_uses_shared_refiner_and_chinese_character(self):
        refiner = self.service()
        download = LoraDownloadService(
            db=self.db, config=Config(), data_root=self.root,
            connection_factory=lambda: None, profile_refiner=refiner,
        )
        result = await download._write_profile({
            "model_name": "Test Character", "trained_words": ["test_character"],
            "description": "A character model", "source": "civitai",
        }, "test.safetensors", "illustrious", "用户选定别名")
        self.assertEqual(result["character"], "测试角色")
        self.assertIn("用户选定别名", result["aliases"])
        self.assertIn("Test Character", result["aliases"])

    async def test_download_refinement_does_not_overwrite_existing_user_profile(self):
        existing = self.profile(
            lora="test.safetensors", aliases=["手动别名"], aliases_authoritative=True,
            trigger_words=["kept_trigger"], trigger_source="user",
        )
        self.store.save("illustrious", "user", existing)
        download = LoraDownloadService(
            db=self.db, config=Config(), data_root=self.root,
            connection_factory=lambda: None, profile_refiner=self.service(),
        )
        result = await download._write_profile({
            "model_name": "Test Character", "trained_words": ["test_character"],
        }, "test.safetensors", "illustrious", "搜索别名")
        self.assertEqual(result["aliases"], ["手动别名"])
        self.assertEqual(self.store.get("illustrious", "user").profile, existing)

    async def test_offline_only_filename_can_be_registered_and_matched(self):
        path = self.weight("Hatsune_Miku.safetensors", {})
        family, profile = local_lora_profile(path, path.name, "illustrious")
        self.assertIsNotNone(profile)
        self.assertIn("初音未来", profile["aliases"])
        self.assertTrue(LoraService({family: {"miku": profile}}).match("初音未来", family=family))

    async def test_english_original_name_kept_when_llm_only_returns_chinese_aliases(self):
        client = Client({
            "character": "测试角色", "aliases": [f"中文名{i}" for i in range(8)],
        })
        profile = self.profile()
        result = await self.service(client).refine_profile(profile)
        self.assertIn("Test Character", result["aliases"])
        self.assertLessEqual(len(result["aliases"]), 8)

    async def test_offline_batch_explains_unconfigured_ai(self):
        service = self.service(enabled=False)
        self.store.save("illustrious", "test", self.profile())
        job = service.enqueue([("illustrious", "test")])
        result = await self.finished(service, job["id"])
        self.assertEqual(result["offline"], 1)
        self.assertIn("未配置提示词 AI", result["message"])

    async def test_llm_franchise_or_appearance_cannot_replace_identity(self):
        client = Client({
            "character": "原神", "aliases": ["white dress", "blue hair", "Genshin Impact"],
        })
        result = await self.service(client).refine_profile(self.profile())
        self.assertEqual(result["character"], "Test Character")
        self.assertEqual(result["aliases"], ["Test Character"])

    async def test_llm_wrong_field_types_are_ignored(self):
        client = Client({"character": {"not": "a name"}, "aliases": 42})
        result = await self.service(client).refine_profile(self.profile())
        self.assertEqual(result["character"], "Test Character")
        self.assertEqual(result["aliases"], ["Test Character"])


if __name__ == "__main__":
    unittest.main()
