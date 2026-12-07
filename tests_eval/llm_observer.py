"""Optional in-process timing for the real-environment evaluation.

This module changes no files, settings, requests, responses, or billing counters.
Install it after constructing an isolated ``DesktopRuntime`` and before starting
its engine. The emitter must be a synchronous callable and should append the
already-sanitized dictionaries to the evaluation JSONL file.

    observer = install_observer(
        runtime.engine, events.append,
        context_provider=lambda: {"run_id": "t13", "case_id": current_case},
        capture_prompt_result=True,
    )
    try:
        ...
    finally:
        observer.uninstall()

Only one observer may be installed in a process because temporary class wrappers
also cover diagnostic clients and executors created after installation. The HTTP
gateway remains the authority for actual request bodies, token usage, and limits.
"""
from __future__ import annotations

import asyncio
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from functools import wraps
import inspect
import os
import re
import time
from typing import Any
import uuid


_LABEL_KEYS = frozenset({
    "run_id", "case_id", "sample_id", "suite", "phase", "variant", "family", "seed",
})
_CALLSITE_STAGES = frozenset({
    "connection_test", "prompt_translation", "character_ai",
    "lora_ai_match", "lora_profile_ai", "lora_search_ai", "vision_reverse",
})
_JOB_STATES = frozenset({
    "queued", "recovering", "preparing", "running",
    "completed", "failed", "cancelled",
})
_KEY_RE = re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b", re.IGNORECASE)
_BEARER_RE = re.compile(r"\bBearer\s+[^\s,;\"']+", re.IGNORECASE)
_ASSIGNMENT_RE = re.compile(
    r"(?i)\b(api[_ -]?key|access[_ -]?token|authorization|password|secret)"
    r"(\s*[:=]\s*)([^\s,;]+)"
)
_THINK_RE = re.compile(r"<think(?:ing)?>.*?(?:</think(?:ing)?>|$)", re.I | re.S)
_IMAGE_RE = re.compile(r"data:image/[^\s\"']+", re.IGNORECASE)
_scope_labels: ContextVar[dict[str, Any] | None] = ContextVar(
    "winefox_eval_scope", default=None,
)
_span_id: ContextVar[str | None] = ContextVar("winefox_eval_span", default=None)
_callsite: ContextVar[str | None] = ContextVar("winefox_eval_callsite", default=None)
_job_id: ContextVar[str | None] = ContextVar("winefox_eval_job", default=None)
_active_observer: Observer | None = None


def _safe_text(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    value = _THINK_RE.sub("[omitted]", value)
    value = _IMAGE_RE.sub("[image omitted]", value)
    value = _KEY_RE.sub("[redacted]", value)
    value = _BEARER_RE.sub("Bearer [redacted]", value)
    value = _ASSIGNMENT_RE.sub(r"\1\2[redacted]", value)
    return value[:limit]


def _labels(value: Any) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        return {}
    result = {}
    for key in _LABEL_KEYS:
        item = value.get(key)
        if isinstance(item, str):
            result[key] = _safe_text(item, 160)
        elif isinstance(item, (bool, int)) or item is None:
            if key in value:
                result[key] = item
    return result


@contextmanager
def evaluation_scope(**labels: Any) -> Iterator[None]:
    """Label direct calls; worker jobs additionally receive their numeric ID."""
    combined = {**(_scope_labels.get() or {}), **_labels(labels)}
    token = _scope_labels.set(combined)
    try:
        yield
    finally:
        _scope_labels.reset(token)


@dataclass
class _Patch:
    target: Any
    name: str
    original: Any
    replacement: Any
    had_own_attribute: bool


class Observer:
    """Reversible method wrappers with allowlisted metadata and no raw errors."""

    def __init__(
        self,
        engine: Any,
        emit: Callable[[dict[str, Any]], None],
        *,
        context_provider: Callable[[], Mapping[str, Any]] | None = None,
        capture_prompt_result: bool = False,
    ) -> None:
        self.engine = engine
        self.emit = emit
        self.context_provider = context_provider
        self.capture_prompt_result = bool(capture_prompt_result)
        self.instrumented: list[str] = []
        self.dropped_events = 0
        self._patches: list[_Patch] = []
        self._job_context: dict[str, dict[str, Any]] = {}
        self._installed = False

    def bind_job_context(self, job_id: int | str, **labels: Any) -> None:
        """Optional association for queued jobs; bind before worker execution."""
        self._job_context[str(job_id)] = _labels(labels)

    def clear_job_context(self, job_id: int | str) -> None:
        self._job_context.pop(str(job_id), None)

    def scope(self, **labels: Any):
        return evaluation_scope(**labels)

    def _context(self) -> dict[str, Any]:
        result = {}
        if self.context_provider is not None:
            try:
                result.update(_labels(self.context_provider()))
            except Exception:
                self.dropped_events += 1
        result.update(_scope_labels.get() or {})
        job_id = _job_id.get()
        if job_id is not None:
            result.update(self._job_context.get(job_id, {}))
            result["job_id"] = job_id
        return result

    def _emit(self, event: dict[str, Any]) -> None:
        try:
            self.emit(event)
        except Exception:
            # A broken telemetry sink must not change the evaluated operation.
            self.dropped_events += 1

    def _replace(self, target: Any, name: str, replacement: Any) -> None:
        self._patches.append(_Patch(
            target=target,
            name=name,
            original=getattr(target, name),
            replacement=replacement,
            had_own_attribute=name in vars(target),
        ))
        setattr(target, name, replacement)
        self.instrumented.append(f"{getattr(target, '__name__', type(target).__name__)}.{name}")

    def _result_summary(self, stage: str, result: Any) -> dict[str, Any]:
        if stage == "prompt_translation":
            source = getattr(result, "source", None)
            summary: dict[str, Any] = {}
            if source in {"llm", "fallback"}:
                summary["prompt_source"] = source
            if not self.capture_prompt_result:
                return summary
            prompt_result = {
                name: _safe_text(getattr(result, name, ""), 8192)
                for name in (
                    "raw_prompt", "cleaned_prompt", "final_prompt", "negative_prompt",
                )
            }
            prompt_result["source"] = source if source in {"llm", "fallback"} else "unknown"
            warnings = getattr(result, "warnings", None)
            prompt_result["warnings"] = [
                _safe_text(value, 500) for value in warnings[:20]
                if isinstance(value, str)
            ] if isinstance(warnings, list) else []
            seed = getattr(result, "seed", None)
            if isinstance(seed, int) or seed is None:
                prompt_result["seed"] = seed
            summary["prompt_result"] = prompt_result
            return summary
        if stage == "character_ai" and isinstance(result, list):
            return {"candidate_count": len(result)}
        return {}

    def _wrap_async(
        self, target: Any, name: str, stage: str, *, is_job: bool = False,
    ) -> Any:
        original = getattr(target, name, None)
        if original is None or not inspect.iscoroutinefunction(original):
            return None
        default_tokens = None
        if stage == "llm_request":
            parameter = inspect.signature(original).parameters.get("max_tokens")
            if parameter is not None and isinstance(parameter.default, int):
                default_tokens = parameter.default

        @wraps(original)
        async def wrapped(*args: Any, **kwargs: Any):
            job_token = None
            if is_job:
                value = args[0] if args else kwargs.get("job_id")
                if isinstance(value, (int, str)):
                    job_token = _job_id.set(str(value))
            parent_span = _span_id.get()
            current_span = uuid.uuid4().hex
            span_token = _span_id.set(current_span)
            callsite_token = None
            if stage in _CALLSITE_STAGES:
                callsite_token = _callsite.set(stage)
            context = self._context()
            started_ns = time.perf_counter_ns()
            base = {
                "schema": "winefox-eval-span-v1",
                "pid": os.getpid(),
                "stage": stage,
                "span_id": current_span,
                "parent_span_id": parent_span,
                **context,
            }
            if stage == "llm_request":
                base["callsite"] = _callsite.get() or "unclassified"
                max_tokens = kwargs.get("max_tokens", default_tokens)
                if isinstance(max_tokens, int):
                    base["requested_max_tokens"] = max_tokens
                inject_system = kwargs.get("inject_system", True)
                if isinstance(inject_system, bool):
                    base["inject_system"] = inject_system
            self._emit({
                **base, "event": "start", "wall_time_ns": time.time_ns(),
                "monotonic_ns": started_ns,
            })
            result = None
            status = "ok"
            error_type = None
            try:
                result = await original(*args, **kwargs)
                return result
            except BaseException as exc:
                status = "cancelled" if isinstance(exc, asyncio.CancelledError) else "error"
                error_type = type(exc).__name__
                raise
            finally:
                finished_ns = time.perf_counter_ns()
                event = {
                    **base, "event": "end", "status": status,
                    "wall_time_ns": time.time_ns(), "monotonic_ns": finished_ns,
                    "elapsed_ms": round((finished_ns - started_ns) / 1_000_000, 3),
                }
                if error_type is not None:
                    event["error_type"] = error_type
                if status == "ok":
                    try:
                        event.update(self._result_summary(stage, result))
                    except Exception:
                        self.dropped_events += 1
                self._emit(event)
                if callsite_token is not None:
                    _callsite.reset(callsite_token)
                _span_id.reset(span_token)
                if job_token is not None:
                    _job_id.reset(job_token)

        self._replace(target, name, wrapped)
        return wrapped

    def _wrap_job_state(self) -> None:
        original = getattr(self.engine, "_update_job", None)
        if original is None:
            return

        @wraps(original)
        def wrapped(*args: Any, **kwargs: Any):
            result = original(*args, **kwargs)
            job_id = args[0] if args else kwargs.get("job_id")
            state = args[1] if len(args) > 1 else kwargs.get("state")
            if isinstance(job_id, (int, str)) and state in _JOB_STATES:
                self._emit({
                    "schema": "winefox-eval-span-v1",
                    "event": "job_state_requested",
                    "pid": os.getpid(),
                    **self._context(),
                    "job_id": str(job_id),
                    "requested_state": state,
                    "span_id": _span_id.get(),
                    "wall_time_ns": time.time_ns(),
                    "monotonic_ns": time.perf_counter_ns(),
                })
            return result

        self._replace(self.engine, "_update_job", wrapped)

    def install(self) -> Observer:
        global _active_observer
        if self._installed:
            return self
        if _active_observer is not None:
            raise RuntimeError("Only one evaluation observer may be installed per process")
        _active_observer = self
        self._installed = True
        try:
            from desktop_runtime.llm_client import OpenAICompatibleLLMClient
            from desktop_runtime.lora_search import LoraSearchService
            from winefox_core.comfyui_executor import ComfyUIExecutor

            for name, stage in (
                ("_run_job", "job"),
                ("_prepare_prompt", "prompt_translation"),
                ("_recognize_characters", "character_recognition"),
                ("_reverse_prompt_with_vision", "vision_reverse"),
                ("_save_job_result", "save_result"),
            ):
                self._wrap_async(self.engine, name, stage, is_job=name == "_run_job")

            character_callback = getattr(self.engine, "_character_ai_candidates", None)
            character_wrapper = self._wrap_async(
                self.engine, "_character_ai_candidates", "character_ai",
            )
            catalog = getattr(self.engine, "character_catalog", None)
            if (
                catalog is not None and character_wrapper is not None
                and getattr(catalog, "_ai_candidates", None) == character_callback
            ):
                self._replace(catalog, "_ai_candidates", character_wrapper)

            library = getattr(self.engine, "lora_library", None)
            if library is not None:
                self._wrap_async(library, "resolve_for_prompts", "lora_resolution")
            matcher = getattr(self.engine, "_lora_llm_match", None)
            if matcher is not None:
                self._wrap_async(matcher, "match", "lora_ai_match")
            refiner = getattr(self.engine, "lora_profile_refiner", None)
            if refiner is not None:
                self._wrap_async(refiner, "refine_profile", "lora_profile_ai")
            self._wrap_async(LoraSearchService, "_call_llm_json", "lora_search_ai")
            self._wrap_async(OpenAICompatibleLLMClient, "test_completion", "connection_test")
            self._wrap_async(OpenAICompatibleLLMClient, "complete", "llm_request")
            self._wrap_async(ComfyUIExecutor, "run", "comfy_generation")
            self._wrap_async(ComfyUIExecutor, "resume", "comfy_resume")
            self._wrap_job_state()
        except BaseException:
            self.uninstall()
            raise
        return self

    def uninstall(self) -> None:
        """Restore only wrappers still owned by this observer; safe to call twice."""
        global _active_observer
        for patch in reversed(self._patches):
            if getattr(patch.target, patch.name, None) is not patch.replacement:
                continue
            if patch.had_own_attribute:
                setattr(patch.target, patch.name, patch.original)
            else:
                delattr(patch.target, patch.name)
        self._patches.clear()
        self._installed = False
        if _active_observer is self:
            _active_observer = None

    def __enter__(self) -> Observer:
        return self.install()

    def __exit__(self, *_: Any) -> None:
        self.uninstall()


def install_observer(
    engine: Any,
    emit: Callable[[dict[str, Any]], None],
    *,
    context_provider: Callable[[], Mapping[str, Any]] | None = None,
    capture_prompt_result: bool = False,
) -> Observer:
    """Install temporary instrumentation and return its lifecycle handle."""
    return Observer(
        engine, emit, context_provider=context_provider,
        capture_prompt_result=capture_prompt_result,
    ).install()


__all__ = ["Observer", "evaluation_scope", "install_observer"]
