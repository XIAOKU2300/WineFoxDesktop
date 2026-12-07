"""T1 regressions through the actual generation path, without network or GPU."""
from __future__ import annotations

import asyncio
import json
import struct
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from desktop_runtime.engine import DesktopEngine
from desktop_runtime.lora_library import LoraLibraryService
from winefox_core.prompt_service import PromptResult
from winefox_core.storage import Database, LoraAssetStore, LoraProfileStore


def _workflow():
    return {
        "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "base.safetensors"}},
        "2": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["1", 1], "text": "old"}},
        "3": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["1", 1], "text": "bad"}},
        "4": {"class_type": "KSampler", "inputs": {
            "model": ["1", 0], "positive": ["2", 0], "negative": ["3", 0], "seed": 7,
        }},
        "5": {"class_type": "VAEDecode", "inputs": {"samples": ["4", 0], "vae": ["1", 2]}},
        "6": {"class_type": "SaveImage", "inputs": {"images": ["5", 0]}},
    }


class _Executor:
    def __init__(self, inventory):
        self.inventory = inventory
        self.transport = SimpleNamespace(get_json=AsyncMock(return_value={}))
        self.snapshot = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def fetch_models(self):
        return SimpleNamespace(loras=list(self.inventory), checkpoints=["base.safetensors"])

    async def run(self, snapshot, **kwargs):
        self.snapshot = snapshot
        return SimpleNamespace(ok=True, images=[], prompt_id="fixture", meta={})


class _Llm:
    def __init__(self, error=None):
        self.calls = []
        self.error = error

    def llm_enabled(self):
        return True

    async def match(self, **kwargs):
        self.calls.append(kwargs)
        if self.error:
            raise self.error
        return {"matched": kwargs["candidates"][0], "confidence": 0.98, "reason": "角色名称命中"}

    def invalidate(self):
        pass


class T1ResolutionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="winefox_t1_resolution_")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.workflow_path = self.root / "workflow.json"
        self.workflow_path.write_text(json.dumps(_workflow()), encoding="utf-8")
        self.db = Database(":memory:")
        self.db.initialize()
        self.addCleanup(self.db.close)
        self.assets = LoraAssetStore(self.db)
        self.profiles = LoraProfileStore(self.db)
        self.engine = object.__new__(DesktopEngine)
        self.engine.db = self.db
        self.engine.data_root = self.root
        self.engine.lora_asset_store = self.assets
        self.engine.lora_profile_store = self.profiles
        self.engine._cancel_requested = set()
        self.engine._lora_llm_match = None
        self.engine.config = SimpleNamespace(snapshot=lambda: {})
        self.engine.character_catalog = SimpleNamespace(
            recognize=AsyncMock(return_value={
                "matches": [], "candidates": [], "degraded": False, "reason": "",
            }),
            get=lambda tag: None,
            stop=AsyncMock(),
        )
        self.engine._on_lora_profiles_changed()
        self.library = LoraLibraryService(
            db=self.db,
            data_root=self.root,
            asset_store=self.assets,
            profile_store=self.profiles,
            service_factory=lambda: self.engine.lora_service,
            on_profiles_changed=self.engine._on_lora_profiles_changed,
        )
        self.engine.lora_library = self.library
        self.engine._connection_config = lambda: None
        self.engine._select_workflow = lambda payload: SimpleNamespace(path=self.workflow_path)
        self.engine._select_checkpoint = lambda *args: "base.safetensors"
        self.engine._source_bytes = AsyncMock(return_value=None)
        self.engine._save_job_result = Mock()
        self.job_serial = 0

    def seed(self, name="miku.safetensors", *, character="初音未来", family="illustrious",
             key=None, aliases=None, strengths=(0.8, 0.7)):
        profile = {
            "lora": name, "character": character, "aliases": list(aliases or []),
            "aliases_authoritative": True, "trigger_words": ["unique_activation"],
        }
        if strengths:
            profile.update(strength_model=strengths[0], strength_clip=strengths[1])
        self.profiles.save(family, key or character, profile)
        asset = self.assets.register(family, name, comfy_key=name, source="local")
        self.engine._on_lora_profiles_changed()
        return asset

    async def generate(self, prompt, *, family="illustrious", inventory=None, **extra):
        self.job_serial += 1
        payload = {"prompt": prompt, "family": family, "seed": 7, **extra}
        self.engine._prepare_prompt = AsyncMock(return_value=PromptResult(
            raw_prompt=prompt, cleaned_prompt=prompt, final_prompt="portrait, outdoors",
            negative_prompt="", seed=7, source="llm",
            meta={"family": family, "llm_enabled": True},
        ))
        cursor = self.db.connection.execute(
            "INSERT INTO jobs(client_request_id,mode,state,request_json,created_at,updated_at) "
            "VALUES (?, 'txt2img', 'queued', ?, 'now', 'now')",
            (f"fixture-{self.job_serial}", json.dumps(payload)),
        )
        executor = _Executor(inventory if inventory is not None else self.assets.filenames())
        self.engine._save_job_result.reset_mock()
        with patch("desktop_runtime.engine.ComfyUIExecutor", return_value=executor):
            await self.engine._run_job(cursor.lastrowid)
        self.assertIsNotNone(executor.snapshot)
        loaders = sorted(
            [node["inputs"] for node in executor.snapshot.workflow.values()
             if node["class_type"] == "LoraLoader"],
            key=lambda item: item["lora_name"],
        )
        metadata = self.engine._save_job_result.call_args.kwargs["metadata"]
        saved = self.db.connection.execute(
            "SELECT request_json FROM jobs WHERE id=?", (cursor.lastrowid,),
        ).fetchone()
        debug = json.loads(saved["request_json"])["prompt_debug"]
        return loaders, metadata["auto_lora"], debug

    async def test_exact_confirmed_and_fallback_apply_identical_workflow_loras(self):
        self.seed()
        preview = await self.library.match_preview("初音未来 在海边", family="illustrious")
        confirmed, confirmed_meta, confirmed_debug = await self.generate(
            "初音未来 在海边", auto_lora_confirmations=preview["matches"],
        )
        fallback, fallback_meta, fallback_debug = await self.generate("初音未来 在海边")
        self.assertEqual(confirmed, fallback)
        self.assertEqual(len(fallback), 1)
        self.assertEqual(confirmed_meta["source"], "confirmed")
        self.assertEqual(fallback_meta["source"], "auto_exact")
        self.assertEqual(confirmed_debug["auto_lora"], confirmed_meta)
        self.assertEqual(fallback_debug["auto_lora"], fallback_meta)

    async def test_anima_profile_defaults_are_identical_for_both_submission_timings(self):
        self.seed(family="anima", strengths=None)
        preview = await self.library.match_preview("初音未来", family="anima")
        confirmed, _, _ = await self.generate(
            "初音未来", family="anima", auto_lora_confirmations=preview["matches"],
        )
        fallback, _, _ = await self.generate("初音未来", family="anima")
        self.assertEqual(confirmed, fallback)
        self.assertEqual(len(fallback), 1)

    async def test_two_unconnected_names_use_the_same_single_selection_in_both_paths(self):
        self.seed(name="a.safetensors", character="Alpha")
        self.seed(name="b.safetensors", character="Betina")
        preview = await self.library.match_preview("Alpha Betina", family="illustrious")
        self.assertFalse(preview["multi"])
        confirmed, _, _ = await self.generate(
            "Alpha Betina", auto_lora_confirmations=preview["matches"],
        )
        fallback, _, _ = await self.generate("Alpha Betina")
        self.assertEqual(confirmed, fallback)
        self.assertEqual(len(fallback), 1)

    async def test_four_connected_names_share_the_same_three_lora_cap_in_both_paths(self):
        for name in ("Alpha", "Betina", "Celestia", "Dahlia"):
            self.seed(name=f"{name}.safetensors", character=name)
        prompt = "Alpha and Betina and Celestia and Dahlia"
        preview = await self.library.match_preview(prompt, family="illustrious")
        self.assertTrue(preview["multi"])
        confirmed, _, _ = await self.generate(prompt, auto_lora_confirmations=preview["matches"])
        fallback, _, _ = await self.generate(prompt)
        self.assertEqual(confirmed, fallback)
        self.assertEqual(len(fallback), 3)

    async def test_fuzzy_match_only_applies_after_preview_confirmation(self):
        self.seed(name="sara.safetensors", character="九条裟罗", family="anima")
        preview = await self.library.match_preview("九条裟萝", family="anima")
        self.assertEqual(len(preview["matches"]), 1)
        fallback, metadata, debug = await self.generate("九条裟萝", family="anima")
        self.assertEqual(fallback, [])
        self.assertEqual(metadata["source"], "none")
        self.assertEqual(metadata["suggestions"][0]["name"], "sara.safetensors")
        self.assertEqual(debug["auto_lora"], metadata)
        confirmed, metadata, _ = await self.generate(
            "九条裟萝", family="anima", auto_lora_confirmations=preview["matches"],
        )
        self.assertEqual(confirmed[0]["lora_name"], "sara.safetensors")
        self.assertEqual(metadata["source"], "confirmed")

    async def test_name_after_character_500_is_seen_by_preview_and_generation(self):
        self.seed()
        prompt = "scenery, " * 70 + "初音未来"
        self.assertGreater(prompt.index("初音未来"), 500)
        preview = await self.library.match_preview(prompt, family="illustrious")
        self.assertEqual([item["name"] for item in preview["matches"]], ["miku.safetensors"])
        fallback, _, _ = await self.generate(prompt)
        confirmed, _, _ = await self.generate(prompt, auto_lora_confirmations=preview["matches"])
        self.assertEqual(fallback, confirmed)
        self.assertEqual(len(fallback), 1)

    async def test_preview_and_fallback_share_the_same_prompt_length_bound(self):
        self.seed()
        prompt = "scenery, " * 240 + "初音未来"
        preview = await self.library.match_preview(prompt, family="illustrious")
        self.assertEqual(len(preview["prompt"]), 2000)
        self.assertEqual(preview["matches"], [])
        fallback, _, _ = await self.generate(prompt)
        self.assertEqual(fallback, [])

    async def test_scanned_profile_is_immediately_available_to_generation_snapshot(self):
        directory = self.root / "models" / "loras"
        directory.mkdir(parents=True)
        header = json.dumps({"__metadata__": {
            "modelspec.title": "初音未来",
            "ss_base_model_version": "sdxl_base_v1-0",
            "trainedWords": ["hatsune_miku"],
        }}).encode()
        (directory / "miku.safetensors").write_bytes(struct.pack("<Q", len(header)) + header)
        before, _, _ = await self.generate("初音未来", inventory=["miku.safetensors"])
        self.assertEqual(before, [])
        self.assertEqual((await self.library.scan_local_dir())["added"], 1)
        after, metadata, _ = await self.generate("初音未来", inventory=["miku.safetensors"])
        self.assertEqual(after[0]["lora_name"], "miku.safetensors")
        self.assertEqual(metadata["source"], "auto_exact")

    async def test_disabled_profile_is_rejected_with_a_diagnostic_reason(self):
        asset = self.seed()
        self.library.update(asset.id, disabled=True)
        preview = await self.library.match_preview("初音未来", family="illustrious")
        self.assertEqual(preview["matches"], [])
        loaders, metadata, _ = await self.generate("初音未来")
        self.assertEqual(loaders, [])
        self.assertEqual(metadata["reason"], "disabled")

    async def test_inventory_missing_match_is_explained(self):
        self.seed()
        loaders, metadata, _ = await self.generate("初音未来", inventory=[])
        self.assertEqual(loaders, [])
        self.assertEqual(metadata["reason"], "not_in_inventory")

    async def test_other_model_family_is_suggested_but_never_applied(self):
        self.seed(family="anima")
        loaders, metadata, _ = await self.generate("初音未来", family="illustrious")
        self.assertEqual(loaders, [])
        self.assertEqual(metadata["reason"], "family_mismatch")

    async def test_confirmations_from_previous_model_family_are_rejected(self):
        self.seed(family="anima")
        preview = await self.library.match_preview("初音未来", family="anima")
        loaders, metadata, _ = await self.generate(
            "初音未来", family="illustrious", auto_lora_confirmations=preview["matches"],
        )
        self.assertEqual(loaders, [])
        self.assertEqual(metadata["reason"], "family_mismatch")

    async def test_equal_identity_candidates_are_rejected_instead_of_order_dependent(self):
        self.seed(name="a.safetensors", character="Alice", key="alice-a")
        self.seed(name="b.safetensors", character="Alice", key="alice-b")
        preview = await self.library.match_preview("Alice portrait", family="illustrious")
        self.assertEqual(preview["matches"], [])
        loaders, metadata, _ = await self.generate("Alice portrait")
        self.assertEqual(loaders, [])
        self.assertEqual(metadata["reason"], "ambiguous")

    async def test_unique_identity_wins_over_tied_lower_rank_aliases(self):
        self.seed(name="alice.safetensors", character="Alice")
        self.seed(name="betina.safetensors", character="Betina", aliases=["Alice"])
        self.seed(name="celestia.safetensors", character="Celestia", aliases=["Alice"])
        preview = await self.library.match_preview("Alice portrait", family="illustrious")
        self.assertEqual([item["name"] for item in preview["matches"]], ["alice.safetensors"])
        loaders, metadata, _ = await self.generate("Alice portrait")
        self.assertEqual([item["lora_name"] for item in loaders], ["alice.safetensors"])
        self.assertEqual(metadata["source"], "auto_exact")

    async def test_same_basename_keeps_path_identity_and_does_not_disable_sibling(self):
        first = self.seed(name="a/hero.safetensors", character="Alpha")
        self.seed(name="b/hero.safetensors", character="Betina")
        self.library.update(first.id, disabled=True)
        preview = await self.library.match_preview("Betina", family="illustrious")
        self.assertEqual(preview["matches"][0]["name"], "b/hero.safetensors")
        loaders, _, _ = await self.generate("Betina")
        self.assertEqual([item["lora_name"] for item in loaders], ["b/hero.safetensors"])

    async def test_disabled_identity_candidate_does_not_hide_the_available_one(self):
        disabled = self.seed(name="a.safetensors", character="Alice", key="alice-a")
        self.seed(name="b.safetensors", character="Alice", key="alice-b")
        self.library.update(disabled.id, disabled=True)
        preview = await self.library.match_preview("Alice portrait", family="illustrious")
        self.assertEqual([item["name"] for item in preview["matches"]], ["b.safetensors"])
        loaders, metadata, _ = await self.generate("Alice portrait")
        self.assertEqual([item["lora_name"] for item in loaders], ["b.safetensors"])
        self.assertEqual(metadata["source"], "auto_exact")

    async def test_shared_alias_ambiguity_cannot_be_bypassed_by_llm(self):
        self.seed(name="a.safetensors", character="Alpha", aliases=["小明"])
        self.seed(name="b.safetensors", character="Betina", aliases=["小明"])
        llm = _Llm()
        self.library.llm_service = llm
        preview = await self.library.match_preview("小明", family="illustrious")
        self.assertEqual(preview["matches"], [])
        self.assertEqual(preview["reason"], "ambiguous")
        self.assertEqual(llm.calls, [])
        loaders, metadata, _ = await self.generate("小明")
        self.assertEqual(loaders, [])
        self.assertEqual(metadata["reason"], "ambiguous")

    async def test_quarantined_profile_stops_matching_and_restored_state_is_immediate(self):
        asset = self.seed()
        self.db.connection.execute(
            "UPDATE lora_assets SET state='quarantined' WHERE id=?", (asset.id,),
        )
        self.engine._on_lora_profiles_changed()
        preview = await self.library.match_preview("初音未来", family="illustrious")
        self.assertEqual(preview["matches"], [])
        loaders, metadata, _ = await self.generate("初音未来")
        self.assertEqual(loaders, [])
        self.assertEqual(metadata["reason"], "disabled")
        self.db.connection.execute(
            "UPDATE lora_assets SET state='installed' WHERE id=?", (asset.id,),
        )
        self.engine._on_lora_profiles_changed()
        loaders, metadata, _ = await self.generate("初音未来")
        self.assertEqual(loaders[0]["lora_name"], "miku.safetensors")
        self.assertEqual(metadata["source"], "auto_exact")

    async def test_llm_fallback_is_only_a_suggestion_until_confirmed(self):
        self.seed()
        llm = _Llm()
        self.library.llm_service = llm
        loaders, metadata, _ = await self.generate("Hatsune singer")
        self.assertEqual(loaders, [])
        self.assertEqual(len(llm.calls), 1)
        self.assertEqual(metadata["suggestions"][0]["source"], "llm")
        self.assertEqual(metadata["suggestions"][0]["name"], "miku.safetensors")

    async def test_llm_timeout_degrades_and_every_call_is_bounded_by_ten_seconds(self):
        self.seed()
        self.engine.config.snapshot = lambda: {"character_recognition": {"enabled": False}}
        llm = _Llm(error=TimeoutError("test timeout"))
        self.library.llm_service = llm
        original_wait_for = asyncio.wait_for
        observed = []

        async def bounded_wait(awaitable, timeout):
            observed.append(timeout)
            return await original_wait_for(awaitable, timeout=timeout)

        with patch("desktop_runtime.lora_library.asyncio.wait_for", side_effect=bounded_wait):
            loaders, metadata, _ = await self.generate("Hatsune singer")
        self.assertEqual(loaders, [])
        self.assertTrue(observed)
        self.assertTrue(all(0 < timeout <= 10 for timeout in observed))
        self.assertEqual(metadata["source"], "none")

    async def test_profile_edit_changes_the_revision_passed_to_llm(self):
        asset = self.seed()
        llm = _Llm()
        self.library.llm_service = llm
        await self.library.match_preview("Hatsune singer", family="illustrious")
        self.library.update(asset.id, aliases=["新名字"])
        await self.library.match_preview("Hatsune singer", family="illustrious")
        self.assertEqual(len(llm.calls), 2)
        self.assertGreater(llm.calls[1]["revision"], llm.calls[0]["revision"])

    async def test_profile_change_while_llm_is_pending_rechecks_current_snapshot(self):
        self.seed()
        llm = _Llm()

        async def change_during_match(**kwargs):
            llm.calls.append(kwargs)
            record = self.profiles.get("illustrious", "初音未来")
            self.profiles.save(
                "illustrious", record.display_key,
                {**record.profile, "aliases": ["Hatsune singer"]},
            )
            self.engine._on_lora_profiles_changed()
            return {"matched": kwargs["candidates"][0], "confidence": 0.98}

        llm.match = change_during_match
        self.library.llm_service = llm
        preview = await self.library.match_preview("Hatsune singer", family="illustrious")
        self.assertEqual(len(llm.calls), 1)
        self.assertEqual(preview["matches"][0]["source"], "rule")
        self.assertEqual(preview["matches"][0]["match_kind"], "exact")
        self.assertGreater(preview["revision"], llm.calls[0]["revision"])
        loaders, metadata, _ = await self.generate("Hatsune singer")
        self.assertEqual(loaders[0]["lora_name"], "miku.safetensors")
        self.assertEqual(metadata["source"], "auto_exact")

    async def test_manual_selection_has_matching_debug_and_history_origin(self):
        self.seed()
        loaders, metadata, debug = await self.generate(
            "portrait", loras=[{"name": "miku.safetensors", "strength": 0.6}],
        )
        self.assertEqual(loaders[0]["lora_name"], "miku.safetensors")
        self.assertIsNotNone(metadata)
        self.assertEqual(metadata["source"], "manual")
        self.assertEqual(debug["auto_lora"], metadata)


if __name__ == "__main__":
    unittest.main()
