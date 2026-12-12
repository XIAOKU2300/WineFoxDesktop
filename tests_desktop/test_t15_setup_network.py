"""T15: proxy/mirror selection, redirects, resume and runtime detection for setup."""
import asyncio
import dataclasses
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import aiohttp
from aiohttp import web

from desktop_runtime import net_env, setup_executor
from desktop_runtime.setup_errors import SetupError, SetupErrorCode
from desktop_runtime.setup_executor import SetupExecutor, _parse_cuda_version, _pip_environment
from desktop_runtime.setup_manager import SetupManager
from desktop_runtime.setup_manifest import ManifestError, ModelSource, load_setup_manifest, validate_manifest
from desktop_runtime.setup_network import NetworkRouter
from tests_desktop.test_setup_executor import make_safetensors

PROXY = "http://127.0.0.1:17890"


def source(host: str) -> ModelSource:
    return ModelSource(host=host, url=f"https://{host}/file")


def router_with_proxy() -> NetworkRouter:
    router = NetworkRouter(lambda: "")
    router._proxy = PROXY
    return router


class RouterTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        net_env.reset_cache()
        self.addCleanup(net_env.reset_cache)

    def order(self, router, hosts, preferred=()):
        return [(c.host, bool(c.proxy)) for c in router.candidates([source(h) for h in hosts], preferred)]

    def test_foreign_hosts_try_the_proxy_first_and_domestic_mirrors_connect_directly(self):
        router = router_with_proxy()
        self.assertEqual(
            self.order(router, ["huggingface.co", "hf-mirror.com"]),
            [("huggingface.co", True), ("hf-mirror.com", False), ("huggingface.co", False), ("hf-mirror.com", True)],
        )

    def test_measurements_rank_fast_routes_first_and_keep_failures_as_last_resort(self):
        router = router_with_proxy()
        router.record("huggingface.co", PROXY, ok=True, speed_bps=100)
        router.record("huggingface.co", "", ok=False)
        router.record("hf-mirror.com", "", ok=True, speed_bps=900)
        self.assertEqual(
            self.order(router, ["huggingface.co", "hf-mirror.com"]),
            [("hf-mirror.com", False), ("huggingface.co", True), ("hf-mirror.com", True), ("huggingface.co", False)],
        )
        self.assertEqual(self.order(router, ["huggingface.co", "hf-mirror.com"], ["huggingface.co"])[0], ("huggingface.co", True))

    async def test_unreachable_proxy_is_ignored(self):
        with mock.patch.object(net_env, "_detect_system_proxy_once", return_value=""), \
             mock.patch.object(net_env, "_proxy_from_windows_registry", return_value=""), \
             mock.patch.object(net_env, "probe_proxy_reachable", return_value=False):
            router = NetworkRouter(lambda: PROXY)
            self.assertEqual(await router.refresh(), "")
            self.assertEqual(router.routes("huggingface.co"), [""])

    async def test_socks_setting_falls_back_to_the_system_http_proxy(self):
        with mock.patch.object(net_env, "_detect_system_proxy_once", return_value=PROXY), \
             mock.patch.object(net_env, "_proxy_from_windows_registry", return_value=""), \
             mock.patch.object(net_env, "probe_proxy_reachable", return_value=True):
            router = NetworkRouter(lambda: "socks5://127.0.0.1:1080")
            self.assertEqual(await router.refresh(), PROXY)


class ManifestNetworkTests(unittest.TestCase):
    def setUp(self):
        self.manifest = load_setup_manifest()
        self.executor = SetupExecutor(self.manifest)

    def test_hugging_face_cdn_redirects_are_accepted(self):
        for host in ("cas-bridge.xethub.hf.co", "us.aws.cdn.hf.co", "cdn-lfs.huggingface.co", "cdn.npmmirror.com"):
            url = f"https://{host}/blob?sig=1"
            self.assertEqual(self.executor._validate_redirect("https://hf-mirror.com/a", url), url)

    def test_lookalike_and_plain_http_redirects_stay_blocked(self):
        for url in ("https://evilhf.co/a", "https://hf.co.evil.com/a", "http://us.aws.cdn.hf.co/a"):
            with self.subTest(url=url), self.assertRaises(SetupError) as raised:
                self.executor._validate_redirect("https://hf-mirror.com/a", url)
            self.assertEqual(raised.exception.code, SetupErrorCode.SOURCE_UNTRUSTED)

    def test_redirect_suffix_must_name_a_registrable_domain(self):
        with self.assertRaises(ManifestError):
            validate_manifest({"format_version": 1, "bridge": {"allowed_hosts": ["a"]}, "redirect_host_suffixes": [".co"]})

    def test_torch_mirrors_follow_the_detected_channel(self):
        self.assertEqual(
            self.executor._torch_indexes("https://download.pytorch.org/whl/cu128")[1],
            "https://mirrors.nju.edu.cn/pytorch/whl/cu128",
        )

    def test_old_and_new_nvidia_smi_headers(self):
        self.assertEqual(_parse_cuda_version("Driver Version: 572.1   CUDA Version: 12.8 |"), "12.8")
        self.assertEqual(_parse_cuda_version("KMD Version: 617.42   CUDA UMD Version: 13.4 |"), "13.4")
        self.assertIsNone(_parse_cuda_version("no devices were found"))

    def test_embedded_python_can_import_comfyui_modules(self):
        with tempfile.TemporaryDirectory() as folder:
            python, root = Path(folder) / "python_embeded", Path(folder) / "我的 ComfyUI"
            python.mkdir()
            pth = python / "python311._pth"
            pth.write_text("python311.zip\n.\n\nimport site\n", encoding="utf-8")
            for _ in range(2):
                self.executor._link_embed_to_comfyui(python, root)
            self.assertEqual(
                pth.read_text(encoding="utf-8").splitlines(), ["../我的 ComfyUI", "python311.zip", ".", "", "import site"],
            )

    def test_pip_environment_selects_exactly_one_route(self):
        with mock.patch.dict(os.environ, {"HTTPS_PROXY": "http://stale:1", "https_proxy": "http://stale:1"}):
            direct, proxied = _pip_environment(""), _pip_environment(PROXY)
        self.assertEqual(direct["NO_PROXY"], "*")
        self.assertFalse([key for key in direct if key.upper() in {"HTTPS_PROXY", "HTTP_PROXY"}])
        self.assertEqual(proxied["HTTPS_PROXY"], PROXY)


class DownloadServer:
    """Serves one payload; ``handler`` decides how each request misbehaves."""

    def __init__(self, handler):
        self.handler = handler
        self.requests = []

    async def __aenter__(self):
        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", self._handle)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", 0).start()
        self.url = f"http://127.0.0.1:{self.runner.addresses[0][1]}"
        return self

    async def __aexit__(self, *_):
        await self.runner.cleanup()

    async def _handle(self, request):
        self.requests.append((request.path, request.headers.get("Range", "")))
        return await self.handler(request, len(self.requests))


async def send(request, payload, *, stop_after=None):
    start, total = 0, len(payload)
    unit = request.headers.get("Range", "")
    end = total - 1
    if unit:
        first, _, last = unit.removeprefix("bytes=").partition("-")
        start, end = int(first), int(last) if last else end
    body = payload[start:end + 1]
    response = web.StreamResponse(status=206 if unit else 200)
    if unit:
        response.headers["Content-Range"] = f"bytes {start}-{end}/{total}"
    response.content_length = len(body)
    await response.prepare(request)
    if stop_after is not None and len(body) > stop_after:
        await response.write(body[:stop_after])
        await asyncio.sleep(0.2)
        request.transport.abort()
        return response
    await response.write(body)
    return response


class DownloadFallbackTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="winefox_t15_")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "ComfyUI"
        self.root.mkdir()
        self.payload = make_safetensors({"data": (0, 3 * 1024 * 1024)})
        manifest = load_setup_manifest()
        spec = dataclasses.replace(manifest.models["anima.lllite"], min_gb=0.0)
        self.manifest = dataclasses.replace(manifest, models={spec.id: spec})
        self.spec = spec

    def executor(self, rewrite):
        executor = SetupExecutor(self.manifest, work_dir=self.root.parent / "work", url_rewriter=rewrite)
        self.addAsyncCleanup(executor.close)
        return executor, executor.new_job(self.root, "lite", ())

    async def test_next_source_is_used_when_the_first_one_stalls(self):
        async def handler(request, _count):
            if request.path.startswith("/huggingface.co"):
                await asyncio.sleep(5)
            return await send(request, self.payload)

        async with DownloadServer(handler) as server:
            executor, job = self.executor(lambda url: url.replace("https://", server.url + "/"))
            executor._session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=None, sock_read=0.3))
            await asyncio.wait_for(executor._download_model(job, self.spec), 10)
        self.assertEqual((self.root / self.spec.dest).read_bytes(), self.payload)
        self.assertFalse(executor.network.measurement("huggingface.co", "").ok)

    async def test_interrupted_transfer_resumes_on_the_same_source(self):
        async def handler(request, count):
            return await send(request, self.payload, stop_after=2 * 1024 * 1024 if count == 2 else None)

        async with DownloadServer(handler) as server:
            executor, job = self.executor(lambda url: url.replace("https://", server.url + "/"))
            await asyncio.wait_for(executor._download_model(job, self.spec), 20)
        self.assertEqual((self.root / self.spec.dest).read_bytes(), self.payload)
        self.assertEqual({path.split("/")[1] for path, _ in server.requests}, {"huggingface.co"})
        self.assertTrue([r for _, r in server.requests if r and not r.startswith("bytes=0-")], "没有续传请求")

    async def test_slow_source_is_replaced_but_still_used_when_every_source_is_slow(self):
        calls = []

        async def attempt(candidate, min_bps):
            calls.append((candidate.host, min_bps > 0))
            if min_bps:
                raise setup_executor._SlowSource({"huggingface.co": 10, "hf-mirror.com": 20}[candidate.host])

        executor, job = self.executor(None)
        await executor._try_candidates(
            job, executor._candidates(self.spec.sources), attempt, label="模型", partial=lambda: 0,
        )
        self.assertEqual(calls, [("huggingface.co", True), ("hf-mirror.com", True), ("hf-mirror.com", False)])

    def test_slow_download_that_is_almost_finished_is_kept(self):
        guard = setup_executor._SlowGuard(1000)
        guard._since -= setup_executor._SLOW_WINDOW
        guard.add(2000, remaining=1000)
        guard._since -= setup_executor._SLOW_WINDOW
        with self.assertRaises(setup_executor._SlowSource):
            guard.add(2000, remaining=10_000_000)

    async def test_cancel_interrupts_a_stalled_connection(self):
        async def handler(request, _count):
            await asyncio.sleep(5)
            return await send(request, self.payload)

        async with DownloadServer(handler) as server:
            executor, job = self.executor(lambda url: url.replace("https://", server.url + "/"))
            asyncio.get_running_loop().call_later(0.2, job.cancel_requested.set)
            with self.assertRaises(SetupError) as raised:
                await asyncio.wait_for(executor._download_model(job, self.spec), 2)
        self.assertEqual(raised.exception.code, SetupErrorCode.CANCELLED)

    async def test_mirror_returning_a_web_page_is_not_accepted_as_an_archive(self):
        import io
        import zipfile
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("node/__init__.py", "")

        async def handler(request, _count):
            bad = request.path.startswith("/codeload.github.com")
            return web.Response(body=b"<html>blocked</html>" if bad else archive.getvalue())

        async with DownloadServer(handler) as server:
            executor, job = self.executor(lambda url: url.replace("https://", server.url + "/", 1))
            dest = self.root.parent / "work" / "comfyui.zip"
            await executor._download_runtime_file(job, self.manifest.runtime.comfyui_sources, dest, "comfyui.zip")
        self.assertEqual(dest.read_bytes(), archive.getvalue())

    async def test_default_session_has_no_total_deadline(self):
        executor, _job = self.executor(None)
        self.assertIsNone(executor._session_for().timeout.total)


class PipFallbackTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.executor = SetupExecutor(load_setup_manifest())
        self.job = self.executor.new_job(Path(tempfile.gettempdir()), "bootstrap", ())
        self.urls = ["https://one.example/simple", "https://two.example/simple"]

    async def run_install(self, error):
        calls = []

        async def install(url, _proxy, _label):
            calls.append(url)
            if len(calls) == 1:
                raise SetupError(SetupErrorCode.PIP_FAILED, error)

        await self.executor._try_pip_indexes(self.job, self.urls, "依赖", install)
        return calls

    async def test_network_failure_moves_to_the_next_index(self):
        self.assertEqual(await self.run_install("ReadTimeoutError: Read timed out."), self.urls)

    async def test_build_failure_is_reported_immediately(self):
        with self.assertRaisesRegex(SetupError, "metadata-generation-failed"):
            await self.run_install("error: metadata-generation-failed")

    async def test_a_cpu_only_torch_is_replaced_on_an_nvidia_machine(self):
        for installed, cuda, forced in (("2.9.1+cpu", "13.4", True), ("2.9.1+cu128", "13.4", False), ("2.9.1+cpu", None, False)):
            with self.subTest(installed=installed, cuda=cuda), tempfile.TemporaryDirectory() as folder:
                runner = mock.Mock(executable=sys.executable)
                runner.run = mock.AsyncMock(return_value=(0, installed, ""))
                runner.pip_install = mock.AsyncMock()
                job = self.executor.new_job(Path(folder), "lite", ())
                with mock.patch.object(self.executor, "_python_runner_for", return_value=runner), \
                     mock.patch.object(self.executor, "_detect_cuda", return_value=cuda):
                    await self.executor._run_requirements(job, None)
                packages = runner.pip_install.await_args.args[0]
                self.assertEqual("--force-reinstall" in packages, forced)
                expected = "cu128" if cuda else "cpu"
                self.assertTrue(runner.pip_install.await_args.kwargs["index_url"].endswith(expected))

    async def test_raw_pip_progress_becomes_a_pollable_snapshot(self):
        output = setup_executor._PipOutput(self.job)
        output("Downloading torch-2.9.1-cp311-win_amd64.whl (2.9 GB)")
        output("Progress 0 of 1000")
        self.job._progress_at = 0
        output("Progress 250 of 1000")
        item = self.job.to_dict()["current_item"]
        self.assertEqual((item["kind"], item["done"], item["total"], item["percent"]), ("pip", 250, 1000, 25.0))
        output("Progress 1000 of 1000")
        self.assertIsNone(self.job.to_dict()["current_item"])


class AutomaticSelectionTests(unittest.IsolatedAsyncioTestCase):
    async def test_selection_runs_before_the_job_and_never_blocks_it(self):
        with tempfile.TemporaryDirectory() as folder:
            manager = SetupManager(work_dir=Path(folder) / "w", auto_select_sources=True)
            job = manager._executor.new_job(Path(folder), "lite", ())
            with mock.patch.object(manager, "probe_mirrors", side_effect=RuntimeError("offline")), \
                 mock.patch.object(manager, "_sample_urls", return_value={"huggingface.co": "https://huggingface.co/x"}):
                await manager._run_job_safely(job)
            self.assertEqual(job.status, "success")
            await manager.close()

    async def test_only_hosts_needed_by_the_plan_are_measured(self):
        manager = SetupManager()
        self.assertEqual(set(manager._sample_urls({"models"})), {"huggingface.co", "hf-mirror.com"})
        self.assertIn("mirrors.nju.edu.cn", manager._sample_urls({"requirements"}))
        self.assertEqual(manager._sample_urls({"bridge"}), {})

    async def test_newest_job_is_listed_first_after_ten_jobs(self):
        manager = SetupManager()
        for _ in range(11):
            job = manager._executor.new_job(Path(sys.prefix), "lite", ())
            manager._jobs[job.id] = job
        self.assertEqual(manager.jobs()[0].id, "job-11")


if __name__ == "__main__":
    unittest.main()
