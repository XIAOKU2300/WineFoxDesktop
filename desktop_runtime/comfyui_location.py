"""Classify the selected ComfyUI without resolving or contacting its host."""
from __future__ import annotations

import os
from ipaddress import ip_address
from pathlib import Path
from typing import Any, Mapping
from urllib.parse import urlsplit


def comfyui_location(settings: Mapping[str, Any]) -> dict[str, str]:
    configured = settings.get("comfyui")
    if not isinstance(configured, Mapping):
        return {"kind": "remote", "reason": "invalid_address"}
    address = str(configured.get("server_address") or configured.get("address") or "").strip()
    try:
        if "::" in address and "/" not in address and not address.startswith("["):
            address = f"[{ip_address(address)}]"
        parsed = urlsplit(address if "://" in address else "//" + address)
        if not parsed.hostname or parsed.scheme not in {"", "http", "https"} or parsed.username is not None:
            return {"kind": "remote", "reason": "invalid_address"}
        if parsed.port == 0:
            return {"kind": "remote", "reason": "invalid_address"}
        host = parsed.hostname.rstrip(".")
    except ValueError:
        return {"kind": "remote", "reason": "invalid_address"}
    try:
        loopback = host == "localhost" or ip_address(host).is_loopback
    except ValueError:
        loopback = False
    if not loopback:
        return {"kind": "remote", "reason": "non_loopback"}
    root = settings.get("comfyui_root")
    try:
        if isinstance(root, str) and root.strip() and Path(os.path.expandvars(root.strip())).expanduser().is_dir():
            return {"kind": "local", "reason": "loopback_and_root"}
    except (OSError, ValueError, RuntimeError):
        pass
    return {"kind": "remote", "reason": "missing_root"}


def comfyui_is_local(settings: Mapping[str, Any]) -> bool:
    return comfyui_location(settings)["kind"] == "local"
