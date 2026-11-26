"""T2 strength, bilingual selection, and translated-identity regressions."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from desktop_backend import handlers
from desktop_backend.errors import AppError
from desktop_runtime import lora_profiles
from desktop_runtime.lora_library import LoraLibraryService
from tests_desktop.test_lora_library_api import FakeRequest
from winefox_core.lora_service import LoraProfile, LoraSelection, LoraService
from winefox_core.storage import Database, LoraAssetStore, LoraProfileStore


def service():
    return LoraService({"illustrious": {
        "alpha": {"character": "Alpha Character", "aliases": ["阿尔法", "Alpha Character"],
                  "lora": "alpha.safetensors", "strength_model": .8, "strength_clip": .7,
                  "trigger_words": ["alpha_token"], "aliases_authoritative": True},
        "beta": {"character": "Beta Character", "aliases": ["贝塔", "Beta Character"],
                 "lora": "beta.safetensors", "trigger_words": ["beta_token"],
                 "aliases_authoritative": True},
    }})


class StrengthTests(unittest.TestCase):
    def selection(self):
        return LoraSelection(key="alpha", lora_name="alpha.safetensors", family="illustrious")

    def test_user_strength_overrides_profile_and_links_clip(self):
        selected = service().resolve_strengths(self.selection(), user_strengths={"strength": .5})
        self.assertEqual((selected.strength_model, selected.strength_clip), (.5, .5))

    def test_user_independent_model_and_clip_values(self):
        selected = service().resolve_strengths(self.selection(), user_strengths={
            "strength": .6, "strength_model": .4, "strength_clip": .55,
        })
        self.assertEqual((selected.strength_model, selected.strength_clip), (.4, .55))

    def test_invalid_requested_values_fall_back_to_profile(self):
        for invalid in (True, False, None, "", "NaN", float("inf"), 0, -.5, 1.51, [], {}):
            with self.subTest(invalid=invalid):
                selected = service().resolve_strengths(self.selection(), user_strengths={
                    "strength_model": invalid, "strength_clip": invalid,
                })
                self.assertEqual((selected.strength_model, selected.strength_clip), (.8, .7))

    def test_missing_or_invalid_profile_defaults_are_point_seventy_five(self):
        svc = LoraService()
        for family in ("illustrious", "anima"):
            for invalid in (None, True, float("nan"), float("inf"), -.2, 0, 2):
                svc.add_profile(LoraProfile(key="test", lora_name="test.safetensors",
                                            family=family, strength_model=invalid, strength_clip=invalid))
                selected = svc.resolve_strengths(LoraSelection(key="test", lora_name="test.safetensors", family=family))
                self.assertEqual((selected.strength_model, selected.strength_clip), (.75, .72) if family == "illustrious" else (.75, .75))

    def test_family_caps_are_retained_and_reported(self):
        warnings = []
        selected = service().resolve_strengths(self.selection(), user_strengths={
            "strength_model": 1.5, "strength_clip": 1.5,
        }, warnings=warnings)
        self.assertEqual((selected.strength_model, selected.strength_clip), (.82, .72))
        self.assertTrue(warnings)
        self.assertIn("强度", " ".join(warnings))

    def test_multi_caps_warn_and_single_is_not_accidentally_capped_at_one(self):
        values = [{"name": name, "strength_model": .9, "strength_clip": .9} for name in ("a", "b")]
        warnings = []
        lora_profiles.apply_multi_lora_strength_caps(values, warnings=warnings)
        self.assertEqual([(item["strength_model"], item["strength_clip"]) for item in values], [(.65, .72)] * 2)
        self.assertIn("0.9", " ".join(warnings))
        self.assertIn("0.65", " ".join(warnings))
        self.assertIn("多个 LoRA", " ".join(warnings))
        single = [{"strength_model": 1.4, "strength_clip": 1.4}]
        lora_profiles.apply_multi_lora_strength_caps(single, warnings=[])
        self.assertEqual(single[0]["strength_model"], 1.4)

    def test_three_loras_keep_original_safety_caps(self):
        values = [{"strength_model": .9, "strength_clip": .9} for _ in range(3)]
        lora_profiles.apply_multi_lora_strength_caps(values, warnings=[])
        self.assertEqual([(item["strength_model"], item["strength_clip"]) for item in values], [(.58, .64)] * 3)

    def test_no_warning_when_effective_strength_is_unchanged(self):
        warnings = []
        lora_profiles.apply_multi_lora_strength_caps([
            {"strength_model": .4, "strength_clip": .5}, {"strength_model": .4, "strength_clip": .5},
        ], warnings=warnings)
        self.assertEqual(warnings, [])

    def test_boolean_or_zero_profile_strengths_are_not_numeric_values(self):
        profile = LoraProfile.from_dict("test", {"strength_model": True, "strength_clip": 0})
        self.assertIsNone(profile.strength_model)
        self.assertIsNone(profile.strength_clip)


class LibraryStrengthTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="t2-lora-controls-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = Database(self.root / "test.db")
        self.db.initialize()
        self.addCleanup(self.db.close)
        self.profiles = LoraProfileStore(self.db)
        self.assets = LoraAssetStore(self.db)
        self.changed = Mock()
        self.library = LoraLibraryService(
            db=self.db, data_root=self.root, profile_store=self.profiles,
            asset_store=self.assets, on_profiles_changed=self.changed,
        )
        for key, profile in service().profiles_for("illustrious").items():
            self.profiles.save("illustrious", key, profile.extra)
            self.assets.register("illustrious", profile.lora_name)
        self.asset = self.assets.get("illustrious", "alpha.safetensors")

    async def test_default_strength_edit_persists_and_refreshes(self):
        result = self.library.update(self.asset.id, strength_model=.35, strength_clip=.55)
        self.assertEqual((result["strength_model"], result["strength_clip"]), (.35, .55))
        self.assertEqual(self.profiles.get("illustrious", "alpha").profile["strength_model"], .35)
        self.changed.assert_called_once()

    async def test_invalid_default_strength_does_not_write_profile(self):
        before = self.profiles.get("illustrious", "alpha")
        for invalid in (True, 0, -.1, 1.51, float("inf"), float("nan"), "0.5", [], {}):
            with self.subTest(invalid=invalid):
                with self.assertRaises(AppError):
                    self.library.update(self.asset.id, strength_model=invalid)
        after = self.profiles.get("illustrious", "alpha")
        self.assertEqual(before.revision, after.revision)
        self.changed.assert_not_called()

    async def test_default_strength_patch_passes_new_fields(self):
        engine = Mock()
        engine.lora_library_update.return_value = {"strength_model": .35, "strength_clip": .55}
        response = await handlers.handle_lora_library_update(FakeRequest(
            {"engine": engine}, match={"id": str(self.asset.id)},
            body=json.dumps({"strength_model": .35, "strength_clip": .55}),
        ))
        self.assertEqual(response.status, 200)
        self.assertEqual(engine.lora_library_update.call_args.kwargs["strength_model"], .35)
        self.assertEqual(engine.lora_library_update.call_args.kwargs["strength_clip"], .55)

    async def test_default_strength_patch_rejects_bad_json_values(self):
        engine = Mock()
        engine.lora_library_update.return_value = {}
        for value in (True, 0, -.1, 1.51, 10 ** 400, "0.5", None, [], {}):
            with self.subTest(value=value):
                with self.assertRaises(AppError):
                    await handlers.handle_lora_library_update(FakeRequest(
                        {"engine": engine}, match={"id": str(self.asset.id)},
                        body=json.dumps({"strength_model": value}),
                    ))
        engine.lora_library_update.assert_not_called()

    async def test_default_edit_for_same_basename_does_not_replace_other_folder(self):
        first = {"lora": "a/char.safetensors", "character": "First Character", "strength_model": .5}
        self.profiles.save("illustrious", "char", first)
        self.assets.register("illustrious", "a/char.safetensors")
        other = self.assets.register("illustrious", "b/char.safetensors")
        self.library.update(other.id, strength_model=.4)
        self.assertEqual(self.profiles.get("illustrious", "char").profile, first)
        self.assertEqual(self.library.get(other.id)["strength_model"], .4)

    async def test_explicit_profile_is_not_rebound_to_root_file(self):
        first = {"lora": "a/char.safetensors", "character": "First Character", "strength_model": .5}
        self.profiles.save("illustrious", "char", first)
        other = self.assets.register("illustrious", "char.safetensors")
        self.library.update(other.id, strength_model=.4)
        self.assertEqual(self.profiles.get("illustrious", "char").profile, first)
        self.assertEqual(self.library.get(other.id)["strength_model"], .4)

    async def test_translated_prompt_adds_missing_identity(self):
        result = await self.library.resolve_for_prompts(
            "画这位角色", translated_prompt="Alpha Character, beach", family="illustrious",
            allow_llm=False,
        )
        self.assertEqual(result["matches"][0]["name"], "alpha.safetensors")
        self.assertEqual(result["matches"][0]["matched_from"], "translated")

    async def test_raw_identity_wins_over_translator_changed_character(self):
        result = await self.library.resolve_for_prompts(
            "阿尔法在海边", translated_prompt="Beta Character, beach", family="illustrious",
            allow_llm=False,
        )
        self.assertEqual([item["name"] for item in result["matches"]], ["alpha.safetensors"])
        self.assertEqual(result["matches"][0]["matched_from"], "raw")

    async def test_bilingual_duplicate_identity_is_only_selected_once(self):
        result = await self.library.resolve_for_prompts(
            "阿尔法", translated_prompt="Alpha Character", family="illustrious", allow_llm=False,
        )
        self.assertEqual(len(result["matches"]), 1)

    async def test_translated_exact_match_upgrades_raw_fuzzy_evidence(self):
        record = self.profiles.get("illustrious", "alpha")
        profile = dict(record.profile)
        profile["aliases"] = ["阿尔法角色", "Alpha Character"]
        self.profiles.save("illustrious", "alpha", profile)
        raw = await self.library.resolve_for_prompt(
            "阿尔的法角色", family="illustrious", allow_llm=False,
        )
        self.assertEqual(raw["matches"][0]["match_kind"], "fuzzy")
        result = await self.library.resolve_for_prompts(
            "阿尔的法角色", translated_prompt="Alpha Character", family="illustrious",
            allow_llm=False,
        )
        self.assertEqual(len(result["matches"]), 1)
        self.assertEqual(result["matches"][0]["match_kind"], "exact")
        self.assertEqual(result["matches"][0]["matched_from"], "raw")

    async def test_dual_match_retries_both_texts_after_profile_change(self):
        original = self.library.resolve_for_prompt
        calls = 0

        async def changing_match(*args, **kwargs):
            nonlocal calls
            result = await original(*args, **kwargs)
            calls += 1
            if calls == 1:
                record = self.profiles.get("illustrious", "alpha")
                self.profiles.save("illustrious", "alpha", {**record.profile, "strength_model": .3})
            return result

        with patch.object(self.library, "resolve_for_prompt", side_effect=changing_match):
            result = await self.library.resolve_for_prompts(
                "阿尔法", translated_prompt="Alpha Character", family="illustrious",
                allow_llm=False,
            )
        self.assertEqual(result["matches"][0]["strength_model"], .3)
        self.assertEqual(result["revision"], self.library._family_revision("illustrious"))
        self.assertEqual(calls, 4)

    async def test_dual_match_stops_retrying_when_profiles_keep_changing(self):
        original = self.library.resolve_for_prompt
        calls = 0

        async def changing_match(*args, **kwargs):
            nonlocal calls
            result = await original(*args, **kwargs)
            calls += 1
            record = self.profiles.get("illustrious", "alpha")
            self.profiles.save("illustrious", "alpha", {**record.profile, "strength_model": .3})
            return result

        with patch.object(self.library, "resolve_for_prompt", side_effect=changing_match):
            result = await self.library.resolve_for_prompts(
                "阿尔法", translated_prompt="Alpha Character", family="illustrious",
                allow_llm=False,
            )
        self.assertEqual(result["matches"], [])
        self.assertEqual(result["reason"], "profiles_changed")
        self.assertEqual(calls, 4)

    async def test_scan_nested_unique_file_keeps_legacy_profile_binding(self):
        self.profiles.save("anima", "legacy", {
            "lora": "unique.safetensors", "character": "Legacy Character",
        })
        with patch.object(self.library, "_scan_lora_files", return_value=[
            ("nested/unique.safetensors", "nested"),
        ]):
            result = await self.library.scan_local_dir()
        self.assertEqual(result["matched_profiles"], 1)
        self.assertEqual(self.assets.get("anima", "nested/unique.safetensors").display_name,
                         "Legacy Character")

    async def test_raw_ambiguity_is_not_bypassed_by_translated_text(self):
        for key in ("alpha", "beta"):
            record = self.profiles.get("illustrious", key)
            profile = dict(record.profile)
            profile["aliases"] = ["共同角色"]
            self.profiles.save("illustrious", key, profile)
        result = await self.library.resolve_for_prompts(
            "共同角色", translated_prompt="Alpha Character", family="illustrious", allow_llm=False,
        )
        self.assertEqual(result["matches"], [])
        self.assertEqual(result["reason"], "ambiguous")

    async def test_translated_disabled_identity_keeps_explanatory_reason(self):
        self.assets.set_disabled(self.asset.id)
        result = await self.library.resolve_for_prompts(
            "画这位角色", translated_prompt="Alpha Character", family="illustrious", allow_llm=False,
        )
        self.assertEqual(result["matches"], [])
        self.assertEqual(result["reason"], "disabled")

    async def test_bilingual_multi_selection_merges_raw_first(self):
        result = await self.library.resolve_for_prompts(
            "两个女孩，阿尔法和她的朋友", translated_prompt="Beta Character and Alpha Character",
            family="illustrious", allow_llm=False,
        )
        self.assertEqual([item["name"] for item in result["matches"]],
                         ["alpha.safetensors", "beta.safetensors"])
        self.assertTrue(result["multi"])


class TranslationIdentityTests(unittest.TestCase):
    def legacy_service(self):
        return LoraService({"illustrious": {
            "legacy": {"lora": "char.safetensors", "character": "Legacy Character",
                       "trigger_words": ["legacy_token"]},
            "other": {"lora": "other.safetensors", "character": "Other Character",
                      "trigger_words": ["other_token"]},
        }})

    def test_selected_legacy_profile_requires_unambiguous_inventory(self):
        for inventory, expected in (
            (["b/char.safetensors"], ("legacy_token",)),
            (["a/char.safetensors", "b/char.safetensors"], ()),
        ):
            with self.subTest(inventory=inventory):
                plan = lora_profiles.resolve_selected_lora_prompt(
                    self.legacy_service(), "illustrious", [{"name": "b/char.safetensors"}],
                    prompt="at the beach", inventory_names=inventory,
                )
                self.assertEqual(plan.tags, expected)

    def test_explicit_profile_never_supplies_another_directory_trigger(self):
        svc = LoraService({"illustrious": {"first": {
            "lora": "a/char.safetensors", "trigger_words": ["first_token"],
        }}})
        for actual in ("b/char.safetensors", "char.safetensors"):
            with self.subTest(actual=actual):
                plan = lora_profiles.resolve_selected_lora_prompt(
                    svc, "illustrious", [{"name": actual}],
                    inventory_names=[actual],
                )
                self.assertEqual(plan.tags, ())

    def test_identity_cleanup_preserves_unique_legacy_selected_trigger(self):
        result, removed = lora_profiles.filter_translated_lora_identities(
            self.legacy_service(), "illustrious", [{"name": "b/char.safetensors"}],
            prompt="at the beach", translated_prompt="legacy_token, Other Character, beach",
            inventory_names=["b/char.safetensors", "other.safetensors"],
        )
        self.assertEqual(result, "legacy_token, beach")
        self.assertEqual(removed, ["Other Character"])

    def test_ambiguous_legacy_profile_cannot_drive_identity_cleanup(self):
        result, removed = lora_profiles.filter_translated_lora_identities(
            self.legacy_service(), "illustrious", [{"name": "b/char.safetensors"}],
            prompt="at the beach", translated_prompt="legacy_token, Other Character, beach",
            inventory_names=["a/char.safetensors", "b/char.safetensors", "other.safetensors"],
        )
        self.assertEqual(result, "legacy_token, Other Character, beach")
        self.assertEqual(removed, [])

    def test_translator_dropped_name_is_restored_by_author_trigger(self):
        plan = lora_profiles.resolve_selected_lora_prompt(
            service(), "illustrious", [{"name": "alpha.safetensors"}],
            prompt="阿尔法在海边", translated_prompt="1girl, beach",
        )
        self.assertIn("alpha_token", plan.tags)

    def test_known_wrong_translated_identity_is_removed_but_description_is_kept(self):
        result, removed = lora_profiles.filter_translated_lora_identities(
            service(), "illustrious", [{"name": "alpha.safetensors"}],
            prompt="阿尔法穿白裙", translated_prompt="Beta Character, white dress, beach",
        )
        self.assertEqual(result, "white dress, beach")
        self.assertEqual(removed, ["Beta Character"])

    def test_known_wrong_identity_does_not_need_its_lora_in_inventory(self):
        result, removed = lora_profiles.filter_translated_lora_identities(
            service(), "illustrious", [{"name": "alpha.safetensors"}],
            prompt="阿尔法穿白裙", translated_prompt="Beta Character, white dress, beach",
            inventory_names=["alpha.safetensors"],
        )
        self.assertEqual(result, "white dress, beach")
        self.assertEqual(removed, ["Beta Character"])

    def test_explicit_other_identity_is_kept_even_when_its_lora_is_missing(self):
        result, removed = lora_profiles.filter_translated_lora_identities(
            service(), "illustrious", [{"name": "alpha.safetensors"}],
            prompt="阿尔法和贝塔在海边", translated_prompt="Beta Character, beach",
            inventory_names=["alpha.safetensors"],
        )
        self.assertEqual(result, "Beta Character, beach")
        self.assertEqual(removed, [])

    def test_other_character_explicitly_named_by_user_is_preserved(self):
        result, removed = lora_profiles.filter_translated_lora_identities(
            service(), "illustrious", [{"name": "alpha.safetensors"}],
            prompt="阿尔法和贝塔在海边", translated_prompt="Beta Character, beach",
        )
        self.assertEqual(result, "Beta Character, beach")
        self.assertEqual(removed, [])

    def test_non_ascii_author_trigger_is_preserved_exactly(self):
        svc = LoraService({"illustrious": {"miku": {
            "lora": "miku.safetensors", "trigger_words": ["初音ミク", "初音未来"],
        }}})
        result = lora_profiles.resolve_selected_lora_prompt(
            svc, "illustrious", [{"name": "miku.safetensors"}], prompt="在海边",
        )
        self.assertEqual(result.tags, ("初音ミク", "初音未来"))

    def test_raw_ambiguity_prevents_destructive_identity_cleanup(self):
        svc = service()
        for profile in svc.profiles_for("illustrious").values():
            profile.aliases.append("共同角色")
        result, removed = lora_profiles.filter_translated_lora_identities(
            svc, "illustrious", [{"name": "alpha.safetensors"}],
            prompt="共同角色", translated_prompt="Beta Character, beach",
        )
        self.assertEqual(result, "Beta Character, beach")
        self.assertEqual(removed, [])
