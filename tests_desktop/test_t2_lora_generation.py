"""T2 workflow and history regressions with local, deterministic service doubles."""
from __future__ import annotations

import base64
import json
import math
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from desktop_backend.errors import AppError
from desktop_runtime.engine import DesktopEngine
from desktop_runtime.lora_workflow import ancestors
from tests_desktop import test_t1_lora_resolution as t1
from winefox_core.prompt_service import PromptResult
from winefox_core.storage import HistoryStore


_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAE0lEQVR4nGM8ISfHAANMcBZeDgA0dgEMydTl/QAAAABJRU5ErkJggg=="
)


class _Executor(t1._Executor):
    def __init__(self, inventory):
        super().__init__(inventory)
        self.upload_image = AsyncMock(return_value=SimpleNamespace(name="reference.png", subfolder=""))

    async def run(self, snapshot, **kwargs):
        self.snapshot = snapshot
        return SimpleNamespace(ok=True, images=[_PNG], prompt_id="fixture", meta={})


class T2GenerationTests(unittest.IsolatedAsyncioTestCase):
    seed = t1.T1ResolutionTests.seed

    def setUp(self):
        t1.T1ResolutionTests.setUp(self)
        self.engine.history_store = HistoryStore(self.db)
        self.engine._save_job_result = DesktopEngine._save_job_result.__get__(self.engine)
        self.engine._reverse_prompt_with_vision = AsyncMock(return_value=([], {"status": "disabled"}))

    def set_triggers(self, character, triggers):
        record = self.profiles.get("illustrious", character)
        self.profiles.save("illustrious", record.display_key, {
            **record.profile, "trigger_words": triggers,
        })
        self.engine._on_lora_profiles_changed()

    async def generate(self, prompt, *, final_prompt="portrait, outdoors", source="llm",
                       family="illustrious", inventory=None, **extra):
        self.job_serial += 1
        payload = {"prompt": prompt, "family": family, "seed": 7, **extra}
        self.engine._prepare_prompt = AsyncMock(return_value=PromptResult(
            raw_prompt=prompt, cleaned_prompt=prompt, final_prompt=final_prompt,
            negative_prompt="", seed=7, source=source,
            meta={"family": family, "llm_enabled": source == "llm"},
        ))
        cursor = self.db.connection.execute(
            "INSERT INTO jobs(client_request_id,mode,state,request_json,created_at,updated_at) "
            "VALUES (?, ?, 'queued', ?, 'now', 'now')",
            (f"fixture-{self.job_serial}", payload.get("mode", "txt2img"), json.dumps(payload)),
        )
        self.executor = _Executor(inventory if inventory is not None else self.assets.filenames())
        with patch("desktop_runtime.engine.ComfyUIExecutor", return_value=self.executor):
            await self.engine._run_job(cursor.lastrowid)
        self.assertIsNotNone(self.executor.snapshot)
        workflow = self.executor.snapshot.workflow
        loaders = [
            node["inputs"] for node in workflow.values() if node["class_type"] == "LoraLoader"
        ]
        history = self.db.connection.execute(
            "SELECT * FROM history WHERE job_id=?", (cursor.lastrowid,),
        ).fetchone()
        self.assertIsNotNone(history, "Successful generation must persist actual selections")
        saved = self.db.connection.execute(
            "SELECT request_json FROM jobs WHERE id=?", (cursor.lastrowid,),
        ).fetchone()
        return SimpleNamespace(
            loaders=loaders, workflow=workflow, metadata=json.loads(history["metadata"]),
            final_prompt=history["final_prompt"],
            debug=json.loads(saved["request_json"])["prompt_debug"],
        )

    def assert_actual_history(self, result):
        expected = [
            (item["lora_name"], item["strength_model"], item["strength_clip"])
            for item in result.loaders
        ]
        for selections in (
            result.metadata["loras"],
            result.metadata["auto_lora"]["loras"],
            result.debug["loras"],
        ):
            actual = [
                (item["name"], item["strength_model"], item["strength_clip"])
                for item in selections
            ]
            self.assertEqual(actual, expected)
        self.assertEqual(result.debug["auto_lora"], result.metadata["auto_lora"])

    async def test_confirmed_user_strength_overrides_profile_and_reaches_workflow(self):
        self.seed(strengths=(0.8, 0.7))
        result = await self.generate("初音未来", auto_lora_confirmations=[
            {"name": "miku.safetensors", "strength": 0.5},
        ])
        self.assertEqual(result.loaders[0]["strength_model"], 0.5)
        self.assertEqual(result.loaders[0]["strength_clip"], 0.5)
        self.assert_actual_history(result)

    async def test_manual_linked_user_strength_overrides_profile(self):
        self.seed(strengths=(0.8, 0.7))
        result = await self.generate("初音未来", loras=[
            {"name": "miku.safetensors", "strength": 0.5},
        ])
        self.assertEqual(result.loaders[0]["strength_model"], 0.5)
        self.assertEqual(result.loaders[0]["strength_clip"], 0.5)
        self.assert_actual_history(result)

    async def test_automatic_profile_cap_reports_original_default_strength(self):
        self.seed(strengths=(1.2, 1.1))
        result = await self.generate("初音未来")
        self.assertEqual(result.loaders[0]["strength_model"], .82)
        self.assertEqual(result.loaders[0]["strength_clip"], .72)
        warnings = "；".join(result.metadata["prompt_warnings"])
        self.assertIn("1.2", warnings)
        self.assertIn("0.82", warnings)
        self.assert_actual_history(result)

    async def test_split_model_and_clip_strengths_are_preserved(self):
        self.seed(strengths=(0.8, 0.7))
        for field in ("loras", "auto_lora_confirmations"):
            with self.subTest(path=field):
                result = await self.generate("初音未来", **{field: [{
                    "name": "miku.safetensors", "strength_model": 0.45, "strength_clip": 0.3,
                }]})
                self.assertEqual(result.loaders[0]["strength_model"], 0.45)
                self.assertEqual(result.loaders[0]["strength_clip"], 0.3)
                self.assert_actual_history(result)

    async def test_invalid_strengths_fall_back_to_profile_for_both_paths(self):
        self.seed(strengths=(0.8, 0.7))
        for field in ("loras", "auto_lora_confirmations"):
            for value in (0, -0.2, 1.51, float("nan"), float("inf"), True, False):
                with self.subTest(path=field, value=value):
                    result = await self.generate("初音未来", **{field: [{
                        "name": "miku.safetensors", "strength": value,
                    }]})
                    self.assertEqual(result.loaders[0]["strength_model"], 0.8)
                    self.assertEqual(result.loaders[0]["strength_clip"], 0.7)
                    self.assertTrue(math.isfinite(result.loaders[0]["strength_model"]))
                    self.assert_actual_history(result)

    async def test_nonfinite_input_leaves_history_serializable_and_searchable(self):
        self.seed(strengths=(0.8, 0.7))
        for field, value in (("loras", float("nan")), ("auto_lora_confirmations", float("inf"))):
            result = await self.generate("初音未来", **{field: [{
                "name": "miku.safetensors", "strength": value,
            }]})
            with self.subTest(path=field, check="strict_json"):
                page = await self.engine.list_history_page()
                json.dumps(page["items"], allow_nan=False)
                json.dumps(result.metadata, allow_nan=False)
            with self.subTest(path=field, check="history_search"):
                page = await self.engine.list_history_page(q="never-saved-query")
                self.assertEqual(page["items"], [])

    async def test_two_loras_are_capped_with_warning_and_actual_history(self):
        self.seed(name="alpha.safetensors", character="Alpha", strengths=(0.8, 0.7))
        self.seed(name="betina.safetensors", character="Betina", strengths=(0.8, 0.7))
        for field in ("loras", "auto_lora_confirmations"):
            with self.subTest(path=field):
                result = await self.generate("Alpha and Betina", **{field: [
                    {"name": "alpha.safetensors", "strength": 0.9},
                    {"name": "betina.safetensors", "strength": 0.9},
                ]})
                self.assertEqual(len(result.loaders), 2)
                for loader in result.loaders:
                    self.assertEqual(loader["strength_model"], 0.65)
                    self.assertEqual(loader["strength_clip"], 0.72)
                warnings = "；".join(result.metadata["prompt_warnings"])
                self.assertIn("多个 LoRA", warnings)
                self.assertIn("0.9", warnings)
                self.assertIn("0.65", warnings)
                self.assert_actual_history(result)

    async def test_three_manual_loras_are_connected_to_both_model_and_clip(self):
        selections = []
        for character in ("Alpha", "Betina", "Celestia"):
            name = character + ".safetensors"
            self.seed(name=name, character=character)
            selections.append({"name": name, "strength": 0.9})
        result = await self.generate("three girls", loras=selections)
        self.assertEqual(len(result.loaders), 3)
        model_nodes = ancestors(result.workflow, [result.workflow["4"]["inputs"]["model"][0]])
        clip_nodes = ancestors(result.workflow, [result.workflow["2"]["inputs"]["clip"][0]])
        linked_names = {
            result.workflow[key]["inputs"]["lora_name"]
            for key in model_nodes & clip_nodes
            if result.workflow[key]["class_type"] == "LoraLoader"
        }
        self.assertEqual(linked_names, {item["name"] for item in selections})
        self.assertEqual({item["strength_model"] for item in result.loaders}, {0.58})
        self.assertEqual({item["strength_clip"] for item in result.loaders}, {0.64})
        self.assert_actual_history(result)

    async def test_four_manual_loras_are_rejected_before_sampling(self):
        selections = []
        for character in ("Alpha", "Betina", "Celestia", "Dahlia"):
            name = character + ".safetensors"
            self.seed(name=name, character=character)
            selections.append({"name": name, "strength": 0.5})
        with self.assertRaises(AppError) as caught:
            await self.generate("four girls", loras=selections)
        self.assertEqual(caught.exception.status, 422)
        self.assertIsNone(self.executor.snapshot)

    async def test_translated_prompt_can_supply_a_missing_raw_identity(self):
        self.seed(name="miku.safetensors", character="Hatsune Miku", aliases=["初音未来"])
        result = await self.generate(
            "电子歌姬在海边", final_prompt="hatsune miku, beach",
        )
        self.assertEqual([item["lora_name"] for item in result.loaders], ["miku.safetensors"])
        self.assertEqual(result.metadata["auto_lora"]["source"], "auto_exact")

    async def test_translated_exact_upgrades_the_same_raw_fuzzy_match(self):
        self.seed(
            name="sara.safetensors", character="九条裟罗",
            aliases=["Kujou Sara"], family="anima",
        )
        raw = await self.library.match_preview("九条裟萝", family="anima")
        self.assertEqual(raw["matches"][0]["match_kind"], "fuzzy")
        result = await self.generate(
            "九条裟萝", family="anima", final_prompt="kujou sara, portrait",
        )
        self.assertEqual([item["lora_name"] for item in result.loaders], ["sara.safetensors"])
        self.assertEqual(result.metadata["auto_lora"]["source"], "auto_exact")
        self.assert_actual_history(result)

    async def test_raw_and_translated_matches_merge_deduplicate_and_preserve_raw_priority(self):
        self.seed(name="alpha.safetensors", character="Alpha")
        self.seed(name="betina.safetensors", character="Betina")
        result = await self.generate(
            "two girls: Alpha and another girl", final_prompt="Betina and Alpha, 2girls",
        )
        self.assertEqual(
            [item["lora_name"] for item in result.loaders],
            ["alpha.safetensors", "betina.safetensors"],
        )

    async def test_single_raw_identity_wins_when_translation_names_someone_else(self):
        self.seed(name="alpha.safetensors", character="Alpha")
        self.seed(name="betina.safetensors", character="Betina")
        result = await self.generate("Alpha solo", final_prompt="Betina, solo")
        self.assertEqual([item["lora_name"] for item in result.loaders], ["alpha.safetensors"])
        self.assertNotIn("Betina", result.final_prompt)
        self.assertIn("solo", result.final_prompt)
        self.assertIn("unique_activation", result.final_prompt)

    async def test_chinese_and_english_inputs_use_the_same_profile_and_author_trigger(self):
        self.seed(aliases=["Hatsune Miku"])
        self.set_triggers("初音未来", ["hatsune_miku"])
        chinese = await self.generate("初音未来 在海边", final_prompt="1girl, beach")
        english = await self.generate("Hatsune Miku at beach", final_prompt="1girl, beach, hatsune_miku")
        self.assertEqual(chinese.loaders, english.loaders)
        self.assertIn("hatsune_miku", chinese.final_prompt)
        self.assertEqual(english.final_prompt.count("hatsune_miku"), 1)

    async def test_unconfigured_prompt_ai_continues_with_warning_for_chinese(self):
        self.seed()
        result = await self.generate(
            "初音未来 在海边", final_prompt="初音未来 在海边", source="fallback",
        )
        self.assertEqual(result.loaders[0]["lora_name"], "miku.safetensors")
        self.assertIn("中文", "；".join(result.metadata["prompt_warnings"]))
        self.assertIn("初音未来", result.final_prompt)

    async def test_non_ascii_author_triggers_are_preserved_with_language_warning(self):
        self.seed()
        self.set_triggers("初音未来", ["初音未来", "初音ミク"])
        result = await self.generate("初音未来", final_prompt="1girl, beach")
        self.assertIn("初音未来", result.final_prompt)
        self.assertIn("初音ミク", result.final_prompt)
        warning = "；".join(result.metadata["prompt_warnings"])
        self.assertIn("触发词", warning)
        self.assertRegex(warning, r"中文|日文|非英文")

    async def test_family_switch_and_current_inventory_are_respected(self):
        self.seed(name="anima/miku.safetensors", family="anima")
        illustrious = await self.generate("初音未来", family="illustrious")
        self.assertEqual(illustrious.loaders, [])
        self.assertEqual(illustrious.metadata["auto_lora"]["reason"], "family_mismatch")
        anima = await self.generate("初音未来", family="anima")
        self.assertEqual(anima.loaders[0]["lora_name"], "anima/miku.safetensors")
        missing = await self.generate("初音未来", family="anima", inventory=[])
        self.assertEqual(missing.loaders, [])
        self.assertEqual(missing.metadata["auto_lora"]["reason"], "not_in_inventory")

    async def test_bridge_install_callback_refreshes_then_uses_new_inventory(self):
        before = await self.generate("初音未来", inventory=[])
        self.assertEqual(before.loaders, [])
        self.profiles.save("illustrious", "初音未来", {
            "lora": "bridge/miku.safetensors", "character": "初音未来",
            "aliases": ["Hatsune Miku"], "trigger_words": ["hatsune_miku"],
        })
        self.assets.register(
            "illustrious", "bridge/miku.safetensors",
            comfy_key="bridge/miku.safetensors", source="comfyui_bridge",
        )
        self.engine._lora_metadata_attempted = {"old.safetensors"}
        self.engine.probe_comfyui = AsyncMock(return_value={"connected": True})
        await self.engine._after_lora_installed()
        self.engine.probe_comfyui.assert_awaited_once_with({"force": True})
        after = await self.generate("初音未来", inventory=["bridge/miku.safetensors"])
        self.assertEqual(after.loaders[0]["lora_name"], "bridge/miku.safetensors")

    async def test_same_basename_unicode_spaces_and_parentheses_preserve_paths(self):
        self.seed(name="a/角色 初音 (v2).safetensors", character="Alpha")
        self.seed(name="b/角色 初音 (v2).safetensors", character="Betina")
        result = await self.generate("Alpha and Betina", loras=[
            {"name": "a/角色 初音 (v2).safetensors", "strength": 0.5},
            {"name": "b/角色 初音 (v2).safetensors", "strength": 0.4},
        ])
        self.assertEqual([item["lora_name"] for item in result.loaders], [
            "a/角色 初音 (v2).safetensors", "b/角色 初音 (v2).safetensors",
        ])
        self.assert_actual_history(result)

    async def test_manual_same_basename_does_not_inherit_another_directory_profile(self):
        self.seed(name="a/hero.safetensors", character="Alpha", strengths=(0.4, 0.3))
        self.set_triggers("Alpha", ["alpha_activation"])
        result = await self.generate(
            "portrait", inventory=["a/hero.safetensors", "b/hero.safetensors"],
            loras=[{"name": "b/hero.safetensors"}],
        )
        self.assertEqual(result.loaders[0]["lora_name"], "b/hero.safetensors")
        self.assertEqual(result.loaders[0]["strength_model"], 0.75)
        self.assertEqual(result.loaders[0]["strength_clip"], 0.72)
        self.assertNotIn("alpha_activation", result.final_prompt)
        self.assert_actual_history(result)

    async def test_auto_exact_path_never_redirects_to_another_directory(self):
        self.seed(name="a/hero.safetensors", character="Alpha", strengths=(0.4, 0.3))
        self.set_triggers("Alpha", ["alpha_activation"])
        for wrong_path in ("b/hero.safetensors", "hero.safetensors"):
            with self.subTest(inventory=wrong_path):
                result = await self.generate("Alpha", inventory=[wrong_path])
                self.assertEqual(result.loaders, [])
                self.assertEqual(result.metadata["auto_lora"]["reason"], "not_in_inventory")
                self.assertNotIn("alpha_activation", result.final_prompt)

    async def test_legacy_basename_profile_is_ambiguous_with_two_inventory_paths(self):
        self.seed(name="hero.safetensors", character="Alpha", strengths=(0.4, 0.3))
        self.set_triggers("Alpha", ["alpha_activation"])
        inventory = ["a/hero.safetensors", "b/hero.safetensors"]
        automatic = await self.generate("Alpha", inventory=inventory)
        self.assertEqual(automatic.loaders, [])
        self.assertEqual(automatic.metadata["auto_lora"]["reason"], "ambiguous")
        for name in inventory:
            with self.subTest(manual=name):
                manual = await self.generate(
                    "portrait", inventory=inventory, loras=[{"name": name}],
                )
                self.assertEqual(manual.loaders[0]["strength_model"], 0.75)
                self.assertEqual(manual.loaders[0]["strength_clip"], 0.72)
                self.assertNotIn("alpha_activation", manual.final_prompt)
                self.assert_actual_history(manual)

    async def test_quarantine_then_restore_reloads_matching_state(self):
        asset = self.seed()
        self.db.connection.execute(
            "UPDATE lora_assets SET state='quarantined' WHERE id=?", (asset.id,),
        )
        self.engine._on_lora_profiles_changed()
        disabled = await self.generate("初音未来")
        self.assertEqual(disabled.loaders, [])
        self.assertEqual(disabled.metadata["auto_lora"]["reason"], "disabled")
        self.db.connection.execute(
            "UPDATE lora_assets SET state='installed' WHERE id=?", (asset.id,),
        )
        self.engine._on_lora_profiles_changed()
        restored = await self.generate("初音未来")
        self.assertEqual(restored.loaders[0]["lora_name"], "miku.safetensors")

    async def test_img2img_preserves_upload_and_all_three_lora_chain_nodes(self):
        workflow = t1._workflow()
        workflow["7"] = {"class_type": "LoadImage", "inputs": {"image": "old.png"}}
        workflow["8"] = {"class_type": "VAEEncode", "inputs": {"pixels": ["7", 0], "vae": ["1", 2]}}
        workflow["4"]["inputs"]["latent_image"] = ["8", 0]
        self.workflow_path.write_text(json.dumps(workflow), encoding="utf-8")
        self.engine._source_bytes = AsyncMock(return_value=_PNG)
        selections = []
        for character in ("Alpha", "Betina", "Celestia"):
            name = character + ".safetensors"
            self.seed(name=name, character=character)
            selections.append({"name": name, "strength": 0.5})
        result = await self.generate("three girls", mode="img2img", loras=selections)
        self.executor.upload_image.assert_awaited_once()
        self.assertEqual(result.workflow["7"]["inputs"]["image"], "reference.png")
        active = ancestors(result.workflow, ["6"])
        names = {
            result.workflow[key]["inputs"]["lora_name"] for key in active
            if result.workflow[key]["class_type"] == "LoraLoader"
        }
        self.assertEqual(names, {item["name"] for item in selections})
        self.assert_actual_history(result)


if __name__ == "__main__":
    unittest.main()
