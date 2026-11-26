"""Explicit directory choices must never silently load a different file."""
from winefox_core.lora_binding import LoraNameIndex


def test_explicit_missing_directory_does_not_bind_another_directory():
    index = LoraNameIndex(["b/hero.safetensors"])
    assert index.resolve("a/hero.safetensors") is None


def test_explicit_missing_directory_does_not_bind_a_root_file():
    index = LoraNameIndex(["hero.safetensors"])
    assert index.resolve("a/hero.safetensors") is None


def test_explicit_missing_directory_is_not_reported_as_basename_ambiguity():
    index = LoraNameIndex(["b/hero.safetensors", "c/hero.safetensors"])
    assert not index.ambiguous("a/hero.safetensors")


def test_legacy_basename_can_still_resolve_an_unambiguous_actual_path():
    index = LoraNameIndex(["b/hero.safetensors"])
    assert index.resolve("hero.safetensors") == "b/hero.safetensors"


def test_explicit_normalized_path_wins_over_duplicate_basenames():
    index = LoraNameIndex(["a/hero.safetensors", "b/hero.safetensors"])
    assert index.resolve("A\\HERO.safetensors") == "a/hero.safetensors"
