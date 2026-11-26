"""T4 character injection through real jobs, workflows and persisted history."""
from __future__ import annotations

import importlib
import json
import time
import unittest
from unittest.mock import AsyncMock, patch

from desktop_runtime.engine import DesktopEngine
from tests_desktop import test_t2_lora_generation as t2
from winefox_core.prompt_service import PromptService


class T4CharacterGenerationTests(unittest.IsolatedAsyncioTestCase):
    seed = t2.T2GenerationTests.seed
    set_triggers = t2.T2GenerationTests.set_triggers
    generate = t2.T2GenerationTests.generate

    def setUp(self):
        t2.T2GenerationTests.setUp(self)
        module = importlib.import_module("desktop_runtime.character_catalog")
        self.settings = {
            "character_recognition": {
                "enabled": True, "base_url": "https://safebooru.donmai.us", "appearance_default": False,
            },
            "ai_provider": {"enabled": False},
        }
        self.engine.config.snapshot = lambda: self.settings
        self.requester = AsyncMock(side_effect=OSError("offline fixture"))
        self.catalog = module.CharacterCatalogService(
            database=self.db, data_root=self.root,
            settings_provider=lambda: self.settings,
            lora_profiles_provider=lambda: [],
            requester=self.requester, ai_candidates=AsyncMock(return_value=[]),
        )
        self.engine.character_catalog = self.catalog

    def cache_character(self, tag="hatsune_miku", *, names=None, work="vocaloid", appearance=None):
        self.db.connection.execute(
            "INSERT INTO characters(tag,name,work_tag,zh_names,other_names,appearance_tags,"
            "post_count,fetched_at,user_zh_names) VALUES (?,?,?,?,?,?,?,?,?)",
            (tag, tag, work, json.dumps(names or ["初音未来"], ensure_ascii=False), "[]",
             json.dumps(appearance or ["aqua_hair", "twintails", "aqua_eyes"]),
             1000, time.time(), "[]"),
        )

    def recognition(self, result):
        recorded = result.metadata["character_recognition"]
        self.assertEqual(result.debug["character_recognition"], recorded)
        json.dumps(recorded, allow_nan=False)
        return recorded

    async def test_raw_chinese_name_survives_translation_and_needs_no_lora(self):
        self.cache_character()
        result = await self.generate("初音未来 在海边", final_prompt="1girl, beach")
        self.assertEqual(result.loaders, [])
        self.assertIn("hatsune_miku", result.final_prompt)
        self.assertIn("vocaloid", result.final_prompt)
        self.assertNotIn("aqua_hair", result.final_prompt)
        recognition = self.recognition(result)
        self.assertEqual(recognition["matches"][0]["tag"], "hatsune_miku")
        self.assertEqual(recognition["matches"][0]["source"], "cache")
        self.assertTrue(recognition["matches"][0]["applied"])
        self.assertEqual(recognition["matches"][0]["applied_appearance"], [])
        self.requester.assert_not_awaited()

    async def test_ambiguous_name_only_produces_candidates(self):
        self.cache_character("alice_(wonderland)", names=["爱丽丝"], work="wonderland")
        self.cache_character("alice_(example_game)", names=["爱丽丝"], work="example_game")
        result = await self.generate("爱丽丝 在海边", final_prompt="1girl, beach")
        self.assertNotIn("alice_", result.final_prompt)
        recognition = self.recognition(result)
        self.assertEqual(recognition["matches"], [])
        self.assertEqual(
            {item["tag"] for item in recognition["candidates"]},
            {"alice_(wonderland)", "alice_(example_game)"},
        )

    async def test_explicit_selection_resolves_ambiguity_from_validated_cache(self):
        self.cache_character("alice_(wonderland)", names=["爱丽丝"], work="wonderland")
        self.cache_character("alice_(example_game)", names=["爱丽丝"], work="example_game")
        result = await self.generate(
            "爱丽丝 在海边", final_prompt="1girl, beach",
            character_confirmations=["alice_(wonderland)"],
        )
        self.assertIn("alice_(wonderland)", result.final_prompt)
        self.assertNotIn("alice_(example_game)", result.final_prompt)
        self.assertEqual([item["tag"] for item in self.recognition(result)["matches"]], ["alice_(wonderland)"])

    async def test_empty_confirmation_removes_automatic_injection(self):
        self.cache_character()
        result = await self.generate(
            "初音未来 在海边", final_prompt="1girl, beach", character_confirmations=[],
        )
        self.assertNotIn("hatsune_miku", result.final_prompt)
        self.assertEqual(self.recognition(result)["matches"], [])
        self.requester.assert_not_awaited()

    async def test_unknown_client_confirmation_is_not_trusted_or_injected(self):
        result = await self.generate(
            "初音未来 在海边", final_prompt="1girl, beach",
            character_confirmations=["invented_character_not_validated"],
        )
        self.assertNotIn("invented_character_not_validated", result.final_prompt)
        self.assertEqual(self.recognition(result)["matches"], [])
        self.requester.assert_not_awaited()

    async def test_appearance_opt_in_keeps_the_users_white_hair(self):
        self.cache_character(appearance=["blue_hair", "twintails", "blue_eyes"])
        result = await self.generate(
            "初音未来，白发，在海边", final_prompt="1girl, white hair, beach",
            include_character_appearance=True,
        )
        normalized = result.final_prompt.replace("_", " ")
        self.assertNotIn("blue hair", normalized)
        self.assertIn("white hair", normalized)
        self.assertIn("twintails", normalized)
        applied = self.recognition(result)["matches"][0]["applied_appearance"]
        self.assertNotIn("blue_hair", applied)
        self.assertIn("twintails", applied)

    async def test_lora_trigger_has_priority_and_character_tag_is_not_duplicated(self):
        self.seed()
        self.set_triggers("初音未来", ["hatsune_miku", "unique_activation"])
        self.cache_character()
        result = await self.generate("初音未来 在海边", final_prompt="1girl, beach")
        tags = [tag.strip().lower().replace(" ", "_") for tag in result.final_prompt.split(",")]
        self.assertEqual(tags.count("hatsune_miku"), 1)
        self.assertIn("unique_activation", tags)
        self.assertIn("vocaloid", tags)
        self.assertEqual(len(result.loaders), 1)
        self.recognition(result)

    async def test_spaced_lora_identity_is_not_duplicated_by_underscored_character_tag(self):
        self.seed()
        self.set_triggers("初音未来", ["hatsune miku", "unique_activation"])
        self.cache_character()
        result = await self.generate("初音未来 在海边", final_prompt="1girl, beach")
        tags = [tag.strip().lower().replace(" ", "_") for tag in result.final_prompt.split(",")]
        self.assertEqual(tags.count("hatsune_miku"), 1)
        self.assertIn("hatsune miku", result.final_prompt)
        self.assertIn("unique_activation", tags)
        self.assertIn("vocaloid", tags)

    async def test_unreachable_source_does_not_prevent_workflow_or_history(self):
        result = await self.generate("不存在的角色 在海边", final_prompt="1girl, beach")
        self.assertEqual(result.final_prompt, "1girl, beach")
        recognition = self.recognition(result)
        self.assertTrue(recognition["degraded"])
        self.assertTrue(recognition["reason"])
        self.assertEqual(recognition["matches"], [])

    async def test_disabled_recognition_preserves_generation_without_network(self):
        self.cache_character()
        self.settings["character_recognition"]["enabled"] = False
        result = await self.generate("初音未来 在海边", final_prompt="1girl, beach")
        self.assertNotIn("hatsune_miku", result.final_prompt)
        self.assertEqual(self.recognition(result)["matches"], [])
        self.requester.assert_not_awaited()

    async def test_preview_and_submit_share_translation_without_leaking_selection_options(self):
        self.cache_character()
        self.engine._prepare_prompt = DesktopEngine._prepare_prompt.__get__(self.engine)
        self.engine.config.get_secret = lambda name: ""
        source = "初音未来\n 在海边"
        with patch("desktop_runtime.engine.PromptService", wraps=PromptService) as factory:
            cached_before = await self.engine._prepare_prompt({"prompt": source, "family": "illustrious"})
            preview = await self.engine.characters_preview(
                "初音未来 在海边", source_prompt=source, family="illustrious",
                limit=8, include_character_appearance=True,
            )
            cached_after = await self.engine._prepare_prompt({
                "prompt": source, "family": "illustrious",
                "include_character_appearance": False, "character_confirmations": [],
            })
            self.assertEqual(factory.call_count, 1)
        self.assertEqual(cached_before.final_prompt, cached_after.final_prompt)
        self.assertNotIn("hatsune_miku", cached_after.final_prompt)
        self.assertNotIn("character_recognition", cached_after.meta)
        self.assertIn("matches", preview)
        self.assertIn("character_recognition", preview)
        self.assertEqual(preview["character_recognition"]["matches"][0]["tag"], "hatsune_miku")
        automatic = await self.generate("初音未来 在海边", final_prompt="1girl, beach")
        removed = await self.generate(
            "初音未来 在海边", final_prompt="1girl, beach", character_confirmations=[],
        )
        appearance = await self.generate(
            "初音未来 在海边", final_prompt="1girl, beach", include_character_appearance=True,
        )
        self.assertIn("hatsune_miku", automatic.final_prompt)
        self.assertNotIn("aqua_hair", automatic.final_prompt)
        self.assertNotIn("hatsune_miku", removed.final_prompt)
        self.assertIn("aqua", appearance.final_prompt)
        self.assertEqual(self.recognition(removed)["matches"], [])
        self.assertTrue(self.recognition(appearance)["matches"][0]["applied_appearance"])
