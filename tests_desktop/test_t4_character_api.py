"""T4 endpoint, settings and job boundaries without external requests."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from aiohttp import web

from desktop_backend import handlers
from desktop_backend.errors import AppError
from desktop_runtime.config_adapter import DesktopConfigAdapter
from desktop_runtime.engine import DesktopEngine
from tests_desktop.test_lora_library_api import FakeRequest
from winefox_core.secrets import MemorySecretBackend, SecretStore


def decode(response):
    return json.loads(response.body)["data"]


class T4CharacterApiTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.preview = {
            "prompt": "初音未来", "family": "illustrious", "matches": [], "suggestions": [],
            "character_recognition": {
                "matches": [{"tag": "hatsune_miku", "matched_name": "初音未来", "source": "cache"}],
                "candidates": [], "degraded": False, "reason": "",
            },
        }
        self.engine = SimpleNamespace(
            characters_preview=AsyncMock(return_value=self.preview),
            characters_search=AsyncMock(return_value={"items": [{"tag": "hatsune_miku"}]}),
            characters_update=Mock(return_value={"tag": "hatsune_miku", "zh_names": ["初音未来"]}),
            character_thumbnail=AsyncMock(return_value=("image/png", b"fixture-image")),
            characters_test=AsyncMock(return_value={"ok": True}),
            characters_clear_cache=Mock(return_value={"cleared": 2}),
        )

    def request(self, *, body=None, query=None, match=None, engine=True):
        return FakeRequest(
            {"engine": self.engine if engine else None},
            body=json.dumps(body, ensure_ascii=False) if body is not None else "",
            query=query, match=match,
        )

    async def invoke(self, name, **kwargs):
        return await getattr(handlers, name)(self.request(**kwargs))

    async def test_preview_returns_lora_and_character_results_in_one_response(self):
        response = await self.invoke("handle_characters_preview", body={
            "prompt": "初音未来", "family": "illustrious", "limit": 3,
            "include_character_appearance": False,
        })
        self.assertEqual(decode(response), self.preview)
        self.engine.characters_preview.assert_awaited_once()
        args = self.engine.characters_preview.await_args
        self.assertEqual(args.args, ("初音未来",))
        self.assertEqual(args.kwargs["family"], "illustrious")
        self.assertEqual(args.kwargs["limit"], 3)
        self.assertIs(args.kwargs["include_character_appearance"], False)

    async def test_preview_preserves_full_source_and_checks_its_bounded_summary(self):
        source = "初音未来\n  在海边 " + "细节 " * 800
        prompt = " ".join(source.split())[:2000].strip()
        await self.invoke("handle_characters_preview", body={
            "prompt": prompt, "source_prompt": source, "family": "anima",
        })
        self.assertEqual(self.engine.characters_preview.await_args.kwargs["source_prompt"], source)
        self.assertEqual(self.engine.characters_preview.await_args.kwargs["family"], "anima")
        with self.assertRaises(AppError) as caught:
            await self.invoke("handle_characters_preview", body={
                "prompt": "another person", "source_prompt": source,
            })
        self.assertEqual(caught.exception.status, 422)

    async def test_legacy_preview_omits_optional_source_and_appearance(self):
        await self.invoke("handle_characters_preview", body={"prompt": "初音未来"})
        kwargs = self.engine.characters_preview.await_args.kwargs
        self.assertNotIn("source_prompt", kwargs)
        self.assertNotIn("include_character_appearance", kwargs)

    async def test_preview_rejects_invalid_body_prompt_family_and_source(self):
        bad = [
            [], "text", {"prompt": ""}, {"prompt": " "}, {"prompt": "x" * 2001},
            {"prompt": "x", "family": "sd15"}, {"prompt": "x", "source_prompt": 1},
            {"prompt": "x", "source_prompt": "x" * 4001},
            {"prompt": "x", "source_prompt": " "},
        ]
        for body in bad:
            with self.subTest(body=str(body)[:80]), self.assertRaises(AppError) as caught:
                await self.invoke("handle_characters_preview", body=body)
            self.assertEqual(caught.exception.status, 422)
        self.engine.characters_preview.assert_not_awaited()

    async def test_preview_appearance_is_a_strict_optional_boolean(self):
        for value in (None, 0, 1, "true", [], {}):
            with self.subTest(value=value), self.assertRaises(AppError) as caught:
                await self.invoke("handle_characters_preview", body={
                    "prompt": "初音未来", "include_character_appearance": value,
                })
            self.assertEqual(caught.exception.status, 422)
        self.engine.characters_preview.assert_not_awaited()

    async def test_search_delegates_query_and_bounded_limit(self):
        response = await self.invoke("handle_characters_search", query={"q": "初音未来", "limit": "5"})
        self.assertEqual(decode(response)["items"][0]["tag"], "hatsune_miku")
        args = self.engine.characters_search.await_args
        self.assertEqual(args.args[0], "初音未来")
        limit = args.kwargs.get("limit", args.args[1] if len(args.args) > 1 else None)
        self.assertEqual(limit, 5)
        await self.invoke("handle_characters_search", query={"q": "miku", "limit": "999999"})
        args = self.engine.characters_search.await_args
        limit = args.kwargs.get("limit", args.args[1] if len(args.args) > 1 else None)
        self.assertLessEqual(limit, 100)

    async def test_chinese_name_update_preserves_tag_and_user_names(self):
        response = await self.invoke(
            "handle_characters_update", match={"tag": "hatsune_miku"},
            body={"zh_names": ["初音未来"]},
        )
        self.assertEqual(decode(response)["zh_names"], ["初音未来"])
        args = self.engine.characters_update.call_args
        self.assertEqual(args.args[0], "hatsune_miku")
        names = args.kwargs.get("zh_names", args.args[1] if len(args.args) > 1 else None)
        self.assertEqual(names, ["初音未来"])

    async def test_chinese_name_update_rejects_invalid_names_and_path_tags(self):
        for names in ("初音未来", [1], [None], {}, None):
            with self.subTest(names=names), self.assertRaises(AppError) as caught:
                await self.invoke(
                    "handle_characters_update", match={"tag": "hatsune_miku"}, body={"zh_names": names},
                )
            self.assertEqual(caught.exception.status, 422)
        for tag in ("../secret", "a/b", r"a\b", "a?token=secret", "x" * 201, ""):
            with self.subTest(tag=tag), self.assertRaises(AppError):
                await self.invoke(
                    "handle_characters_update", match={"tag": tag}, body={"zh_names": ["名字"]},
                )
        self.engine.characters_update.assert_not_called()

    async def test_thumbnail_returns_only_same_origin_image_bytes(self):
        response = await self.invoke("handle_character_thumbnail", match={"tag": "hatsune_miku"})
        self.assertEqual(response.body, b"fixture-image")
        self.assertEqual(response.content_type, "image/png")
        self.engine.character_thumbnail.assert_awaited_once_with("hatsune_miku")

    async def test_missing_thumbnail_returns_404(self):
        self.engine.character_thumbnail.return_value = None
        with self.assertRaises(AppError) as caught:
            await self.invoke("handle_character_thumbnail", match={"tag": "hatsune_miku"})
        self.assertEqual(caught.exception.status, 404)

    async def test_test_connection_passes_only_an_optional_validated_base_url(self):
        response = await self.invoke("handle_characters_test", body={
            "base_url": "https://danbooru.donmai.us",
        })
        self.assertEqual(decode(response)["ok"], True)
        args = self.engine.characters_test.await_args
        value = args.kwargs.get("base_url", args.args[0] if args.args else None)
        self.assertEqual(value, "https://danbooru.donmai.us")
        for value in ("http://safebooru.donmai.us", "https://evil.example", "https://user:pass@danbooru.donmai.us"):
            with self.subTest(value=value), self.assertRaises(AppError) as caught:
                await self.invoke("handle_characters_test", body={"base_url": value})
            self.assertEqual(caught.exception.status, 422)

    async def test_clear_cache_requires_explicit_true_confirmation(self):
        for body in ({}, {"confirm": False}, {"confirm": "true"}, {"confirm": 1}, {"confirm": None}):
            with self.subTest(body=body), self.assertRaises(AppError) as caught:
                await self.invoke("handle_characters_clear_cache", body=body)
            self.assertEqual(caught.exception.status, 422)
        self.engine.characters_clear_cache.assert_not_called()
        response = await self.invoke("handle_characters_clear_cache", body={"confirm": True})
        self.assertEqual(decode(response)["cleared"], 2)
        self.engine.characters_clear_cache.assert_called_once_with()

    async def test_new_routes_are_registered_without_legacy_draw_routes(self):
        app = web.Application()
        handlers.register_routes(app)
        routes = {(route.method, route.resource.canonical) for route in app.router.routes()}
        required = {
            ("POST", "/api/v1/characters/preview"),
            ("GET", "/api/v1/characters"),
            ("PATCH", "/api/v1/characters/{tag}"),
            ("GET", "/api/v1/characters/{tag}/thumbnail"),
            ("POST", "/api/v1/characters/test"),
            ("POST", "/api/v1/characters/cache/clear"),
        }
        self.assertTrue(required <= routes, required - routes)
        self.assertFalse(any(path.startswith("/api/draw") for _, path in routes))


class T4CharacterConfigTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="winefox_t4_character_config_")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.secrets = SecretStore(backend=MemorySecretBackend())
        self.config = DesktopConfigAdapter(self.root, self.secrets)

    async def test_defaults_are_enabled_official_sources_and_no_automatic_appearance(self):
        settings = self.config.snapshot()["character_recognition"]
        self.assertEqual(settings, {
            "enabled": True, "base_url": "https://danbooru.donmai.us", "appearance_default": False,
            "base_urls": ["https://danbooru.donmai.us", "https://safebooru.donmai.us"],
        })

    async def test_character_settings_persist_across_restart(self):
        patch = {"enabled": False, "base_url": "https://danbooru.donmai.us", "appearance_default": True}
        await self.config.patch_settings({"character_recognition": patch})
        reloaded = DesktopConfigAdapter(self.root, self.secrets)
        self.assertEqual(reloaded.snapshot()["character_recognition"], {
            **patch, "base_urls": ["https://danbooru.donmai.us", "https://safebooru.donmai.us"],
        })

    async def test_legacy_single_source_is_migrated_on_read_and_new_list_is_validated(self):
        self.config._desktop_path.write_text(json.dumps({
            "character_recognition": {"base_url": "https://safebooru.donmai.us/", "enabled": False},
        }), encoding="utf-8")
        reloaded = DesktopConfigAdapter(self.root, self.secrets)
        result = reloaded.snapshot()["character_recognition"]
        self.assertEqual(result["base_urls"], ["https://safebooru.donmai.us", "https://danbooru.donmai.us"])
        self.assertFalse(result["enabled"])
        for invalid in ([], "https://danbooru.donmai.us", ["https://danbooru.donmai.us", "https://example.test"]):
            with self.subTest(invalid=invalid), self.assertRaises(AppError):
                await reloaded.patch_settings({"character_recognition": {"base_urls": invalid}})

    async def test_settings_handler_invalidates_character_queries_only_after_relevant_success(self):
        engine = SimpleNamespace(characters_settings_changed=Mock())
        cases = [
            ({"character_recognition": {"base_url": "https://danbooru.donmai.us"}}, True, False),
            ({"ai_provider": {"enabled": True, "model": "updated-model"}}, True, False),
            ({"lora_download": {"proxy": "http://127.0.0.1:7890"}}, True, False),
            ({"character_recognition": {"enabled": "false"}}, False, True),
            ({"ui": {"theme": "dark"}}, False, False),
        ]
        for patch, notify, invalid in cases:
            with self.subTest(patch=patch):
                engine.characters_settings_changed.reset_mock()
                request = FakeRequest(
                    {"config": self.config, "engine": engine},
                    body=json.dumps(patch),
                )
                if invalid:
                    with self.assertRaises(AppError) as caught:
                        await handlers.handle_patch_settings(request)
                    self.assertEqual(caught.exception.status, 422)
                else:
                    response = await handlers.handle_patch_settings(request)
                    self.assertEqual(response.status, 200)
                if notify:
                    engine.characters_settings_changed.assert_called_once_with()
                else:
                    engine.characters_settings_changed.assert_not_called()

    async def test_secret_write_notifies_character_queries_only_for_ai_key(self):
        engine = SimpleNamespace(characters_settings_changed=Mock())
        for name in ("ai_api_key", "civitai_api_token"):
            with self.subTest(name=name):
                engine.characters_settings_changed.reset_mock()
                response = await handlers.handle_put_secret(FakeRequest(
                    {"config": self.config, "engine": engine},
                    body=json.dumps({"value": "synthetic-test-value"}),
                    match={"name": name},
                ))
                self.assertTrue(decode(response)["stored"])
                if name == "ai_api_key":
                    engine.characters_settings_changed.assert_called_once_with()
                else:
                    engine.characters_settings_changed.assert_not_called()

    async def test_secret_delete_notifies_only_after_existing_ai_key_is_removed(self):
        engine = SimpleNamespace(characters_settings_changed=Mock())
        for name in ("ai_api_key", "civitai_api_token"):
            with self.subTest(name=name):
                await self.config.put_secret(name, "synthetic-test-value")
                engine.characters_settings_changed.reset_mock()
                request = FakeRequest(
                    {"config": self.config, "engine": engine}, match={"name": name},
                )
                self.assertTrue(decode(await handlers.handle_delete_secret(request))["deleted"])
                if name == "ai_api_key":
                    engine.characters_settings_changed.assert_called_once_with()
                else:
                    engine.characters_settings_changed.assert_not_called()
                engine.characters_settings_changed.reset_mock()
                with self.assertRaises(AppError) as caught:
                    await handlers.handle_delete_secret(request)
                self.assertEqual(caught.exception.status, 404)
                engine.characters_settings_changed.assert_not_called()

    def test_engine_settings_hook_invalidates_catalog_and_ai_candidate_cache(self):
        engine = object.__new__(DesktopEngine)
        engine.character_catalog = Mock(spec=["invalidate"])
        engine._character_ai_cache = {"old-config-query": (123, ["obsolete_candidate"])}
        engine.characters_settings_changed()
        engine.character_catalog.invalidate.assert_called_once_with()
        self.assertEqual(engine._character_ai_cache, {})

    async def test_invalid_character_settings_are_rejected_before_any_partial_write(self):
        for field in ("enabled", "appearance_default"):
            for value in (None, 0, 1, "true", [], {}):
                with self.subTest(field=field, value=value), self.assertRaises(AppError) as caught:
                    await self.config.patch_settings({
                        "character_recognition": {field: value}, "defaults": {"width": 1024},
                    })
                self.assertEqual(caught.exception.status, 422)
        for value in (None, [], True, "enabled"):
            with self.subTest(container=value), self.assertRaises(AppError):
                await self.config.patch_settings({"character_recognition": value})
        self.assertEqual(self.config.snapshot()["defaults"]["width"], 832)

    async def test_character_source_allows_only_the_two_https_json_api_hosts(self):
        invalid = [
            "http://safebooru.donmai.us", "https://evil.example", "https://127.0.0.1",
            "https://safebooru.donmai.us.evil.example", "https://user:password@danbooru.donmai.us",
            "https://danbooru.donmai.us/posts.json", "https://danbooru.donmai.us?api_key=secret",
            "https://danbooru.donmai.us#fragment", "file:///C:/private", "", None, 4,
        ]
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(AppError) as caught:
                await self.config.patch_settings({"character_recognition": {"base_url": value}})
            self.assertEqual(caught.exception.status, 422)
        self.assertEqual(
            self.config.snapshot()["character_recognition"]["base_url"], "https://danbooru.donmai.us",
        )


class T4CharacterJobPayloadTests(unittest.TestCase):
    def test_missing_and_empty_confirmations_keep_their_distinct_meanings(self):
        auto = handlers._validate_job_payload({"prompt": "初音未来"})
        removed = handlers._validate_job_payload({"prompt": "初音未来", "character_confirmations": []})
        self.assertNotIn("character_confirmations", auto)
        self.assertEqual(removed["character_confirmations"], [])

    def test_valid_confirmations_and_appearance_are_preserved(self):
        body = {
            "prompt": "初音未来", "character_confirmations": ["hatsune_miku", "alice_(wonderland)"],
            "include_character_appearance": False,
        }
        self.assertEqual(handlers._validate_job_payload(body)["character_confirmations"], body["character_confirmations"])
        self.assertIs(handlers._validate_job_payload(body)["include_character_appearance"], False)

    def test_invalid_confirmations_are_rejected_before_job_creation(self):
        invalid = [
            "hatsune_miku", None, {}, [True], [1], [None], ["a/b"], ["a b"],
            ["../secret"], ["https://example.invalid/tag"], ["x" * 201],
            [f"character_{i}" for i in range(9)],
        ]
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(AppError) as caught:
                handlers._validate_job_payload({"prompt": "x", "character_confirmations": value})
            self.assertEqual(caught.exception.status, 422)

    def test_job_appearance_is_a_strict_boolean(self):
        for value in (None, 0, 1, "true", [], {}):
            with self.subTest(value=value), self.assertRaises(AppError) as caught:
                handlers._validate_job_payload({"prompt": "x", "include_character_appearance": value})
            self.assertEqual(caught.exception.status, 422)
