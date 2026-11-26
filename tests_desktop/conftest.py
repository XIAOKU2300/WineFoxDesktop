"""Desktop tests never contact the optional public character source."""
from __future__ import annotations

import importlib
import importlib.util

import pytest


@pytest.fixture(autouse=True)
def offline_character_transport(monkeypatch):
    name = "desktop_runtime.character_catalog"
    if importlib.util.find_spec(name) is None:
        return
    catalog = importlib.import_module(name)

    async def offline(*args, **kwargs):
        raise OSError("character transport is offline in tests")

    monkeypatch.setattr(catalog, "_http_request", offline)
