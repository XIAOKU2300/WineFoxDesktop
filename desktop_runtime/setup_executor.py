"""Job executor for the environment center.

Runs an ordered :class:`Plan` produced by the planner: downloads models to
staging, installs pinned nodes, seeds the LoraBridge, installs pip packages.
Every network/filesystem step is either aiohttp-native or wrapped in
``asyncio.to_thread`` so the aiohttp event loop and WebView never block.

Safety guarantees (migration doc section 11):
- downloads go to ``<dest>.part``, are verified, then atomically renamed;
- existing targets are snapshotted first so ``rollback`` can restore them;
- every HTTP redirect is re-validated against HTTPS + the host allowlist;
- TLS verification is never disabled;
- pip installs only ever run against an explicitly requested list.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import threading
import time
import zipfile
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from typing import Any

import aiohttp

from .setup_errors import SetupError, SetupErrorCode
from .setup_manifest import ModelSource, ModelSpec, NodeSpec, SetupManifest
from .setup_network import Candidate, NetworkRouter
from .setup_paths import safe_comfyui_path
from .setup_python import PythonProbe, resolve_python_executable
from .setup_verify import sha256_of, verify_model_file, verify_node_dir
from .resource_seed import BridgeSourceError, seed_bridge_source

MAX_REDIRECTS = 5
_CHUNK = 256 * 1024
_PROGRESS_THROTTLE = 0.5
#: 大文件多连接下载阈值与分片数：HuggingFace CDN 支持 Range，多连接可
#: 显著提升高时延链路的吞吐；小文件走单连接避免额外握手开销。
_MULTICONN_THRESHOLD = 32 * 1024 * 1024
_MULTICONN_SLICES = 4
_SPEED_WINDOW = 6.0
_RUNTIME_IDLE_TIMEOUT = 120.0
_PROCESS_OUTPUT_LIMIT = 64 * 1024
#: 连接建立与读取的停滞上限。不设总时限：几 GB 的模型下载几十分钟是正常的。
_CONNECT_TIMEOUT = 15.0
_READ_IDLE_TIMEOUT = 45.0
#: 还有其他来源可选时，持续低于该速度就换源；全部都慢则回到最快的那个。
_SLOW_WINDOW = 20.0
_SLOW_BPS = 150 * 1024
#: 按当前速度很快就能下完时不换源：换源可能要从头开始，反而更久。
_SLOW_KEEP_SECONDS = 180.0
#: 断线前确有进展时，在同一来源上续传的最多次数。
_RESUME_MIN_BYTES = 1024 * 1024
_MAX_RESUMES = 20
#: 标记由从零装机创建的 Python 目录，只有带标记的目录才会被继续使用或修改。
_PYTHON_MARKER = ".winefox-python-bootstrap"
#: pip 解压大型 wheel 时会长时间没有输出，网络停滞由 pip 自己的 --timeout 处理。
_PIP_IDLE_TIMEOUT = 900.0
_PIP_PROGRESS = re.compile(r"Progress (\d+) of (\d+)")
_PIP_NETWORK_ERROR = re.compile(
    r"(?i)timed? ?out|connection|proxy|ssl|max retries|incompleteread|http error|temporary failure|getaddrinfo"
    r"|no matching distribution|could not find a version|do not match the hash|停滞"
)

#: Job lifecycle states.
JOB_PENDING = "pending"
JOB_RUNNING = "running"
JOB_SUCCESS = "success"
JOB_FAILED = "failed"
JOB_CANCELLED = "cancelled"
JOB_ROLLING_BACK = "rolling_back"
JOB_ROLLED_BACK = "rolled_back"


class JobStatus:
    PENDING = JOB_PENDING
    RUNNING = JOB_RUNNING
    SUCCESS = JOB_SUCCESS
    FAILED = JOB_FAILED
    CANCELLED = JOB_CANCELLED
    ROLLING_BACK = JOB_ROLLING_BACK
    ROLLED_BACK = JOB_ROLLED_BACK


@dataclass
class StepState:
    index: int
    kind: str
    group: str | None
    label: str
    status: str = "pending"
    error_code: str | None = None
    error_message: str | None = None
    items_done: int = 0
    items_total: int = 0

    def to_dict(self) -> dict[str, object]:
        return {
            "index": self.index,
            "kind": self.kind,
            "group": self.group,
            "label": self.label,
            "status": self.status,
            "error_code": self.error_code,
            "error_message": self.error_message,
            "items_done": self.items_done,
            "items_total": self.items_total,
        }


@dataclass
class RollbackEntry:
    target: Path
    backup: Path | None = None  # None => target did not exist before the mutation


@dataclass
class SetupJob:
    id: str
    root: Path
    profile: str
    steps: list[StepState] = field(default_factory=list)
    plan_steps: list = field(default_factory=list)
    status: str = JOB_PENDING
    error_code: str | None = None
    error_message: str | None = None
    events: list[dict[str, Any]] = field(default_factory=list)
    rollback_entries: list[RollbackEntry] = field(default_factory=list)
    work_dir: Path | None = None
    cancel_requested: asyncio.Event = field(default_factory=asyncio.Event)
    runtime_message: str = ""
    runtime_log: deque[str] = field(default_factory=lambda: deque(maxlen=100))
    #: 当前下载项快照：事件流不可用时，轮询也能显示进度。
    current_item: dict[str, Any] | None = None
    _progress_at: float = 0.0
    _event_cb: Any = None
    _subscribers: set = field(default_factory=set)

    def set_event_callback(self, cb) -> None:
        self._event_cb = cb

    def subscribe(self) -> asyncio.Queue:
        """Return a queue that receives every future event; seeds past ones."""
        q: asyncio.Queue = asyncio.Queue()
        self._subscribers.add(q)
        for event in self.events:
            q.put_nowait(event)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._subscribers.discard(q)

    def emit(self, type_: str, **payload: Any) -> None:
        event = {"type": type_, **payload, "at": time.time()}
        self.events.append(event)
        self._track_current_item(type_, payload)
        if self._event_cb:
            try:
                self._event_cb(event)
            except Exception:
                pass
        for q in list(self._subscribers):
            q.put_nowait(event)

    def _track_current_item(self, type_: str, payload: dict[str, Any]) -> None:
        if type_ == "item_started":
            self.current_item = {"id": payload.get("id"), "kind": payload.get("kind"), "step": payload.get("step")}
        elif type_ == "item_progress" and self.current_item and self.current_item.get("id") == payload.get("id"):
            self.current_item.update(payload)
        elif type_ in {
            "item_finished", "step_finished", "step_failed", "pip_started",
            "job_finished", "job_cancelled", "rollback_started",
        }:
            self.current_item = None

    def emit_throttled(self, type_: str, **payload: Any) -> None:
        now = time.monotonic()
        if now - self._progress_at >= _PROGRESS_THROTTLE or type_ in ("step_failed",):
            self._progress_at = now
            self.emit(type_, **payload)

    def runtime_progress(self, stage: str, message: str, *, output: str = "") -> None:
        self.runtime_message = message
        if output:
            self.runtime_log.append(output)
            self.emit_throttled("runtime_progress", stage=stage, message=message)
        else:
            self.runtime_log.append(message)
            self.emit("runtime_progress", stage=stage, message=message)

    def to_dict(self) -> dict[str, object]:
        return {
            "id": self.id,
            "profile": self.profile,
            "status": self.status,
            "error_code": self.error_code,
            "error_message": self.error_message,
            "runtime_message": self.runtime_message,
            "runtime_log": list(self.runtime_log),
            "current_item": dict(self.current_item) if self.current_item else None,
            "steps": [s.to_dict() for s in self.steps],
        }


async def _wait_with_progress(
    task, *, cancelled, idle_timeout, last_progress, label, code, deadline=None,
):
    cancel_wait = asyncio.create_task(cancelled.wait()) if cancelled is not None else None
    watched = {task, cancel_wait} if cancel_wait is not None else {task}
    try:
        while True:
            if cancelled is not None and cancelled.is_set():
                raise SetupError(SetupErrorCode.CANCELLED, "已取消")
            if task.done():
                return task.result()
            now = time.monotonic()
            idle_remaining = idle_timeout - (now - last_progress())
            if idle_remaining <= 0:
                raise SetupError(code, label)
            remaining = min(idle_remaining, deadline - now) if deadline is not None else idle_remaining
            if remaining <= 0:
                raise SetupError(code, "Python 运行超过总时限")
            await asyncio.wait(watched, timeout=remaining, return_when=asyncio.FIRST_COMPLETED)
    finally:
        if cancel_wait is not None:
            cancel_wait.cancel()
            await asyncio.gather(cancel_wait, return_exceptions=True)


async def _terminate_python_tree(proc) -> None:
    if os.name == "nt":
        if proc.returncode is not None:
            return
        taskkill = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "taskkill.exe"
        try:
            killer = await asyncio.create_subprocess_exec(
                str(taskkill), "/PID", str(proc.pid), "/T", "/F",
                stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            try:
                await asyncio.wait_for(killer.wait(), 8)
            except asyncio.TimeoutError:
                killer.kill()
                await killer.wait()
        except (OSError, ProcessLookupError):
            pass
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


class PythonRunner:
    """Runs the target ComfyUI python for pip installs (async subprocess)."""

    def __init__(
        self, executable: str, *, timeout: float | None = 900.0,
        idle_timeout: float = _RUNTIME_IDLE_TIMEOUT, label: str = "运行 Python",
        cancelled: asyncio.Event | None = None, on_output=None,
    ) -> None:
        self.executable = executable
        self.timeout = timeout
        self.idle_timeout = idle_timeout
        self.label = label
        self.cancelled = cancelled
        self.on_output = on_output
        #: pip 24.1+ 才支持 --progress-bar raw，由调用方探测后开启。
        self.raw_progress = False

    async def run(self, *args: str, env: dict[str, str] | None = None) -> tuple[int, str, str]:
        if self.cancelled is not None and self.cancelled.is_set():
            raise SetupError(SetupErrorCode.CANCELLED, "已取消")
        process_options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
        try:
            proc = await asyncio.create_subprocess_exec(
                self.executable, "-u", *args, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE, env=env, **process_options,
            )
        except OSError:
            raise SetupError(SetupErrorCode.PIP_FAILED, f"{self.label}失败，无法启动 Python") from None

        started = last_output = time.monotonic()

        async def read(reader):
            nonlocal last_output
            output = bytearray()
            pending = b""
            while chunk := await reader.read(4096):
                last_output = time.monotonic()
                output.extend(chunk)
                if len(output) > _PROCESS_OUTPUT_LIMIT:
                    del output[:-_PROCESS_OUTPUT_LIMIT]
                if self.on_output:
                    *lines, pending = re.split(rb"[\r\n]", pending + chunk)
                    pending = pending[-4096:]
                    for line in lines:
                        if line.strip():
                            self.on_output(_sanitize_error_text(line.decode("utf-8", "replace").strip()))
            if pending.strip() and self.on_output:
                self.on_output(_sanitize_error_text(pending.decode("utf-8", "replace").strip()))
            return output.decode("utf-8", "replace")

        async def collect():
            stdout, stderr = await asyncio.gather(read(proc.stdout), read(proc.stderr))
            return await proc.wait(), stdout, stderr

        task = asyncio.create_task(collect())
        try:
            return await _wait_with_progress(
                task, cancelled=self.cancelled, idle_timeout=self.idle_timeout,
                last_progress=lambda: last_output,
                label=f"{self.label}停滞（{self.idle_timeout:g} 秒无输出）", code=SetupErrorCode.PIP_FAILED,
                deadline=started + self.timeout if self.timeout is not None else None,
            )
        finally:
            if not task.done():
                await _terminate_python_tree(proc)
                try:
                    await asyncio.wait_for(asyncio.shield(task), 4)
                except asyncio.TimeoutError:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)

    async def probe_version(self) -> tuple[int, int]:
        code, out, _ = await self.run("-c", "import sys; print('%d.%d' % (sys.version_info[0], sys.version_info[1]))")
        if code != 0:
            raise SetupError(SetupErrorCode.PYTHON_UNSUPPORTED, "无法读取 Python 版本")
        parts = out.strip().split(".")
        if len(parts) < 2:
            raise SetupError(SetupErrorCode.PYTHON_UNSUPPORTED, "无法解析 Python 版本")
        return int(parts[0]), int(parts[1])

    async def supports_raw_progress(self) -> bool:
        code, out, _ = await self.run("-m", "pip", "--version")
        found = re.search(r"pip (\d+)\.(\d+)", out) if code == 0 else None
        return bool(found) and (int(found.group(1)), int(found.group(2))) >= (24, 1)

    async def pip_install(
        self,
        packages: list[str],
        *,
        requirements: Path | None = None,
        index_url: str | None = None,
        proxy: str | None = None,
    ) -> None:
        """``proxy``：None 沿用当前环境，空串强制直连，其余为代理地址。"""
        args = ["-m", "pip", "install", "--disable-pip-version-check", "--no-input", "--timeout", "30", "--retries", "3"]
        if self.raw_progress:
            args += ["--progress-bar", "raw"]
        if index_url:
            args += ["--index-url", index_url]
        if requirements is not None:
            args += ["-r", str(requirements)]
        else:
            args += packages
        code, out, err = await self.run(*args, env=None if proxy is None else _pip_environment(proxy))
        if code != 0:
            detail = _sanitize_error_text((err or out).strip())
            raise SetupError(SetupErrorCode.PIP_FAILED, f"pip 安装失败: {detail}")


def _pip_environment(proxy: str) -> dict[str, str]:
    """让 pip 使用指定线路。代理走环境变量，避免带凭据的地址出现在命令行里。"""
    skipped = {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "PIP_PROXY"}
    env = {key: value for key, value in os.environ.items() if key.upper() not in skipped}
    if proxy:
        env.update(HTTP_PROXY=proxy, HTTPS_PROXY=proxy, NO_PROXY="localhost,127.0.0.1")
    else:
        # Windows 上 pip 会读取注册表里的系统代理，"*" 才能真正直连。
        env["NO_PROXY"] = "*"
    return env


def _parse_cuda_version(output: str) -> str | None:
    # 新版驱动把 "CUDA Version" 改成了 "CUDA UMD Version"。
    match = re.search(r"CUDA(?: UMD)? Version:\s*(\d+)\.(\d+)", output)
    return f"{match.group(1)}.{match.group(2)}" if match else None


class _SlowSource(SetupError):
    """来源可用但明显过慢，且还有其他候选。"""

    def __init__(self, speed_bps: float) -> None:
        super().__init__(SetupErrorCode.NETWORK_UNREACHABLE, f"下载速度过慢（{speed_bps / 1024:.0f} KB/s）")
        self.speed_bps = speed_bps


class _SlowGuard:
    def __init__(self, min_bps: float) -> None:
        self.min_bps = min_bps
        self._since = time.monotonic()
        self._bytes = 0

    def add(self, count: int, remaining: int | None = None) -> None:
        if self.min_bps <= 0:
            return
        self._bytes += count
        elapsed = time.monotonic() - self._since
        if elapsed < _SLOW_WINDOW:
            return
        speed = self._bytes / elapsed
        nearly_done = remaining is not None and remaining <= speed * _SLOW_KEEP_SECONDS
        if speed < self.min_bps and not nearly_done:
            raise _SlowSource(speed)
        self._since, self._bytes = time.monotonic(), 0


def _sanitize_error_text(value: str) -> str:
    """去掉异常文本里的绝对路径，只保留文件名（公开契约：不外泄本机路径）。

    盘符前是字母/数字时不是盘符（如 ``http://`` 里的 ``p:/``），必须排除，
    否则 URL 会被截成 ``htt[path]``。
    """
    def redact_url(match):
        try:
            parsed = urlsplit(match.group())
            host = parsed.hostname
            if host and re.fullmatch(r"[a-zA-Z0-9.-]+", host):
                return f"{parsed.scheme}://{host}"
        except ValueError:
            pass
        return "[URL]"

    lines = []
    for line in value.splitlines():
        if re.search(r"(?i)\b(?:token|authorization|bearer|cookie|password|api[_ -]?key|private[_ -]?key|secret)\b", line):
            lines.append("[已隐藏凭据相关输出]")
            continue
        line = re.sub(r"https?://[^\s'\"<>]+", redact_url, line, flags=re.IGNORECASE)
        pattern = r"(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\r\n,;\"']*|\\\\[^\r\n,;\"']*"
        lines.append(re.sub(pattern, lambda match: re.split(r"[\\/]", match.group())[-1] or "[本机路径]", line))
    return "\n".join(lines)[-500:]


class _SpeedTracker:
    """聚合字节数与滑动窗口速率，按节流周期向 job 发进度事件。"""

    def __init__(self, job: SetupJob, item_id: str, *, total: int | None, offset: int = 0) -> None:
        self.job = job
        self.id = item_id
        self.total = total
        self.done = offset
        self._window: deque[tuple[float, int]] = deque(maxlen=64)

    def add(self, count: int) -> None:
        self.done += count
        now = time.monotonic()
        self._window.append((now, self.done))
        while len(self._window) > 2 and now - self._window[0][0] > _SPEED_WINDOW:
            self._window.popleft()

    @property
    def remaining(self) -> int | None:
        return max(0, self.total - self.done) if self.total else None

    @property
    def speed_bps(self) -> float:
        if len(self._window) < 2:
            return 0.0
        (t0, b0), (t1, b1) = self._window[0], self._window[-1]
        elapsed = t1 - t0
        if elapsed < 0.2:
            return 0.0
        return max(0.0, (b1 - b0) / elapsed)

    def emit(self, **extra: Any) -> None:
        speed = self.speed_bps
        eta: float | None = None
        if self.total and speed > 1024:
            eta = max(0.0, (self.total - self.done) / speed)
        percent = round(self.done * 100.0 / self.total, 1) if self.total else None
        payload: dict[str, Any] = {
            "kind": "model",
            "id": self.id,
            "size": self.done,
            "done": self.done,
            "total": self.total,
            "speed_bps": round(speed, 1),
            "eta_s": round(eta, 1) if eta is not None else None,
            "percent": percent,
        }
        payload.update(extra)
        self.job.emit_throttled("item_progress", **payload)

    def emit_final(self, **extra: Any) -> None:
        """终态进度：绕过节流，确保 UI 收到 100% 收口。"""
        payload: dict[str, Any] = {
            "kind": "model",
            "id": self.id,
            "size": self.done,
            "done": self.done,
            "total": self.total,
            "speed_bps": 0,
            "eta_s": 0,
            "percent": 100.0 if (self.total and self.done >= self.total) else None,
        }
        payload.update(extra)
        self.job.emit("item_progress", **payload)


class _PipOutput:
    """把 pip 的逐行输出转成日志，把 raw 进度行转成下载进度事件。"""

    def __init__(self, job: SetupJob) -> None:
        self.job = job
        self._name = "依赖包"
        self._tracker: _SpeedTracker | None = None

    def __call__(self, line: str) -> None:
        progress = _PIP_PROGRESS.fullmatch(line)
        if progress is None:
            named = re.match(r"(?:Collecting|Downloading) ([A-Za-z0-9][A-Za-z0-9_.]*)", line)
            if named and not named.group(1).startswith("http"):
                self._name = named.group(1)
            self.job.runtime_progress("pip_output", f"正在安装依赖 · {line}", output=line)
            return
        done, total = int(progress.group(1)), int(progress.group(2))
        tracker = self._tracker
        if tracker is None or done < tracker.done or tracker.total != (total or None):
            tracker = self._tracker = _SpeedTracker(self.job, self._name, total=total or None)
            self.job.emit("item_started", kind="pip", id=self._name)
        tracker.add(done - tracker.done)
        tracker.emit(kind="pip")
        if total and done >= total:
            self._tracker = None
            self.job.emit("item_finished", kind="pip", id=tracker.id)


class SetupExecutor:
    """Executes a plan against one ComfyUI root with cancel/rollback support."""

    def __init__(
        self,
        manifest: SetupManifest,
        *,
        install_dir: Path | None = None,
        work_dir: Path | None = None,
        secret_store: Any = None,
        session: aiohttp.ClientSession | None = None,
        url_rewriter=None,
        network: NetworkRouter | None = None,
    ) -> None:
        self.manifest = manifest
        self.network = network or NetworkRouter()
        self.install_dir = install_dir
        self.work_dir = work_dir
        self.secret_store = secret_store
        self._owns_session = session is None
        self._session = session
        self._url_rewriter = url_rewriter  # test-only hook, never wired in prod
        self._job_counter = 0
        self.runtime_idle_timeout = _RUNTIME_IDLE_TIMEOUT
        self.pip_idle_timeout = _PIP_IDLE_TIMEOUT
        #: 用户手动优选的镜像主机（manager 维护），排在自动选路结果之前。
        self.preferred_hosts: list[str] = []

    def _session_for(self) -> aiohttp.ClientSession:
        # Defer session creation: aiohttp 3.14 refuses to build a ClientSession
        # without a running loop, and the composition root is synchronous.
        if self._session is None:
            self._session = aiohttp.ClientSession(
                headers={"User-Agent": "WineFoxDesktop/8.6 setup"},
                timeout=aiohttp.ClientTimeout(total=None, sock_connect=_CONNECT_TIMEOUT, sock_read=_READ_IDLE_TIMEOUT),
            )
            self._owns_session = True
        return self._session

    async def close(self) -> None:
        if self._owns_session and self._session is not None:
            await self._session.close()

    def new_job(
        self,
        root: Path,
        profile: str,
        plan_steps: list,
        *,
        work_dir: Path | None = None,
    ) -> SetupJob:
        self._job_counter += 1
        states = [
            StepState(index=i, kind=s.kind, group=s.group, label=s.label, items_total=len(s.items))
            for i, s in enumerate(plan_steps)
        ]
        job = SetupJob(
            id=f"job-{self._job_counter}",
            root=root,
            profile=profile,
            steps=states,
            plan_steps=plan_steps,
            work_dir=work_dir or self.work_dir,
        )
        return job

    # ------------------------------------------------------------- public

    async def run_job(self, job: SetupJob) -> None:
        job.status = JOB_RUNNING
        job.emit("job_started", id=job.id, profile=job.profile)
        for state, plan_step in zip(job.steps, job.plan_steps):
            if job.cancel_requested.is_set():
                job.status = JOB_CANCELLED
                job.emit("job_cancelled", id=job.id)
                return
            state.status = "running"
            job.emit("step_started", step=state.index, kind=state.kind, group=state.group)
            try:
                await self._run_step(job, state, plan_step)
                if job.cancel_requested.is_set():
                    # 条目级取消（_run_models/_run_nodes 循环顶部静默返回）：
                    # 该步不能记成功，否则最后一步取消会把整个 job 判成 SUCCESS。
                    state.status = "cancelled"
                    job.emit("step_finished", step=state.index, status="cancelled")
                    job.status = JOB_CANCELLED
                    job.emit("job_cancelled", id=job.id)
                    return
                state.status = "success"
                job.emit("step_finished", step=state.index, status="success")
            except asyncio.CancelledError:
                state.status = "failed"
                job.status = JOB_CANCELLED
                job.emit("job_cancelled", id=job.id)
                raise
            except SetupError as exc:
                if exc.code == SetupErrorCode.CANCELLED:
                    # 下载/安装中途的取消要落到 CANCELLED 终态，
                    # 不能当普通失败处理（更不能继续后续步骤）。
                    state.status = "cancelled"
                    state.error_code = exc.code
                    state.error_message = exc.message
                    job.status = JOB_CANCELLED
                    job.emit("step_finished", step=state.index, status="cancelled")
                    job.emit("job_cancelled", id=job.id)
                    return
                state.status = "failed"
                state.error_code = exc.code
                state.error_message = exc.message
                job.error_code = job.error_code or exc.code
                job.error_message = job.error_message or exc.message
                job.emit("step_failed", step=state.index, code=exc.code, message=exc.message)
                if job.profile.split(":")[-1] == "bootstrap" and state.kind in {"comfyui", "python_runtime", "requirements"}:
                    break
            except Exception as exc:  # pragma: no cover - defensive
                state.status = "failed"
                state.error_code = SetupErrorCode.INTERNAL
                state.error_message = _sanitize_error_text(str(exc))
                job.error_code = SetupErrorCode.INTERNAL
                job.error_message = job.error_message or state.error_message
                job.emit("step_failed", step=state.index, code=SetupErrorCode.INTERNAL, message=state.error_message)
                if job.profile.split(":")[-1] == "bootstrap" and state.kind in {"comfyui", "python_runtime", "requirements"}:
                    break
        if job.status == JOB_RUNNING:
            if job.error_code:
                job.status = JOB_FAILED
                job.emit("job_finished", status=JOB_FAILED)
            else:
                job.status = JOB_SUCCESS
                job.emit("job_finished", status=JOB_SUCCESS)

    async def cancel_job(self, job: SetupJob) -> None:
        job.cancel_requested.set()

    async def rollback_job(self, job: SetupJob) -> None:
        job.status = JOB_ROLLING_BACK
        job.emit("rollback_started", id=job.id)
        failures: list[str] = []
        for entry in reversed(job.rollback_entries):
            try:
                await asyncio.to_thread(self._restore_entry, entry)
            except OSError as exc:
                failures.append(str(entry.target))
                # 不把绝对路径写进事件流：只带文件名 + 无路径的错误原因
                job.emit("rollback_item_failed", target=entry.target.name, message=f"恢复文件失败: {exc.strerror or '权限不足'}")
        if failures:
            job.status = JOB_FAILED
            job.error_code = SetupErrorCode.ROLLBACK_FAILED
            job.error_message = f"回滚失败 {len(failures)} 项"
            job.emit("rollback_finished", status=JOB_FAILED)
            return
        job.status = JOB_ROLLED_BACK
        job.emit("rollback_finished", status=JOB_ROLLED_BACK)

    # ------------------------------------------------------------- steps

    async def _run_step(self, job: SetupJob, state: StepState, plan_step) -> None:
        if plan_step.kind == "models":
            await self._run_models(job, state, plan_step)
        elif plan_step.kind == "nodes":
            await self._run_nodes(job, state, plan_step)
        elif plan_step.kind == "bridge":
            await self._run_bridge(job, state, plan_step)
        elif plan_step.kind == "pip":
            await self._run_pip(job, state, plan_step)
        elif plan_step.kind == "comfyui":
            await self._run_comfyui(job, state)
        elif plan_step.kind == "python_runtime":
            await self._run_python_runtime(job, state)
        elif plan_step.kind == "requirements":
            await self._run_requirements(job, state)
        elif plan_step.kind == "manual_resolve":
            await self._run_manual_resolve(job, state)
        else:  # pragma: no cover
            raise SetupError(SetupErrorCode.UNKNOWN, f"未知步骤类型: {plan_step.kind}")

    async def _run_models(self, job: SetupJob, state: StepState, plan_step) -> None:
        state.items_total = len(plan_step.items)
        for item in plan_step.items:
            if job.cancel_requested.is_set():
                return
            spec: ModelSpec = item.spec  # type: ignore[assignment]
            job.emit("item_started", step=state.index, kind="model", id=spec.id)
            await self._download_model(job, spec)
            state.items_done += 1
            job.emit("item_finished", step=state.index, kind="model", id=spec.id)

    async def _run_nodes(self, job: SetupJob, state: StepState, plan_step) -> None:
        state.items_total = len(plan_step.items)
        for item in plan_step.items:
            if job.cancel_requested.is_set():
                return
            node: NodeSpec = item.spec  # type: ignore[assignment]
            job.emit("item_started", step=state.index, kind="node", id=node.id)
            await self._install_node(job, node)
            state.items_done += 1
            job.emit("item_finished", step=state.index, kind="node", id=node.id)

    async def _run_bridge(self, job: SetupJob, state: StepState, plan_step) -> None:
        custom_nodes = job.root / "custom_nodes"
        custom_nodes.mkdir(parents=True, exist_ok=True)
        target = custom_nodes / self.manifest.bridge.dest_folder
        self._snapshot(job, target)
        try:
            await asyncio.to_thread(seed_bridge_source, custom_nodes, self.manifest.bridge.dest_folder, self.manifest.bridge.source, True)
        except BridgeSourceError as exc:
            raise SetupError(SetupErrorCode.CONFIG_INVALID, str(exc)) from exc
        token = await self._ensure_bridge_token()
        config = {
            **self.manifest.bridge.config_defaults,
            "token": token,
            "allowed_hosts": list(self.manifest.bridge.allowed_hosts),
            "allow_local_requests_without_token": False,
        }
        await asyncio.to_thread(self._write_json, target / "config.json", config)
        job.emit("bridge_installed", version=self.manifest.bridge.version)

    async def _run_pip(self, job: SetupJob, state: StepState, plan_step) -> None:
        packages = list(plan_step.pip_packages)
        if not packages:
            return
        state.items_total = len(packages)
        runner = await self._python_runner_for(job)
        for package in packages:
            job.emit("pip_started", step=state.index, package=package)
            await self._pip_install(job, runner, [package], label=package)
            state.items_done += 1

    # ------------------------------------------------------------- runtime bootstrap

    def _candidates(self, sources) -> list[Candidate]:
        allowed = self.manifest.bridge.allowed_hosts
        return self.network.candidates(
            [source for source in sources if source.host in allowed], self.preferred_hosts,
        )

    async def _try_candidates(
        self, job: SetupJob, candidates: list[Candidate], attempt, *, label: str, partial,
    ) -> None:
        """依次尝试「来源 × 线路」，断线续传、过慢换源，全部失败才报错。

        ``attempt(candidate, min_bps)`` 执行一次下载；``partial()`` 返回已落盘的
        可续传字节数，用来区分「中途断线」和「根本连不上」。
        """
        queue = [(candidate, True) for candidate in candidates]
        slow: list[tuple[float, Candidate]] = []
        last_error: SetupError | None = None
        while queue:
            candidate, guarded = queue.pop(0)
            min_bps = _SLOW_BPS if guarded and (queue or slow) else 0.0
            resumes = 0
            while True:
                self._probe_cancel_check(job)
                job.runtime_progress("download", f"正在下载 {label}（{candidate.label}）")
                before, started = partial(), time.monotonic()
                try:
                    await self._run_cancellable(job, attempt(candidate, min_bps))
                except _SlowSource as exc:
                    last_error = exc
                    slow.append((exc.speed_bps, candidate))
                    self.network.record(candidate.host, candidate.proxy, ok=True, speed_bps=exc.speed_bps)
                    job.runtime_progress("download", f"{candidate.label}速度过慢，正在换源")
                    break
                except asyncio.TimeoutError:
                    last_error = SetupError(
                        SetupErrorCode.NETWORK_UNREACHABLE, f"{label} 下载停滞（长时间无响应，来源 {candidate.label}）",
                    )
                except SetupError as exc:
                    if exc.code == SetupErrorCode.CANCELLED:
                        raise
                    last_error = exc
                else:
                    received = partial() - before
                    elapsed = time.monotonic() - started
                    if received >= _RESUME_MIN_BYTES and elapsed > 0:
                        self.network.record(candidate.host, candidate.proxy, ok=True, speed_bps=received / elapsed)
                    return
                if last_error.code != SetupErrorCode.NETWORK_UNREACHABLE:
                    break
                if partial() - before >= _RESUME_MIN_BYTES and resumes < _MAX_RESUMES:
                    resumes += 1
                    job.runtime_progress("download", f"{candidate.label}连接中断，正在续传")
                    await self._run_cancellable(job, asyncio.sleep(1))
                    continue
                self.network.record(candidate.host, candidate.proxy, ok=False)
                break
            if not queue and slow:
                best = max(slow, key=lambda item: item[0])[1]
                slow = []
                queue.append((best, False))
        if last_error is None:
            raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, f"{label} 无可用来源")
        if len(candidates) > 1:
            raise SetupError(
                last_error.code, f"{label} 下载失败，已尝试 {len(candidates)} 条线路。{last_error.message}",
            )
        raise last_error

    async def _run_cancellable(self, job: SetupJob, operation) -> Any:
        """等待下载的同时响应取消，不必等到下一个数据块。"""
        task = asyncio.ensure_future(operation)
        cancel_wait = asyncio.create_task(job.cancel_requested.wait())
        try:
            await asyncio.wait({task, cancel_wait}, return_when=asyncio.FIRST_COMPLETED)
            if not task.done():
                raise SetupError(SetupErrorCode.CANCELLED, "已取消")
            return await task
        finally:
            cancel_wait.cancel()
            task.cancel()
            await asyncio.gather(task, cancel_wait, return_exceptions=True)

    async def _download_archive(
        self, job: SetupJob, sources: list[ModelSource], candidates: list[Candidate], dest: Path, *,
        label: str, item_id: str, kind: str, timeout: aiohttp.ClientTimeout | None = None,
    ) -> None:
        def part_suffix(source) -> str:
            # 各来源的内容不保证逐字节相同，断点分开存放，避免拼接出损坏文件。
            index = sources.index(source)
            return ".part" if index == 0 else f".{index}.part"

        async def attempt(candidate: Candidate, min_bps: float) -> None:
            url = await self._resolve_url(candidate.source.url)
            await self._download_file(
                job, url, dest, timeout=timeout, item_id=item_id, kind=kind,
                part_suffix=part_suffix(candidate.source), proxy=candidate.proxy, min_bps=min_bps,
            )
            if dest.suffix == ".zip" and not await asyncio.to_thread(zipfile.is_zipfile, dest):
                # 失效的镜像常用 200 返回一张网页。
                dest.unlink(missing_ok=True)
                raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, f"{candidate.host} 返回的不是有效压缩包")

        def partial() -> int:
            if dest.exists():
                return dest.stat().st_size
            parts = (dest.with_name(dest.name + part_suffix(source)) for source in sources)
            return max((path.stat().st_size for path in parts if path.exists()), default=0)

        dest.unlink(missing_ok=True)
        await self._try_candidates(job, candidates, attempt, label=label, partial=partial)

    async def _download_runtime_file(self, job: SetupJob, sources, dest: Path, label: str) -> None:
        """Download a runtime component with a per-read timeout and cancellable waits."""
        sources = list(sources)
        idle = min(self.runtime_idle_timeout, _READ_IDLE_TIMEOUT)
        timeout = aiohttp.ClientTimeout(total=None, sock_connect=min(_CONNECT_TIMEOUT, idle), sock_read=idle)
        job.emit("item_started", kind="runtime", id=label)
        await self._download_archive(
            job, sources, self._candidates(sources), dest, label=label, item_id=label, kind="runtime", timeout=timeout,
        )
        job.emit("item_finished", kind="runtime", id=label)

    async def _run_comfyui(self, job: SetupJob, state: StepState) -> None:
        """从 GitHub 官方 zip 安装 ComfyUI 本体到 job.root。"""
        runtime = self.manifest.runtime
        if runtime is None or not runtime.comfyui_sources:
            raise SetupError(SetupErrorCode.CONFIG_INVALID, "清单未提供 ComfyUI 本体来源")
        if (job.root / "main.py").is_file():
            job.emit("runtime_skipped", component="comfyui", reason="已存在")
            return
        if job.work_dir is None:
            raise SetupError(SetupErrorCode.INTERNAL, "job 缺少工作目录")
        if job.root.exists() and any(job.root.iterdir()):
            raise SetupError(
                SetupErrorCode.ROOT_INVALID,
                "目标目录非空且不含 ComfyUI（main.py 缺失），请选择空目录",
            )
        staging = job.work_dir / "comfyui"
        staging.mkdir(parents=True, exist_ok=True)
        zip_path = staging / "ComfyUI-master.zip"
        await self._download_runtime_file(job, runtime.comfyui_sources, zip_path, "comfyui.zip")
        extracted = staging / "extract"
        if extracted.exists():
            await asyncio.to_thread(shutil.rmtree, extracted)
        await asyncio.to_thread(self._extract_zip_safe, zip_path, extracted)
        top = self._single_top_dir(extracted)
        await asyncio.to_thread(self._copytree_into, top, job.root)
        if not (job.root / "main.py").is_file():
            raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, "ComfyUI 压缩包缺少 main.py")
        job.emit("runtime_installed", component="comfyui")

    async def _run_python_runtime(self, job: SetupJob, state: StepState) -> None:
        """安装 python.org 官方 embeddable Python + pip（含国内镜像回退）。"""
        runtime = self.manifest.runtime
        embed = runtime.python_embed if runtime else None
        if embed is None or not embed.sources:
            raise SetupError(SetupErrorCode.CONFIG_INVALID, "清单未提供 Python 运行时来源")
        if job.work_dir is None:
            raise SetupError(SetupErrorCode.INTERNAL, "job 缺少工作目录")

        job.runtime_progress("probe_python", "正在检查已有 Python 和 pip")
        probe = resolve_python_executable(job.root, self.manifest.python)
        if probe.found and probe.executable:
            runner = self._runtime_python_runner(job, probe.executable, "检查已有 Python 和 pip")
            try:
                major, minor = await runner.probe_version()
                min_major, min_minor = self.manifest.python.min_version
                if (major, minor) >= (min_major, min_minor):
                    code, _out, _err = await runner.run("-m", "pip", "--version")
                    if code == 0:
                        python_dir = Path(probe.executable).parent
                        if (python_dir / _PYTHON_MARKER).is_file():
                            await asyncio.to_thread(self._link_embed_to_comfyui, python_dir, job.root)
                        job.emit("runtime_skipped", component="python", reason=f"检测到 Python {major}.{minor}")
                        return
            except SetupError as exc:
                if exc.code == SetupErrorCode.CANCELLED:
                    raise

        target_dir = job.root.parent / embed.install_dir
        staging = job.work_dir / "python"
        staging.mkdir(parents=True, exist_ok=True)
        python_path = target_dir / "python.exe"
        marker = target_dir / _PYTHON_MARKER
        if target_dir.exists() or target_dir.is_symlink():
            owned = (
                not target_dir.is_symlink() and not marker.is_symlink() and marker.is_file()
                and marker.stat().st_size == len(embed.version)
                and marker.read_text(encoding="ascii") == embed.version
                and python_path.is_file() and not python_path.is_symlink()
            )
            if not owned:
                raise SetupError(
                    SetupErrorCode.ROOT_INVALID,
                    f"{embed.install_dir} 已存在，但没有验证通过的 Python 和 pip。请选择新的安装位置或检查现有目录。",
                )
            job.runtime_progress("resume_python", "继续初始化已解压的 Python")
        else:
            zip_path = staging / f"python-{embed.version}-embed.zip"
            await self._download_runtime_file(job, embed.sources, zip_path, "python_embed.zip")
            extracted = target_dir.with_name(f".winefox-python-{secrets.token_hex(8)}")
            await self._runtime_files(job, "正在解压 Python 运行时", lambda progress: self._extract_zip_safe(
                zip_path, extracted, progress=progress,
            ))
            await self._runtime_files(job, "正在配置 Python 环境", lambda _progress: self._enable_embed_site(
                extracted, embed.version,
            ))
            with (extracted / _PYTHON_MARKER).open("x", encoding="ascii") as ownership:
                ownership.write(embed.version)
            self._probe_cancel_check(job)
            if target_dir.exists() or target_dir.is_symlink():
                raise SetupError(SetupErrorCode.ROOT_INVALID, f"{embed.install_dir} 已出现，请重新选择安装位置。")
            # pip's Windows launchers embed this interpreter's absolute path.
            await asyncio.to_thread(extracted.rename, target_dir)
        await asyncio.to_thread(self._link_embed_to_comfyui, target_dir, job.root)
        python_exe = str(python_path)
        get_pip = staging / "get-pip.py"
        pip_sources = [
            ModelSource(host=urlsplit(url).hostname or "", url=url)
            for url in (embed.get_pip_url, *embed.get_pip_mirrors) if url
        ]
        if self._candidates(pip_sources):
            await self._download_runtime_file(job, pip_sources, get_pip, "get-pip.py")

            async def bootstrap(index_url: str, proxy: str, label: str) -> None:
                runner = self._runtime_python_runner(job, python_exe, label)
                code, out, err = await runner.run(
                    str(get_pip), "--no-warn-script-location", "--index-url", index_url,
                    env=_pip_environment(proxy),
                )
                if code != 0:
                    raise SetupError(
                        SetupErrorCode.PIP_FAILED,
                        f"{label}失败，退出码 {code}。{_sanitize_error_text((err or out).strip())[-200:]}",
                    )

            await self._try_pip_indexes(job, runtime.pip_index_urls, "pip", bootstrap)
            # 镜像上的 get-pip.py 可能固定在几年前的版本，旧 pip 装不了部分新包，也没有下载进度。
            try:
                await self._pip_install(
                    job, self._runtime_python_runner(job, python_exe, "升级 pip"), ["--upgrade", "pip"], label="新版 pip",
                )
            except SetupError as exc:
                if exc.code == SetupErrorCode.CANCELLED:
                    raise
                job.runtime_progress("pip", "pip 升级失败，继续使用当前版本")
        job.runtime_progress("verify_pip", "正在验证 Python 和 pip")
        runner = self._runtime_python_runner(job, python_exe, "验证 pip")
        code, _out, _err = await runner.run("-m", "pip", "--version")
        if code != 0:
            raise SetupError(SetupErrorCode.PIP_FAILED, "pip 引导后仍不可用")
        job.emit("runtime_installed", component="python", version=embed.version)

    def _runtime_python_runner(self, job: SetupJob, executable: str, label: str) -> PythonRunner:
        return PythonRunner(
            executable, timeout=None, idle_timeout=self.runtime_idle_timeout,
            label=label, cancelled=job.cancel_requested,
            on_output=lambda line: job.runtime_progress("python_output", f"{label} · {line}", output=line),
        )

    async def _runtime_files(self, job: SetupJob, label: str, operation) -> None:
        job.runtime_progress("files", label)
        stop = threading.Event()
        last_progress = time.monotonic()

        def progress():
            nonlocal last_progress
            if stop.is_set():
                raise SetupError(SetupErrorCode.CANCELLED, "已取消")
            last_progress = time.monotonic()

        task = asyncio.create_task(asyncio.to_thread(operation, progress))
        try:
            await _wait_with_progress(
                task, cancelled=job.cancel_requested, idle_timeout=self.runtime_idle_timeout,
                last_progress=lambda: last_progress,
                label=f"{label}停滞（{self.runtime_idle_timeout:g} 秒无磁盘进展）", code=SetupErrorCode.INTERNAL,
            )
        finally:
            stop.set()
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    @staticmethod
    def _copytree_into(src: Path, dest: Path) -> None:
        shutil.copytree(str(src), str(dest), dirs_exist_ok=True)

    @staticmethod
    def _enable_embed_site(target_dir: Path, version: str) -> None:
        """取消 python3xx._pth 中 import site 的注释，启用 site-packages。"""
        major_minor = "".join(version.split(".")[:2])
        pth = target_dir / f"python{major_minor}._pth"
        if not pth.is_file():
            candidates = list(target_dir.glob("python*._pth"))
            if not candidates:
                return
            pth = candidates[0]
        content = pth.read_text(encoding="utf-8", errors="replace")
        if "#import site" in content:
            pth.write_text(content.replace("#import site", "import site"), encoding="utf-8")

    @staticmethod
    def _link_embed_to_comfyui(python_dir: Path, root: Path) -> None:
        """带 ._pth 的嵌入式 Python 不会把脚本目录加入 sys.path，ComfyUI 会找不到自己的模块。

        与官方便携包相同，在 ._pth 首行写入 ComfyUI 的相对路径。
        """
        entry = os.path.relpath(root, python_dir).replace("\\", "/")
        for pth in python_dir.glob("python*._pth"):
            lines = pth.read_text(encoding="utf-8", errors="replace").splitlines()
            if entry not in (line.strip() for line in lines):
                pth.write_text("\n".join([entry, *lines]) + "\n", encoding="utf-8")

    async def _run_requirements(self, job: SetupJob, state: StepState) -> None:
        """安装 PyTorch 与 ComfyUI 依赖：GPU 检测选官方 wheel 线，pip 走镜像。"""
        runner = await self._python_runner_for(job)
        runtime = self.manifest.runtime
        if runtime is None:
            raise SetupError(SetupErrorCode.CONFIG_INVALID, "清单未提供运行时配置")

        cuda = await self._detect_cuda(job)
        if cuda:
            index = runtime.torch_index_by_cuda.get(cuda)
            if not index:
                known = sorted(runtime.torch_index_by_cuda, key=float, reverse=True)
                for candidate in known:
                    if float(candidate) <= float(cuda):
                        index = runtime.torch_index_by_cuda[candidate]
                        break
            label = f"CUDA {cuda}"
            if not index:
                # 驱动太旧，没有匹配的 CUDA 版本；装 CPU 版好过什么都不装。
                job.runtime_progress("gpu", f"显卡驱动仅支持 CUDA {cuda}，版本过旧，将安装 CPU 版 PyTorch")
                cuda = None
        if not cuda:
            index = runtime.torch_cpu_index
            label = "CPU"
        job.emit("gpu_detected", cuda=cuda or "", torch_index=label)

        if index and runtime.torch_packages:
            packages = list(runtime.torch_packages)
            if cuda and await self._has_cpu_torch(runner):
                # pip 认为 CPU 版已满足要求，不强制就不会换成 CUDA 版。
                packages = ["--force-reinstall", *packages]

            async def install_torch(index_url: str, proxy: str, _label: str) -> None:
                await runner.pip_install(packages, index_url=index_url, proxy=proxy)

            await self._try_pip_indexes(job, self._torch_indexes(index), "PyTorch", install_torch)

        requirements = job.root / "requirements.txt"
        if requirements.is_file():
            await self._pip_install(job, runner, [], requirements=requirements, label="ComfyUI 依赖")
        await asyncio.to_thread(self._write_launcher, job, runner.executable, cpu=not cuda)
        job.emit("runtime_installed", component="requirements", torch=label)

    async def _has_cpu_torch(self, runner: PythonRunner) -> bool:
        code, out, _err = await runner.run("-c", "from importlib.metadata import version; print(version('torch'))")
        return code == 0 and "+cu" not in out

    def _torch_indexes(self, official: str) -> list[str]:
        channel = official.rstrip("/").rsplit("/", 1)[-1]
        return [official, *(f"{mirror.rstrip('/')}/{channel}" for mirror in self.manifest.runtime.torch_index_mirrors)]

    async def _try_pip_indexes(self, job: SetupJob, index_urls, label: str, install) -> None:
        """按选路结果依次尝试 pip 索引；与网络无关的失败不重复尝试。"""
        sources = [ModelSource(host=urlsplit(url).hostname or "", url=url) for url in index_urls]
        last_error: SetupError | None = None
        for candidate in self.network.candidates(sources, self.preferred_hosts):
            self._probe_cancel_check(job)
            message = f"正在安装 {label}（{candidate.label}）"
            job.runtime_progress("pip", message)
            try:
                await install(candidate.source.url, candidate.proxy, message)
                return
            except SetupError as exc:
                if exc.code == SetupErrorCode.CANCELLED or not _PIP_NETWORK_ERROR.search(exc.message):
                    raise
                last_error = exc
                self.network.record(candidate.host, candidate.proxy, ok=False)
        raise last_error or SetupError(SetupErrorCode.CONFIG_INVALID, "清单未提供 pip 镜像")

    async def _pip_install(
        self, job: SetupJob, runner: PythonRunner, packages: list[str], *, requirements: Path | None = None, label: str,
    ) -> None:
        runtime = self.manifest.runtime
        if runtime is None or not runtime.pip_index_urls:
            await runner.pip_install(packages, requirements=requirements)
            return

        async def install(index_url: str, proxy: str, _label: str) -> None:
            await runner.pip_install(packages, requirements=requirements, index_url=index_url, proxy=proxy)

        await self._try_pip_indexes(job, runtime.pip_index_urls, label, install)

    def _write_launcher(self, job: SetupJob, python_exe: str, *, cpu: bool) -> None:
        """从零装机后没有现成的启动方式，在 ComfyUI 旁边放一个启动脚本。"""
        base = job.root.parent
        launcher = base / "启动 ComfyUI.bat"
        python = Path(python_exe)
        if launcher.exists() or job.profile.split(":")[-1] != "bootstrap" or not python.is_relative_to(base):
            return
        self._snapshot(job, launcher)
        lines = [
            "@echo off",
            "chcp 65001 >nul",
            'cd /d "%~dp0"',
            f'"{python.relative_to(base)}" -s "{job.root.name}\\main.py" --windows-standalone-build{" --cpu" if cpu else ""}',
            "pause",
            "",
        ]
        launcher.write_bytes("\r\n".join(lines).encode("utf-8"))

    async def _detect_cuda(self, job: SetupJob) -> str | None:
        """nvidia-smi 探测驱动支持的 CUDA 版本（如 "12.8"）。"""
        try:
            proc = await asyncio.create_subprocess_exec(
                "nvidia-smi",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                **({"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}),
            )
        except OSError:
            return None
        try:
            stdout, _stderr = await asyncio.wait_for(proc.communicate(), 10.0)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            return None
        return _parse_cuda_version(stdout.decode("utf-8", "replace"))

    async def _run_manual_resolve(self, job: SetupJob, state: StepState) -> None:
        """对清单里“需手动放置”的文件做 Civitai 自动解析下载（尽力而为）。

        以文件名主干在 Civitai 搜索，名字能对上的首个结果视为命中；找不到
        或下载失败不阻塞安装——保持“需手动”状态并在事件里说明原因。
        """
        from civitai_api import CivitaiClient

        # 形如「PVC / 3d_style」的条目是一组文件的说明，目标是目录，不能自动下载。
        pending = [
            mf for mf in self.manifest.manual_files
            if Path(mf.dest).name == mf.name and not (job.root / mf.dest).is_file()
        ]
        if not pending:
            job.emit("runtime_skipped", component="manual", reason="无缺失文件")
            return
        state.items_total = len(pending)
        api_token = ""
        try:
            if self.secret_store is not None:
                api_token = str(self.secret_store.get_secret("civitai_api_token") or "")
        except Exception:
            api_token = ""
        client = CivitaiClient(api_token=api_token, proxy=self.network.proxy, timeout=45)
        for mf in pending:
            if job.cancel_requested.is_set():
                return
            stem = Path(mf.name).stem
            job.emit("item_started", step=state.index, kind="manual", id=stem)
            try:
                results = await client.search_loras(
                    query=stem,
                    limit=20,
                    base_models=["Illustrious", "Illustrious-XL", "Anima", "SDXL 1.0", "Pony", "SD 1.5"],
                )
            except Exception as exc:
                job.emit("item_finished", step=state.index, kind="manual", id=stem, note=f"搜索失败: {str(exc)[:120]}")
                continue
            target = self._match_manual_result(stem, results)
            if target is None:
                job.emit("item_finished", step=state.index, kind="manual", id=stem, note="未找到名字匹配的结果")
                continue
            try:
                summary = await client.resolve_model(
                    f"https://civitai.com/models/{target['model_id']}?modelVersionId={target['version_id']}"
                )
                dest = safe_comfyui_path(job.root, mf.dest)
                if job.work_dir is not None:
                    staging = job.work_dir / "manual" / stem
                    staging.mkdir(parents=True, exist_ok=True)
                    tmp = staging / mf.name
                    await client.download_file(summary["download_url"], tmp)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    self._snapshot(job, dest)
                    await asyncio.to_thread(shutil.move, str(tmp), str(dest))
                    job.emit("item_finished", step=state.index, kind="manual", id=stem, note=f"已自动下载: {target.get('name', '')[:60]}")
                    state.items_done += 1
            except Exception as exc:
                job.emit("item_finished", step=state.index, kind="manual", id=stem, note=f"下载失败: {str(exc)[:120]}")

    @staticmethod
    def _match_manual_result(stem: str, results) -> dict | None:
        def key(value: str) -> str:
            return re.sub(r"[^0-9a-zŀ-ɏ぀-ヿ㐀-鿿]+", "", str(value or "").lower())

        stem_key = key(stem)
        if not stem_key:
            return None
        for item in results or []:
            if not isinstance(item, dict):
                continue
            name_key = key(item.get("name") or "")
            if not name_key:
                continue
            if stem_key in name_key or name_key in stem_key:
                return item
        return None

    # ------------------------------------------------------------- python

    async def _python_runner_for(self, job: SetupJob) -> PythonRunner:
        probe = resolve_python_executable(job.root, self.manifest.python)
        if not probe.found or not probe.executable:
            raise SetupError(
                SetupErrorCode.PYTHON_NOT_FOUND,
                probe.error_message or "未找到 Python，无法安装依赖",
            )
        runner = PythonRunner(
            probe.executable, timeout=None, idle_timeout=self.pip_idle_timeout, cancelled=job.cancel_requested,
            on_output=_PipOutput(job),
        )
        min_major, min_minor = self.manifest.python.min_version
        try:
            major, minor = await runner.probe_version()
        except SetupError as exc:
            raise exc
        if (major, minor) < (min_major, min_minor):
            raise SetupError(
                SetupErrorCode.PYTHON_UNSUPPORTED,
                f"Python {major}.{minor} 低于最低要求 {min_major}.{min_minor}",
            )
        runner.raw_progress = await runner.supports_raw_progress()
        return runner

    # ------------------------------------------------------------- models

    async def _download_model(self, job: SetupJob, model: ModelSpec) -> None:
        target = safe_comfyui_path(job.root, model.dest)
        target.parent.mkdir(parents=True, exist_ok=True)
        part = target.with_name(target.name + ".part")
        prog = part.with_name(part.name + ".prog")

        async def attempt(candidate: Candidate, min_bps: float) -> None:
            url = await self._resolve_url(candidate.source.url)
            # 网络错误/取消：保留 .part/.prog 断点，重试或换源时续传。
            await self._download_to_part(job, url, part, model, proxy=candidate.proxy, min_bps=min_bps)
            try:
                await asyncio.to_thread(self._verify_part, part, model)
            except SetupError:
                # 校验失败说明已有数据不可信：清除断点后换源重下。
                for stale in (part, prog):
                    try:
                        stale.unlink(missing_ok=True)
                    except OSError:
                        pass
                raise

        await self._try_candidates(
            job, self._candidates(model.sources), attempt,
            label=model.name, partial=lambda: self._partial_bytes(part, prog),
        )
        self._snapshot(job, target)
        await asyncio.to_thread(os.replace, part, target)

    def _partial_bytes(self, part: Path, prog: Path) -> int:
        saved = self._load_prog(prog)
        if saved is not None:
            return saved["prefix"] + sum(int(value) for value in saved.get("done") or ())
        return part.stat().st_size if part.exists() else 0

    async def _resolve_url(self, url: str) -> str:
        if self._url_rewriter is None:
            return url
        result = self._url_rewriter(url)
        if asyncio.iscoroutine(result):
            return await result
        return result

    async def _download_to_part(
        self, job: SetupJob, url: str, part: Path, model: ModelSpec, *, proxy: str = "", min_bps: float = 0.0,
    ) -> None:
        route = {"proxy": proxy} if proxy else {}
        guard = _SlowGuard(min_bps)
        prog = part.with_name(part.name + ".prog")
        saved_prog = self._load_prog(prog)

        if saved_prog is not None:
            # 上次多连接下载中断：按原分片计划继续。
            self._probe_cancel_check(job)
            final_url = await self._resolve_final_url(job, url, route)
            await self._download_multiconn(job, final_url, part, prog, model, saved_prog, route=route, guard=guard)
            return

        # 单连接前缀是可信的（追加写）；据此探测总量与 Range 支持。
        resume_from = part.stat().st_size if part.exists() else 0
        final_url, status, total = await self._probe_download(job, url, resume_from, route)
        if status == 416:
            # 前缀已是完整文件（服务器确认无剩余字节）。
            if part.exists() and part.stat().st_size > 0:
                return
            raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, "服务器拒绝续传 (416)")
        if status == 200:
            resume_from = 0
        remaining = (total - resume_from) if total else None
        if total and remaining is not None and remaining >= _MULTICONN_THRESHOLD and status == 206:
            await self._download_multiconn(
                job, final_url, part, prog, model,
                {"total": total, "prefix": resume_from, "slices": None, "done": None},
                route=route, guard=guard,
            )
            return

        tracker = _SpeedTracker(job, model.id, total=total, offset=resume_from)
        resp_headers = {"Range": f"bytes={resume_from}-"} if resume_from else {}
        try:
            async with self._session_for().get(final_url, headers=resp_headers, allow_redirects=False, ssl=True, **route) as resp:
                if resp.status not in (200, 206):
                    body = (await resp.read()).decode("utf-8", "replace")[:200]
                    raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, f"下载失败 HTTP {resp.status} {body.strip()}")
                mode = "ab" if (resp.status == 206 and resume_from) else "wb"
                with open(part, mode) as fh:
                    async for chunk in resp.content.iter_chunked(_CHUNK):
                        if job.cancel_requested.is_set():
                            raise SetupError(SetupErrorCode.CANCELLED, "已取消")
                        fh.write(chunk)
                        tracker.add(len(chunk))
                        tracker.emit()
                        guard.add(len(chunk), tracker.remaining)
            tracker.emit_final()  # 终态：确保 UI 收到 100% 收口
        except aiohttp.ClientError as exc:
            raise SetupError(SetupErrorCode.NETWORK_UNREACHABLE, f"网络错误: {exc}") from exc

    @staticmethod
    def _probe_cancel_check(job: SetupJob) -> None:
        if job.cancel_requested.is_set():
            raise SetupError(SetupErrorCode.CANCELLED, "已取消")

    async def _resolve_final_url(self, job: SetupJob, url: str, route: dict[str, str]) -> str:
        """跟随重定向拿到最终下载地址（分片请求不再各自处理重定向）。"""
        current = url
        hops = 0
        while True:
            self._probe_cancel_check(job)
            try:
                async with self._session_for().get(
                    current, headers={"Range": "bytes=0-0"}, allow_redirects=False, ssl=True, **route
                ) as resp:
                    if resp.status in (301, 302, 303, 307, 308):
                        location = resp.headers.get("Location")
                        if not location:
                            raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, "重定向缺少 Location")
                        hops += 1
                        if hops > MAX_REDIRECTS:
                            raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, "重定向次数过多")
                        current = self._validate_redirect(current, location)
                        continue
                    return current
            except aiohttp.ClientError as exc:
                raise SetupError(SetupErrorCode.NETWORK_UNREACHABLE, f"网络错误: {exc}") from exc

    async def _probe_download(
        self, job: SetupJob, url: str, resume_from: int, route: dict[str, str],
    ) -> tuple[str, int, int | None]:
        """以最小流量探测：最终地址、响应码（200/206/416）与总大小。"""
        current = url
        hops = 0
        while True:
            self._probe_cancel_check(job)
            headers = {"Range": f"bytes={resume_from}-"} if resume_from else {"Range": "bytes=0-0"}
            try:
                resp = await self._session_for().get(
                    current, headers=headers, allow_redirects=False, ssl=True, **route,
                )
            except aiohttp.ClientError as exc:
                raise SetupError(SetupErrorCode.NETWORK_UNREACHABLE, f"网络错误: {exc}") from exc
            if resp.status in (301, 302, 303, 307, 308):
                location = resp.headers.get("Location")
                resp.release()
                if not location:
                    raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, "重定向缺少 Location")
                hops += 1
                if hops > MAX_REDIRECTS:
                    raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, "重定向次数过多")
                current = self._validate_redirect(current, location)
                continue
            total: int | None = None
            if resp.status in (200, 206):
                tail = resp.headers.get("Content-Range", "").rpartition("/")[2]
                if tail.isdigit():
                    total = int(tail)
                elif resp.status == 200:
                    length = resp.headers.get("Content-Length", "")
                    if length.isdigit():
                        total = int(length) or None
                elif resp.status == 206:
                    # 续传确认但没有总长：按无总量单连接处理。
                    total = None
            resp.release()
            return current, resp.status, total

    @staticmethod
    def _load_prog(prog: Path) -> dict | None:
        try:
            saved = json.loads(prog.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(saved, dict):
            return None
        if not (isinstance(saved.get("total"), int) and saved["total"] > 0):
            return None
        if not (isinstance(saved.get("prefix"), int) and 0 <= saved["prefix"] < saved["total"]):
            return None
        slices = saved.get("slices")
        done = saved.get("done")
        if slices is not None:
            if not (isinstance(slices, list) and isinstance(done, list) and len(slices) == len(done)):
                return None
        return saved

    async def _download_multiconn(
        self,
        job: SetupJob,
        url: str,
        part: Path,
        prog: Path,
        model: ModelSpec,
        plan: dict,
        *,
        route: dict[str, str],
        guard: _SlowGuard,
    ) -> None:
        total: int = plan["total"]
        completed_prefix: int = plan["prefix"]
        if plan.get("slices") is None:
            remaining = total - completed_prefix
            slice_size = (remaining + _MULTICONN_SLICES - 1) // _MULTICONN_SLICES
            slices = [
                (completed_prefix + i * slice_size, min(total - 1, completed_prefix + (i + 1) * slice_size - 1))
                for i in range(_MULTICONN_SLICES)
                if completed_prefix + i * slice_size < total
            ]
            slice_done = [0] * len(slices)
        else:
            slices = [(int(s[0]), int(s[1])) for s in plan["slices"]]
            slice_done = [
                max(0, min(int(d), s[1] - s[0] + 1)) for d, s in zip(plan["done"], slices)
            ]

        def _persist() -> None:
            try:
                prog.write_text(
                    json.dumps(
                        {"total": total, "prefix": completed_prefix, "slices": [list(s) for s in slices], "done": slice_done}
                    ),
                    encoding="utf-8",
                )
            except OSError:
                pass

        await asyncio.to_thread(self._preallocate, part, total, completed_prefix)
        _persist()

        tracker = _SpeedTracker(job, model.id, total=total, offset=completed_prefix + sum(slice_done))
        lock = asyncio.Lock()
        last_persist = time.monotonic()

        async def fetch_slice(index: int) -> None:
            nonlocal last_persist
            start, end = slices[index]
            pos = start + slice_done[index]
            if pos > end:
                return
            req_headers = {"Range": f"bytes={pos}-{end}"}
            try:
                async with self._session_for().get(
                    url, headers=req_headers, allow_redirects=False, ssl=True, **route,
                ) as resp:
                    if resp.status != 206:
                        body = (await resp.read()).decode("utf-8", "replace")[:160]
                        raise SetupError(
                            SetupErrorCode.DOWNLOAD_FAILED,
                            f"分片 {index} 下载失败 HTTP {resp.status} {body.strip()}",
                        )
                    with open(part, "r+b") as fh:
                        fh.seek(pos)
                        async for chunk in resp.content.iter_chunked(_CHUNK):
                            if job.cancel_requested.is_set():
                                raise SetupError(SetupErrorCode.CANCELLED, "已取消")
                            fh.write(chunk)
                            slice_done[index] += len(chunk)
                            async with lock:
                                tracker.add(len(chunk))
                                tracker.emit()
                                now = time.monotonic()
                                if now - last_persist >= 3.0:
                                    last_persist = now
                                    _persist()
                            guard.add(len(chunk), tracker.remaining)
            except aiohttp.ClientError as exc:
                raise SetupError(SetupErrorCode.NETWORK_UNREACHABLE, f"分片 {index} 网络错误: {exc}") from exc

        tasks = [asyncio.create_task(fetch_slice(i)) for i in range(len(slices))]
        try:
            await asyncio.gather(*tasks)
        except BaseException:
            # 先停掉其余分片再保存断点：否则它们会和换源后的下载同时写同一个文件。
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            _persist()  # 保留进度：下次重试从分片断点继续
            raise
        _persist()
        tracker.emit_final()  # 终态：确保 UI 收到 100% 收口
        try:
            prog.unlink(missing_ok=True)
        except OSError:
            pass
        if part.stat().st_size != total:
            raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, f"下载大小异常: {part.stat().st_size}/{total}")

    @staticmethod
    def _preallocate(part: Path, total: int, prefix: int) -> None:
        if part.exists() and part.stat().st_size == total:
            return
        if not part.exists() or part.stat().st_size < prefix:
            # 无可信前缀：建一个 total 大小的稀疏文件。
            with open(part, "wb") as fh:
                fh.truncate(total)
            return
        with open(part, "r+b") as fh:
            fh.truncate(total)

    def _validate_redirect(self, base: str, location: str) -> str:
        next_url = urljoin(base, location)
        parts = urlsplit(next_url)
        if parts.scheme != "https":
            raise SetupError(SetupErrorCode.SOURCE_UNTRUSTED, "重定向到非 HTTPS 地址被拒绝")
        host = (parts.hostname or "").lower()
        if host not in self.manifest.bridge.allowed_hosts and not host.endswith(self.manifest.redirect_host_suffixes):
            raise SetupError(SetupErrorCode.SOURCE_UNTRUSTED, f"重定向到未授权主机 {host} 被拒绝")
        return next_url

    def _verify_part(self, part: Path, model: ModelSpec) -> None:
        try:
            verify_model_file(part, model.kind, model.min_gb if model.min_gb else None)
        except Exception as exc:
            raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, f"结构校验失败: {exc}") from exc
        if model.sha256:
            actual = sha256_of(part)
            if actual.lower() != model.sha256.lower():
                raise SetupError(SetupErrorCode.HASH_MISMATCH, f"SHA-256 不匹配 (期望 {model.sha256})")

    # ------------------------------------------------------------- nodes

    async def _install_node(self, job: SetupJob, node: NodeSpec) -> None:
        if job.work_dir is None:
            raise SetupError(SetupErrorCode.INTERNAL, "job 缺少工作目录")
        staging = job.work_dir / "nodes" / node.id
        staging.mkdir(parents=True, exist_ok=True)
        zip_path = staging / f"{node.repo_name}-{node.ref[:8]}.zip"
        # 地址来自固定到提交 SHA 的清单，GitHub 官方源不可用时回退到镜像。
        runtime = self.manifest.runtime
        urls = [node.archive_url, *(
            f"{prefix}{node.archive_url}" for prefix in (runtime.github_mirror_prefixes if runtime else ())
        )]
        sources = [ModelSource(host=urlsplit(url).hostname or "", url=url) for url in urls]
        await self._download_archive(
            job, sources, self.network.candidates(sources, self.preferred_hosts), zip_path,
            label=node.name, item_id=node.id, kind="node",
        )
        extracted = staging / "extract"
        if extracted.exists():
            await asyncio.to_thread(shutil.rmtree, extracted)
        await asyncio.to_thread(self._extract_zip_safe, zip_path, extracted)
        top = self._single_top_dir(extracted)
        target = job.root / "custom_nodes" / node.name
        self._snapshot(job, target)
        tmp = target.with_name(target.name + ".tmp")
        if tmp.exists():
            await asyncio.to_thread(shutil.rmtree, tmp)
        await asyncio.to_thread(shutil.move, str(top), str(tmp))
        if target.exists():
            await asyncio.to_thread(shutil.rmtree, target)
        await asyncio.to_thread(os.replace, tmp, target)
        if not verify_node_dir(target):
            await asyncio.to_thread(shutil.rmtree, target)
            raise SetupError(SetupErrorCode.NODE_CONFLICT, f"节点 {node.name} 缺少 __init__.py")
        if node.install_requirements:
            req = target / "requirements.txt"
            if req.exists():
                cleaned = await asyncio.to_thread(self._gitless_requirements, req)
                if cleaned:
                    runner = await self._python_runner_for(job)
                    await self._pip_install(job, runner, [], requirements=cleaned, label=f"{node.name} 依赖")
        job.emit("node_installed", id=node.id, ref=node.ref[:12])

    async def _download_file(
        self, job: SetupJob, url: str, dest: Path, *, timeout: aiohttp.ClientTimeout | None = None,
        item_id: str = "", kind: str = "node", part_suffix: str = ".part", proxy: str = "", min_bps: float = 0.0,
    ) -> None:
        dest.parent.mkdir(parents=True, exist_ok=True)
        part = dest.with_name(dest.name + part_suffix)
        resume_from = part.stat().st_size if part.exists() else 0
        current = url
        hops = 0
        headers = {"Range": f"bytes={resume_from}-"} if resume_from else {}
        request_options: dict[str, Any] = {"timeout": timeout} if timeout else {}
        if proxy:
            request_options["proxy"] = proxy
        guard = _SlowGuard(min_bps)
        resp = None
        while True:
            if job.cancel_requested.is_set():
                raise SetupError(SetupErrorCode.CANCELLED, "已取消")
            try:
                resp = await self._session_for().get(
                    current, headers=headers, allow_redirects=False, ssl=True, **request_options,
                )
            except asyncio.TimeoutError:
                raise
            except aiohttp.ClientError as exc:
                raise SetupError(
                    SetupErrorCode.NETWORK_UNREACHABLE, f"{item_id or dest.stem} 无法连接下载来源",
                ) from exc
            if resp.status in (301, 302, 303, 307, 308):
                location = resp.headers.get("Location")
                resp.release()
                if not location:
                    raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, "重定向缺少 Location")
                hops += 1
                if hops > MAX_REDIRECTS:
                    raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, "重定向次数过多")
                current = self._validate_redirect(current, location)
                continue
            break
        total: int | None = None
        if resp.status == 206:
            tail = resp.headers.get("Content-Range", "").rpartition("/")[2]
            if tail.isdigit():
                total = int(tail)
        elif resp.status == 200:
            resume_from = 0
            length = resp.headers.get("Content-Length", "")
            if length.isdigit():
                total = int(length) or None
        mode = "ab" if (resp.status == 206 and resume_from) else "wb"
        if resp.status not in (200, 206):
            resp.release()
            raise SetupError(SetupErrorCode.DOWNLOAD_FAILED, f"下载失败 HTTP {resp.status}")
        tracker = _SpeedTracker(job, item_id or dest.stem, total=total, offset=resume_from)
        try:
            with open(part, mode) as fh:
                async for chunk in resp.content.iter_chunked(_CHUNK):
                    if job.cancel_requested.is_set():
                        raise SetupError(SetupErrorCode.CANCELLED, "已取消")
                    fh.write(chunk)
                    tracker.add(len(chunk))
                    tracker.emit(kind=kind)
                    guard.add(len(chunk), tracker.remaining)
            tracker.emit_final(kind=kind)
        except asyncio.TimeoutError:
            raise
        except aiohttp.ClientError:
            raise SetupError(SetupErrorCode.NETWORK_UNREACHABLE, f"{item_id or dest.stem} 下载连接中断") from None
        finally:
            resp.release()
        await asyncio.to_thread(os.replace, part, dest)

    def _extract_zip_safe(self, zip_path: Path, dest: Path, *, progress=None) -> None:
        with zipfile.ZipFile(zip_path) as zf:
            for info in zf.infolist():
                if progress is not None:
                    progress()
                name = info.filename.replace("\\", "/")
                if name.startswith("/") or ":" in name:
                    raise SetupError(SetupErrorCode.ARCHIVE_UNSAFE, f"压缩包含非法路径: {info.filename!r}")
                parts = name.split("/")
                if any(p == ".." for p in parts):
                    raise SetupError(SetupErrorCode.ARCHIVE_UNSAFE, f"压缩包含路径逃逸: {info.filename!r}")
                target = dest.joinpath(*parts)
                target = target.resolve()
                if not target.is_relative_to(dest.resolve()):
                    raise SetupError(SetupErrorCode.ARCHIVE_UNSAFE, f"压缩包逃逸目标目录: {info.filename!r}")
                if info.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info) as src, open(target, "wb") as out:
                    if progress is None:
                        shutil.copyfileobj(src, out)
                    else:
                        while chunk := src.read(_CHUNK):
                            progress()
                            out.write(chunk)

    def _single_top_dir(self, extracted: Path) -> Path:
        if not extracted.exists():
            raise SetupError(SetupErrorCode.ARCHIVE_UNSAFE, "节点压缩包为空")
        entries = list(extracted.iterdir())
        if len(entries) == 1 and entries[0].is_dir():
            return entries[0]
        return extracted

    def _gitless_requirements(self, req: Path) -> Path | None:
        lines = req.read_text(encoding="utf-8", errors="replace").splitlines()
        kept = [ln for ln in lines if ln.strip() and not ln.lstrip().startswith("git+")]
        if len(kept) == len(lines):
            return req
        if not kept:
            return None
        out = req.with_name(req.name + ".winefox")
        out.write_text("\n".join(kept) + "\n", encoding="utf-8")
        return out

    # ------------------------------------------------------------- bridge

    async def _ensure_bridge_token(self) -> str:
        existing = self.secret_store.get_secret("comfyui_bridge_token") if self.secret_store else None
        if existing:
            return existing
        token = secrets.token_urlsafe(32)
        if self.secret_store is not None:
            await self.secret_store.put_secret("comfyui_bridge_token", token)
        return token

    # ------------------------------------------------------------- rollback

    def _snapshot(self, job: SetupJob, target: Path) -> None:
        if not target.exists() and not target.is_symlink():
            job.rollback_entries.append(RollbackEntry(target=target))
            return
        if job.work_dir is None:
            raise SetupError(SetupErrorCode.INTERNAL, "job 缺少工作目录")
        backup_dir = job.work_dir / "rollback" / f"{len(job.rollback_entries)}"
        backup_dir.mkdir(parents=True, exist_ok=True)
        backup = backup_dir / target.name
        if target.is_dir():
            shutil.copytree(target, backup)
        else:
            shutil.copy2(target, backup)
        job.rollback_entries.append(RollbackEntry(target=target, backup=backup))

    def _restore_entry(self, entry: RollbackEntry) -> None:
        if entry.backup is None:
            if entry.target.exists():
                if entry.target.is_dir() and not entry.target.is_symlink():
                    shutil.rmtree(entry.target)
                else:
                    entry.target.unlink(missing_ok=True)
            return
        if entry.target.exists():
            if entry.target.is_dir() and not entry.target.is_symlink():
                shutil.rmtree(entry.target)
            else:
                entry.target.unlink(missing_ok=True)
        entry.target.parent.mkdir(parents=True, exist_ok=True)
        if entry.backup.is_dir():
            shutil.copytree(entry.backup, entry.target)
        else:
            shutil.copy2(entry.backup, entry.target)

    def _write_json(self, path: Path, data: dict) -> None:
        path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
