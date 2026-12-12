"""环境中心的网络选路：为每个下载主机决定「直连还是走代理」以及先用哪个来源。

同一台机器上，国内镜像通常直连更快，而 huggingface.co / github.com 往往只有
走代理才通。这里把「主机 + 线路」当成一个候选，优先按实测结果排序；没有实测
数据时按主机归属给出合理的默认顺序。测速结果只缓存在内存里，带有效期。
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any, Callable, Iterable
from urllib.parse import urlsplit

from . import net_env

#: 测速结果有效期：网络环境（代理开关、Wi-Fi）随时会变，不宜太久。
MEASUREMENT_TTL = 600.0

#: 国内可直连的镜像。未测速时先直连，再尝试代理。
DOMESTIC_HOSTS = frozenset({
    "hf-mirror.com",
    "mirrors.huaweicloud.com",
    "registry.npmmirror.com",
    "pypi.tuna.tsinghua.edu.cn",
    "mirrors.aliyun.com",
    "mirror.sjtu.edu.cn",
    "mirrors.nju.edu.cn",
})

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


@dataclass(frozen=True)
class Candidate:
    """一次下载尝试：具体来源 + 线路。``proxy`` 为空串表示直连。"""

    source: Any
    proxy: str = ""

    @property
    def host(self) -> str:
        return str(self.source.host or "").strip().lower()

    @property
    def label(self) -> str:
        return f"{self.host}，{'代理' if self.proxy else '直连'}"

    @property
    def request_options(self) -> dict[str, str]:
        return {"proxy": self.proxy} if self.proxy else {}


@dataclass(frozen=True)
class Measurement:
    ok: bool
    speed_bps: float
    at: float


class NetworkRouter:
    """记录测速结果，并据此给下载候选排序。"""

    def __init__(self, explicit_proxy: Callable[[], str] | None = None) -> None:
        self._explicit_proxy = explicit_proxy
        self._proxy = ""
        self._proxy_source = ""
        self._measured: dict[tuple[str, bool], Measurement] = {}

    @property
    def proxy(self) -> str:
        return self._proxy

    async def refresh(self) -> str:
        """重新解析当前可用的代理。端口不通的代理视为没有代理。"""
        if self._explicit_proxy is None:
            return ""
        try:
            explicit = str(self._explicit_proxy() or "")
        except Exception:
            explicit = ""
        # 下载器只支持 HTTP 代理；SOCKS 等设置不能让整个安装失败，退回系统代理。
        if urlsplit(net_env.normalize_proxy_url(explicit)).scheme not in {"", "http", "https"}:
            explicit = ""
        await net_env.ensure_probed(explicit)
        proxy, source = net_env.effective_proxy(explicit)
        if proxy and (
            urlsplit(proxy).scheme not in {"http", "https"}
            or not await net_env.probe_proxy_reachable(proxy)
        ):
            proxy, source = "", ""
        if proxy != self._proxy:
            self._measured = {key: value for key, value in self._measured.items() if not key[1]}
        self._proxy, self._proxy_source = proxy, source
        return proxy

    def routes(self, host: str) -> list[str]:
        """某主机可尝试的线路，按未测速时的默认优先级排列。"""
        host = str(host or "").strip().lower()
        if not self._proxy or host in _LOOPBACK_HOSTS:
            return [""]
        return ["", self._proxy] if host in DOMESTIC_HOSTS else [self._proxy, ""]

    def record(self, host: str, proxy: str, *, ok: bool, speed_bps: float = 0.0) -> None:
        key = (str(host or "").strip().lower(), bool(proxy))
        self._measured[key] = Measurement(ok=ok, speed_bps=float(speed_bps or 0.0), at=time.monotonic())

    def measurement(self, host: str, proxy: str) -> Measurement | None:
        found = self._measured.get((str(host or "").strip().lower(), bool(proxy)))
        if found is None or time.monotonic() - found.at > MEASUREMENT_TTL:
            return None
        return found

    def needs_probe(self, hosts: Iterable[str]) -> list[str]:
        return [
            host for host in dict.fromkeys(hosts)
            if any(self.measurement(host, route) is None for route in self.routes(host))
        ]

    def candidates(self, sources: Iterable[Any], preferred_hosts: Iterable[str] = ()) -> list[Candidate]:
        """排序规则：用户优选 > 实测可用（快的在前）> 未测速 > 实测不可用。

        不可用的候选只是排到最后，不会丢弃：测速偶发失败时仍有机会兜底。
        """
        preferred = [str(host or "").strip().lower() for host in preferred_hosts if str(host or "").strip()]
        ranked: list[tuple[tuple[float, ...], Candidate]] = []
        for source_index, source in enumerate(sources):
            host = str(source.host or "").strip().lower()
            for route_index, route in enumerate(self.routes(host)):
                measured = self.measurement(host, route)
                if measured is None:
                    tier, speed = 1, 0.0
                elif measured.ok:
                    tier, speed = 0, -measured.speed_bps
                else:
                    tier, speed = 2, 0.0
                preference = preferred.index(host) if host in preferred else len(preferred)
                ranked.append(((preference, tier, speed, route_index, source_index), Candidate(source, route)))
        ranked.sort(key=lambda item: item[0])
        return [candidate for _key, candidate in ranked]

    def describe(self) -> dict[str, str]:
        return {"proxy": net_env.proxy_display(self._proxy), "proxy_source": self._proxy_source}
