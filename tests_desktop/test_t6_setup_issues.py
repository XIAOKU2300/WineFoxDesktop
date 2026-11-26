"""Reproduce lost setup roots and runtime steps that stop making progress."""
from __future__ import annotations

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from aiohttp import web

from desktop_runtime.setup_errors import SetupError, SetupErrorCode
from desktop_runtime.setup_executor import PythonRunner, SetupExecutor
from desktop_runtime.setup_manager import SetupManager
from desktop_runtime.setup_manifest import ModelSource, load_setup_manifest
from desktop_runtime.setup_service import EnvironmentStatus


class SetupRootTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory(prefix="winefox_t6_root_")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "chosen"
        (self.root / "models").mkdir(parents=True)
        (self.root / "custom_nodes").mkdir()
        self.config = SimpleNamespace(snapshot=lambda: {}, patch_settings=AsyncMock())
        self.manager = SetupManager(work_dir=Path(folder.name) / "work", secret_store=self.config, scan_ttl=0)
        self.addAsyncCleanup(self.manager.close)
        self.manager._scanner.scan = Mock(side_effect=lambda *, injected_roots=(): EnvironmentStatus(
            root=next(iter(injected_roots), None),
        ))
        self.manager._spawn = Mock()
        self.plan = {"profile": "minimal", "steps": [{"kind": "bridge"}]}

    async def test_expired_scan_retains_explicit_root_for_legacy_client(self):
        await self.manager.scan(root=self.root)
        self.assertIsNotNone((await self.manager.summary())["root"])
        result = await self.manager.start_job(root=None, plan_dict=self.plan)
        self.assertEqual(self.manager.get_job(result["id"]).root, self.root.resolve())
        self.manager._scanner.scan.assert_called_with(injected_roots=[self.root.resolve()])

    async def test_reopened_manager_reads_configured_root(self):
        self.config.snapshot = lambda: {"comfyui_root": str(self.root)}
        self.assertIsNotNone((await self.manager.summary())["root"])
        result = await self.manager.start_job(root=None, plan_dict=self.plan)
        self.assertEqual(self.manager.get_job(result["id"]).root, self.root.resolve())

    async def test_failed_persistence_remains_visible_and_session_root_still_works(self):
        self.config.patch_settings.side_effect = OSError("fixture")
        result = await self.manager.scan(root=self.root)
        self.assertIn("未能保存", result["root_warning"])
        self.assertIsNotNone((await self.manager.summary())["root"])
        result = await self.manager.start_job(root=self.root, plan_dict=self.plan)
        self.assertIn("未能保存", result["root_warning"])

    async def test_missing_and_invalid_selection_report_different_causes(self):
        for root, message in (
            (None, "尚未选择"),
            (self.root / "absent", "已不存在"),
            (self.root / "models", "缺少"),
        ):
            with self.subTest(root=root), self.assertRaisesRegex(SetupError, message):
                await self.manager.start_job(root=root, plan_dict=self.plan)


class RuntimeStallTests(unittest.IsolatedAsyncioTestCase):
    async def test_runtime_download_stalls_after_headers_and_one_byte(self):
        release = asyncio.Event()

        async def download(request):
            result = web.StreamResponse()
            await result.prepare(request)
            await result.write(b"x")
            await release.wait()
            return result

        app = web.Application()
        app.router.add_get("/runtime.zip", download)
        server = web.AppRunner(app)
        await server.setup()
        site = web.TCPSite(server, "127.0.0.1", 0)
        await site.start()
        url = f"http://127.0.0.1:{server.addresses[0][1]}/runtime.zip"
        folder = tempfile.TemporaryDirectory(prefix="winefox_t6_stall_")
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        executor = SetupExecutor(load_setup_manifest(), url_rewriter=lambda _: url)
        executor.runtime_idle_timeout = 0.2
        try:
            job = executor.new_job(root, "bootstrap", ())
            archive = root / "runtime.zip"
            with self.assertRaisesRegex(SetupError, "下载停滞"):
                await asyncio.wait_for(executor._download_runtime_file(
                    job, [ModelSource(host="www.python.org", url="https://www.python.org/runtime.zip")],
                    archive, "runtime.zip",
                ), 2)
            self.assertFalse(archive.exists())
            self.assertEqual(archive.with_suffix(".zip.part").read_bytes(), b"x")
        finally:
            release.set()
            await executor.close()
            await server.cleanup()

    async def test_silent_subprocess_stalls_and_is_terminated(self):
        runner = PythonRunner(sys.executable, timeout=3, idle_timeout=0.3, label="初始化 pip")
        with self.assertRaisesRegex(SetupError, "初始化 pip.*无输出"):
            await asyncio.wait_for(runner.run("-c", "import time; time.sleep(20)"), 3)

    async def test_subprocess_output_is_streamed_and_cancellation_ends_it(self):
        cancel = asyncio.Event()
        lines = []

        def on_output(line):
            lines.append(line)
            cancel.set()

        runner = PythonRunner(sys.executable, idle_timeout=5, cancelled=cancel, on_output=on_output)
        with self.assertRaises(SetupError) as raised:
            await asyncio.wait_for(runner.run("-u", "-c", "import time; print('ready'); time.sleep(20)"), 4)
        self.assertEqual(raised.exception.code, SetupErrorCode.CANCELLED)
        self.assertEqual(lines, ["ready"])

    @unittest.skipUnless(os.name == "nt", "Windows taskkill tree behavior")
    async def test_cancellation_ends_child_process_tree_on_windows(self):
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
        kernel.WaitForSingleObject.restype = wintypes.DWORD
        kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
        cancel = asyncio.Event()
        handles = []

        def observe(line):
            handle = kernel.OpenProcess(0x00100000, False, int(line))
            if handle:
                handles.append(handle)
            cancel.set()

        runner = PythonRunner(sys.executable, idle_timeout=8, cancelled=cancel, on_output=observe)
        script = (
            "import subprocess, sys; "
            "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(15)']); "
            "print(child.pid, flush=True); child.wait()"
        )
        try:
            with self.assertRaises(SetupError) as raised:
                await asyncio.wait_for(runner.run("-c", script), 12)
            self.assertEqual(raised.exception.code, SetupErrorCode.CANCELLED)
            self.assertEqual(len(handles), 1)
            self.assertEqual(kernel.WaitForSingleObject(handles[0], 1500), 0)
        finally:
            for handle in handles:
                kernel.CloseHandle(handle)
