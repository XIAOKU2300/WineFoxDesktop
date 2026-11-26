"""A fresh portable data root opens the wizard while existing profiles stay active."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase

from desktop_runtime.config_adapter import DesktopConfigAdapter
from winefox_core.secrets import MemorySecretBackend, SecretStore


class PortableFirstRunTests(IsolatedAsyncioTestCase):
    async def test_fresh_wizard_resume_and_completion_survive_restart(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            store = SecretStore(backend=MemorySecretBackend())
            config = DesktopConfigAdapter(root, store)
            self.assertTrue(config.snapshot()["wizard"]["show_on_start"])
            await config.patch_settings({"wizard": {"in_progress": True}})
            reopened = DesktopConfigAdapter(root, store)
            self.assertTrue(reopened.snapshot()["wizard"]["show_on_start"])
            await reopened.patch_settings({"wizard": {"completed": True, "in_progress": False}})
            self.assertFalse(DesktopConfigAdapter(root, store).snapshot()["wizard"]["show_on_start"])

    async def test_existing_saved_profile_is_not_shown_first_run_wizard(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            store = SecretStore(backend=MemorySecretBackend())
            config = DesktopConfigAdapter(root, store)
            await config.patch_settings({"defaults": {"width": 1024}})
            self.assertFalse(DesktopConfigAdapter(root, store).snapshot()["wizard"]["show_on_start"])
