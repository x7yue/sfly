#!/usr/bin/python3 -I
"""工作台的出网名单（#498）：在工作台的网络命名空间里用 iptables 只放行名单，其余出站连接被拒。

信任关系：部署者写的环境变量可信，但会写错（还可能误填凭据），所以严格校验、报错不回显原文；
成功的 DNS 解析是授权的唯一来源，而且有期限；工作台里的模型这三样（变量、解析、规则）都改不了。

compose 里由 `sfly-workbench-firewall` 运行（同一个工作台镜像，root，只加 NET_ADMIN），
网络命名空间归它，工作台用 `network_mode: service:sfly-workbench-firewall` 共用。
工作台本身没有 NET_ADMIN，改不了规则。

启动顺序：先写只放行回环（和上游 DNS）的 IPv6、IPv4 规则，再解析名单、写完整的 IPv4 规则，
最后才在 127.0.0.1:READY_PORT 上应答。这个端口在共用的网络命名空间里，工作台的入口脚本
连得上它才往下走（entrypoint.sh 的 SFLY_WORKBENCH_REQUIRE_FIREWALL）：不论 compose 起、
Docker 按 restart 策略恢复还是手工 docker start，本次的规则写好之前工作台不运行。健康检查也看它。

放行：回环（含 Docker 内置 DNS 127.0.0.11）、已建立连接的回包、
上游 DNS 的 53 端口（UDP、TCP，见下）、名单里的「主机:端口」（TCP）。名单：
- 控制面：SFLY_WORKBENCH_URL、SFLY_PUBLIC_URL、SFLY_PUBLIC_GRPC_URL
  （空时取公开地址的主机加 50051）；
- 包镜像：SFLY_PYPI_MIRROR、SFLY_GITHUB_RELEASE_MIRROR（没设时放行 uv 的官方来源 OFFICIAL_*，
  和 install.sh 一致）、SFLY_PYTHON_INSTALL_MIRROR；只认 http、https，file:// 和绝对路径的不出网；
- SFLY_WORKBENCH_EGRESS：部署者写的「主机:端口」，空格或逗号分隔。
主机只认 IPv4 地址（四段十进制）和域名，不认 IPv6。
写错时只报变量名、第几条和原因，退出，工作台不会起来。
其余 TCP 回 RST，其余 IPv4 回 ICMP 不可达；IPv6 除了上游 DNS 不允许主动新建非回环连接。

上游 DNS（#1005）：这是唯一不来自成功解析的放行，
#498 的「放行只来自成功的解析」在这里有这一个例外。
Docker 的内置 DNS 把它不认识的名字（外部名字、还没登记好的服务名）转发给上游。
上游是宿主的回环地址（systemd-resolved 的 127.0.0.53）时从宿主那边发，不经过这里的规则；
不是回环时（宿主的 resolv.conf 写的是真实的 DNS，或 daemon.json、compose 配了 dns）
从本网络命名空间发，不放行就什么外部名字都解析不了。
上游从 Docker 写进本容器 RESOLV_CONF 的「# ExtServers: [...]」读，每轮重读：
只认 IP 字面量（内嵌 IPv4 的 IPv6 写法不认）；host(…) 是经宿主转发的，不放行；
最多 MAX_UPSTREAMS 个；
别的写法当作认不出，不放行（回环上游本来就不用放行，所以照常运行，只记一行；
之后有名字一时解析不了时打一条醒目的，指到下面的变量）。
部署者在 SFLY_WORKBENCH_DNS 写的 IP（认不出时的后备，空格或逗号分隔）总是放行，
写错时和名单一样报错退出。
工作台和这个进程共用网络命名空间，所以工作台也能直连这些上游的 53。
比经 127.0.0.11 转发多出来的：能对它们的 53 端口说 DNS 以外的东西
（TCP 53 就是一条普通的 TCP 连接），能直接问 Docker 不会替它问的（比如区域传送）。
经 127.0.0.11 本来就能让上游查任意名字，所以经 DNS 往外带数据的能力没有变。

授权（Grants）：每个放行的地址都有到期时间，只有成功的解析能加入或续期，解析失败什么都不续。
每 60 秒解析一轮，整套规则用 iptables-restore 原子替换；这一轮有名字一时解析不了（DNS 不通）时，
下一轮 RETRY_SECONDS 秒后就来（#832）：DNS 恢复之后，还没放行（启动时就解析不了）或已经到期的地址
几秒内放行，不用干等到下一个 60 秒；放行的东西照旧只来自成功的解析。控制面和 SFLY_WORKBENCH_EGRESS：
这次结果里没有的地址立刻撤销，有的续 GRACE_SECONDS；名字不存在是成功的空结果，全部撤销。
包镜像（CDN，每次给的地址不一样）：只续这次见到的，KEEP_SECONDS，不删别的；名字不存在时也全部撤销。
期限从每次解析成功返回的时刻算；写规则之前按那一刻的时钟筛掉到期的。

探测（PROBE_PORT，#498）：控制面定期请这个进程在同一个网络命名空间里、同一套规则下
只试连接别的项目里 Agent 的能力端口，连得通说明名单没有挡住它们。测量方是这个进程，
工作台上的模型改不了、停不了它，也抢不了这个端口（它不是 root；端口在应答就绪之前就占住）。
只接受控制面的连接：来源要是授权表里 SFLY_WORKBENCH_URL 那一项此刻的地址，别的连接不读就关。
每个目标的结果：open 连上了；closed 被拒、超时、不可达；error 没测成（写法不对、IPv6、
回环段的数字地址、解析不了、本机资源不够……），控制面不把它当成连不通。
"""

from __future__ import annotations

import errno
import ipaddress
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterable, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import urlsplit

READY_PORT = 47123
PROBE_PORT = 47124
PROBE_MAX_TARGETS = 1000
PROBE_TIMEOUT_SECONDS = 3.0
GATEWAY_PORT = 50051
GRACE_SECONDS = 180
KEEP_SECONDS = 3600
REFRESH_SECONDS = 60
RETRY_SECONDS = 5
RESOLV_CONF = "/etc/resolv.conf"
MAX_UPSTREAMS = 3
EXT_SERVERS = re.compile(r"# ExtServers: \[(.*)\]")
#: 地址里嵌着 IPv4 地址的 IPv6 写法（IPv4 映射、IPv4 兼容、NAT64、6to4、Teredo），上游 DNS 不认：
#: IPv4 只认四段十进制这一种写法，不让它换一种写法进 IPv6 的规则。
EMBEDS_IPV4 = tuple(
    ipaddress.IPv6Network(net)
    for net in (
        "::/96",  # IPv4 兼容（含 ::、::1）
        "::ffff:0:0/96",  # IPv4 映射
        "64:ff9b::/96",  # NAT64
        "64:ff9b:1::/48",  # NAT64（本地）
        "2002::/16",  # 6to4
        "2001::/32",  # Teredo
    )
)
OFFICIAL_PYPI = ("pypi.org", "files.pythonhosted.org")
OFFICIAL_GITHUB_RELEASE = (
    "astral.sh",
    "releases.astral.sh",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
)
LABEL = re.compile(r"[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?")
PORT = re.compile(r"[0-9]{1,5}")
LENGTH = re.compile(r"[0-9]{1,18}")
NOT_FOUND = {getattr(socket, n) for n in ("EAI_NONAME", "EAI_NODATA") if hasattr(socket, n)}


@dataclass(frozen=True, order=True)
class Entry:
    host: str
    port: int
    #: 包镜像：放行 KEEP_SECONDS 内解析到过的地址；别的只放行最近一次成功解析到的。
    cdn: bool = False


class Invalid(ValueError):
    """名单写错了。消息里只有变量名、第几条和原因，没有原文。"""


def numeric(host: str) -> bool:
    """标准库不查 DNS 就认得出是数字地址（AI_NUMERICHOST）：整段十六进制、八进制的写法也算。"""
    try:
        socket.getaddrinfo(host, None, socket.AF_INET, flags=socket.AI_NUMERICHOST)
    except (OSError, UnicodeError, ValueError):
        return False
    return True


def canonical_ipv4(host: str) -> bool:
    """四段十进制、没有多余的 0 的 IPv4 地址。"""
    try:
        return str(ipaddress.IPv4Address(host)) == host
    except ValueError:
        return False


def endpoint(text: str, url: bool, cdn: bool = False) -> Entry | str | None:
    """部署者写的一项（URL 或「主机:端口」）的名单项；写错时是原因（不含原文）；不出网时是 None。

    库函数的错在这里转成原因，调用方只看返回值。"""
    text = text.strip()
    default = 0
    if url:
        if text.startswith("/"):
            return None
        try:
            parts = urlsplit(text)
        except ValueError:
            return "地址写得不对"
        scheme = parts.scheme.lower()
        if scheme == "file":
            return None
        if scheme not in ("http", "https"):
            return "要是 http://、https://、file:// 开头的地址或绝对路径"
        default = 443 if scheme == "https" else 80
        text = parts.netloc.rpartition("@")[2]
    if text.startswith("["):
        return "不支持 IPv6 地址"
    host, sep, port = text.rpartition(":")
    if not sep:
        if not url:
            return "要写成「主机:端口」"
        host, port = text, str(default)
    host = host.lower()
    labels = host.split(".")
    if (labels[-1].isascii() and labels[-1].isdigit()) or numeric(host):
        if not canonical_ipv4(host):
            return "IP 地址要写成四段十进制"
    elif len(host) > 253 or not all(LABEL.fullmatch(label) for label in labels):
        return "主机名写得不对"
    if not PORT.fullmatch(port) or not 0 < int(port) < 65536:
        return "端口要在 1–65535 之间"
    return Entry(host, int(port), cdn)


def upstream_ip(text: str) -> str | None:
    """IP 字面量的标准写法；别的写法是 None。

    IPv4 要四段十进制；IPv6 不带范围、不内嵌 IPv4（EMBEDS_IPV4）。"""
    try:
        address = ipaddress.ip_address(text)
    except ValueError:
        return None
    if isinstance(address, ipaddress.IPv4Address):
        return text if canonical_ipv4(text) else None
    if address.scope_id or any(address in net for net in EMBEDS_IPV4):
        return None
    return str(address)


def extservers(text: str) -> list[str] | str:
    """Docker 写在 resolv.conf 里、要从本网络命名空间直连的上游；认不出时是原因。

    host(…) 是经宿主转发的，不算。"""
    found = [m for line in text.splitlines() if (m := EXT_SERVERS.fullmatch(line.strip()))]
    if len(found) != 1:
        return "没有「# ExtServers」这一行" if not found else "「# ExtServers」不止一行"
    items = found[0].group(1).split()
    if len(items) > MAX_UPSTREAMS:
        return f"上游超过 {MAX_UPSTREAMS} 个"
    upstreams = []
    for item in items:
        if item.startswith("host(") and item.endswith(")"):
            continue
        ip = upstream_ip(item)
        if ip is None:
            return "有一项不是 IP 地址"
        upstreams.append(ip)
    return upstreams


def configured_dns(env: Mapping[str, str]) -> list[str]:
    """部署者写的上游 DNS（SFLY_WORKBENCH_DNS）。写错时抛 Invalid，消息里没有原文。"""
    items = env.get("SFLY_WORKBENCH_DNS", "").replace(",", " ").split()
    if len(items) > MAX_UPSTREAMS:
        raise Invalid(f"SFLY_WORKBENCH_DNS：最多 {MAX_UPSTREAMS} 个")
    upstreams = []
    for index, item in enumerate(items, 1):
        ip = upstream_ip(item)
        if ip is None:
            raise Invalid(f"SFLY_WORKBENCH_DNS 第 {index} 条：要写 IP 地址")
        upstreams.append(ip)
    return upstreams


def allowlist(env: Mapping[str, str]) -> list[Entry]:
    found: list[Entry] = []

    def add(name: str, text: str, url: bool, cdn: bool = False) -> Entry | None:
        result = endpoint(text, url, cdn)
        if isinstance(result, str):
            raise Invalid(f"{name}：{result}")
        if result is not None:
            found.append(result)
        return result

    public = None
    for name in ("SFLY_WORKBENCH_URL", "SFLY_PUBLIC_URL", "SFLY_PUBLIC_GRPC_URL"):
        if env.get(name, "").strip():
            entry = add(name, env[name], url=True)
            public = entry if name == "SFLY_PUBLIC_URL" else public
    if not env.get("SFLY_PUBLIC_GRPC_URL", "").strip() and public is not None:
        found.append(Entry(public.host, GATEWAY_PORT))
    for name, official in (
        ("SFLY_PYPI_MIRROR", OFFICIAL_PYPI),
        ("SFLY_GITHUB_RELEASE_MIRROR", OFFICIAL_GITHUB_RELEASE),
        ("SFLY_PYTHON_INSTALL_MIRROR", ()),
    ):
        if env.get(name, "").strip():
            add(name, env[name], url=True, cdn=True)
        else:
            found.extend(Entry(host, 443, cdn=True) for host in official)
    items = env.get("SFLY_WORKBENCH_EGRESS", "").replace(",", " ").split()
    for index, item in enumerate(items, 1):
        add(f"SFLY_WORKBENCH_EGRESS 第 {index} 条", item, url=False)
    return sorted(set(found))


def resolve(host: str, port: int) -> set[str]:
    """IPv4 地址。名字不存在是成功的空结果；别的失败（DNS 一时不通）抛 OSError。"""
    try:
        infos = socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM)
    except socket.gaierror as error:
        if error.errno in NOT_FOUND:
            return set()
        raise
    return {str(info[4][0]) for info in infos}


def dns_rules(upstreams: Iterable[str]) -> list[str]:
    return [
        f"-A OUTPUT -p {protocol} -d {ip} --dport 53 -j ACCEPT"
        for ip in sorted(upstreams)
        for protocol in ("udp", "tcp")
    ]


def ipv4_rules(allowed: Iterable[tuple[str, int]], upstreams: Iterable[str] = ()) -> str:
    lines = [
        "*filter",
        ":OUTPUT DROP [0:0]",
        "-A OUTPUT -o lo -j ACCEPT",
        "-A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
        *dns_rules(ip for ip in upstreams if ":" not in ip),
        *(f"-A OUTPUT -p tcp -d {ip} --dport {port} -j ACCEPT" for ip, port in sorted(allowed)),
        "-A OUTPUT -p tcp -j REJECT --reject-with tcp-reset",
        "-A OUTPUT -j REJECT --reject-with icmp-port-unreachable",
        "COMMIT",
    ]
    return "\n".join(lines) + "\n"


def ipv6_rules(upstreams: Iterable[str] = ()) -> str:
    lines = [
        "*filter",
        ":OUTPUT DROP [0:0]",
        "-A OUTPUT -o lo -j ACCEPT",
        "-A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
        *dns_rules(ip for ip in upstreams if ":" in ip),
        "-A OUTPUT -p tcp -j REJECT --reject-with tcp-reset",
        "-A OUTPUT -j REJECT",
        "COMMIT",
    ]
    return "\n".join(lines) + "\n"


class Upstreams:
    """要放行 53 端口的上游 DNS：每轮重读。

    Docker 写在 RESOLV_CONF 里、从本网络命名空间直连的，加上部署者写的。"""

    def __init__(self, configured: list[str], read: Callable[[], str]) -> None:
        self.configured = configured
        self.read = read
        #: 上一次认不出 Docker 写的上游时的原因；认得出是 None。
        self.unknown: str | None = None
        self.current: list[str] = []
        self.warned = False

    def __call__(self) -> list[str]:
        try:
            found = extservers(self.read())
        except OSError as error:
            found = f"读不了：{error.strerror}"
        if isinstance(found, str):
            if found != self.unknown:
                print(
                    f"出网名单：认不出 Docker 写在 {RESOLV_CONF} 里的上游 DNS（{found}），"
                    "不放行它；上游是宿主的回环地址时本来就不用放行",
                    file=sys.stderr,
                )
            self.unknown, found = found, []
        else:
            self.unknown = None
        upstreams = sorted(set(found) | set(self.configured))
        if upstreams != self.current:
            what = (
                "放行上游 DNS 的 53 端口（UDP、TCP）：" + " ".join(upstreams)
                if upstreams
                else "不再放行上游 DNS"
            )
            print(f"出网名单：{what}", file=sys.stderr)
        self.current = upstreams
        return upstreams

    def check(self, failing: bool) -> None:
        """有名字一时解析不了、又认不出 Docker 写的上游：很可能就是这个原因，醒目地说一次。"""
        if failing and self.unknown is not None and not self.warned:
            self.warned = True
            print(
                f"出网名单：注意：有名字解析不了，而 {RESOLV_CONF} 里认不出 Docker 写的上游 DNS。"
                "很可能宿主的上游 DNS 不是回环地址（resolv.conf 写的是真实的 DNS，或配了 dns），"
                "Docker 从这里直连上游，被出网名单挡住了。"
                "把上游 DNS 的 IP 写进 SFLY_WORKBENCH_DNS（空格分隔，最多 3 个；"
                "宿主上 resolvectl dns 或 /run/systemd/resolve/resolv.conf 里看得到），"
                "再重建这个服务",
                file=sys.stderr,
            )


class Grants:
    """授权表：（名单项, 地址）→ 到期时间。放行的是没到期的。"""

    def __init__(
        self,
        entries: list[Entry],
        lookup: Callable[[str, int], set[str]] = resolve,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.entries = entries
        self.lookup = lookup
        self.clock = clock
        self.expiry: dict[tuple[Entry, str], float] = {}
        #: 上一轮一时解析不了的名单项：有的话下一轮 RETRY_SECONDS 秒后就来（见 run）；
        #: 同一项接着失败只记一次日志。
        self.failing: set[Entry] = set()

    def granted(self, entry: Entry | None) -> set[str]:
        """这个名单项此刻没到期的地址（探测服务的线程读；表在主线程里换，先复制一份再看）。"""
        now = self.clock()
        return {ip for (e, ip), until in list(self.expiry.items()) if e == entry and until > now}

    def allowed(self) -> set[tuple[str, int]]:
        """解析一轮、续期，返回此刻没到期的。期限从每次解析成功返回的时刻算，到期按返回之前再读一次的时钟判断。"""
        failing: set[Entry] = set()
        for entry in self.entries:
            try:
                addresses = self.lookup(entry.host, entry.port)
            except OSError as error:
                failing.add(entry)
                if entry not in self.failing:
                    print(
                        f"出网名单：这一轮解析不了 {entry.host}（{error}），不续期；"
                        f"解析得了之前每 {RETRY_SECONDS} 秒再试",
                        file=sys.stderr,
                    )
                continue
            if entry in self.failing:
                print(f"出网名单：{entry.host} 又解析得了", file=sys.stderr)
            at = self.clock()
            # 普通项只放行这次的结果；包镜像只续不删，但名字不存在（空结果）时也全部撤销。
            if not entry.cdn or not addresses:
                for key in [k for k in self.expiry if k[0] == entry and k[1] not in addresses]:
                    del self.expiry[key]
            term = KEEP_SECONDS if entry.cdn else GRACE_SECONDS
            for ip in addresses:
                self.expiry[(entry, ip)] = at + term
        self.failing = failing
        now = self.clock()
        self.expiry = {key: until for key, until in self.expiry.items() if until > now}
        return {(ip, entry.port) for entry, ip in self.expiry}


class Ready(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok\n")

    def log_message(self, format: str, *args: object) -> None:
        pass


def serve_ready() -> None:
    server = HTTPServer(("127.0.0.1", READY_PORT), Ready)
    threading.Thread(target=server.serve_forever, daemon=True).start()


def dial(target: str) -> str:
    """试连接「主机:端口」：open、closed 或 error（见文件开头）。

    目标是别的项目的 Agent 自报的地址，先过名单同一个判断（endpoint）：不合规的、IPv6 的、
    回环段的数字地址（会连到工作台自己）都是 error，不去连。过了这一关，连接只会抛 OSError。"""
    entry = endpoint(target, url=False)
    if not isinstance(entry, Entry) or (
        canonical_ipv4(entry.host) and ipaddress.IPv4Address(entry.host).is_loopback
    ):
        return "error"
    try:
        socket.create_connection((entry.host, entry.port), PROBE_TIMEOUT_SECONDS).close()
    except (ConnectionRefusedError, TimeoutError):
        return "closed"
    except OSError as error:
        return "closed" if error.errno in (errno.EHOSTUNREACH, errno.ENETUNREACH) else "error"
    return "open"


class Probe(BaseHTTPRequestHandler):
    """POST /probe，`{"targets": ["主机:端口", ...]}`（至多 PROBE_MAX_TARGETS 个）
    → `{"results": [...]}`，和 targets 同序。来源在接受连接时就核对过（ProbeServer）。"""

    #: 读请求的期限（秒）：没发完的请求不会一直占着唯一的处理线程。
    timeout = 10

    def do_POST(self) -> None:
        # #880 的规则：去掉空白后只认 1 到 18 位的 ASCII 数字，校验和转换是同一条，再比大小上限。
        length = (self.headers.get("content-length") or "").strip()
        size = int(length) if LENGTH.fullmatch(length) else -1
        body = None
        if 0 < size <= 1 << 20:
            try:
                body = json.loads(self.rfile.read(size))
            except ValueError:
                body = None
        targets = body.get("targets") if isinstance(body, dict) else None
        if (
            self.path != "/probe"
            or not isinstance(targets, list)
            or len(targets) > PROBE_MAX_TARGETS
            or not all(isinstance(t, str) for t in targets)
        ):
            self.reply(400, {"error": "要 POST /probe，带至多 1000 个「主机:端口」"})
            return
        with ThreadPoolExecutor(32) as pool:
            self.reply(200, {"results": list(pool.map(dial, targets))})

    def reply(self, status: int, body: object) -> None:
        data = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, format: str, *args: object) -> None:
        pass


class ProbeServer(HTTPServer):
    """只接受控制面的连接：来源要是授权表里控制面那一项（SFLY_WORKBENCH_URL）此刻没到期的地址，
    接受连接时就核对，不读任何字节就关掉别的（verify_request），不另外查 DNS。"""

    def __init__(self, port: int, allowed: Callable[[], set[str]]) -> None:
        self.allowed = allowed
        super().__init__(("0.0.0.0", port), Probe)

    def verify_request(self, request: object, client_address: object) -> bool:
        return isinstance(client_address, tuple) and client_address[0] in self.allowed()


def serve_probe(allowed: Callable[[], set[str]], port: int = PROBE_PORT) -> HTTPServer:
    """绑定探测端口（绑不上就抛错：进程退出，不应答就绪），在后台应答。"""
    server = ProbeServer(port, allowed)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def serving(
    allowed: Callable[[], set[str]],
    probe: Callable[[Callable[[], set[str]]], object] = serve_probe,
    ready: Callable[[], None] = serve_ready,
) -> Callable[[], None]:
    """规则写好之后做的事：先占住探测端口（工作台的用户不是 root，抢不了），再应答就绪。"""

    def start() -> None:
        probe(allowed)
        ready()

    return start


def apply(command: str, rules: str) -> None:
    subprocess.run([command], input=rules, text=True, check=True)


def run(
    grants: Grants,
    write: Callable[[str, str], None] = apply,
    ready: Callable[[], None] = serve_ready,
    wait: Callable[[float], None] = time.sleep,
    rounds: int | None = None,
    dns: Upstreams | None = None,
) -> None:
    """先只放行回环和上游 DNS，再写完整的规则，然后才应答就绪；之后每 REFRESH_SECONDS 秒重写一次，
    上一轮有名字一时解析不了时 RETRY_SECONDS 秒后就重写。
    上游 DNS 每轮先读，解析名单之前写进 IPv6 规则；IPv4 的随这一轮的整套规则写
    （上游变了的那一轮解析不了的，下一轮 RETRY_SECONDS 秒后再来）。"""

    def resolved(upstreams: list[str]) -> str:
        allowed = grants.allowed()
        if dns is not None:
            dns.check(bool(grants.failing))
        return ipv4_rules(allowed, upstreams)

    upstreams = dns() if dns is not None else []
    write("ip6tables-restore", ipv6_rules(upstreams))
    write("iptables-restore", ipv4_rules((), upstreams))
    write("iptables-restore", resolved(upstreams))
    ready()
    print("出网名单：规则已写好", flush=True)
    done = 0
    while rounds is None or done < rounds:
        wait(RETRY_SECONDS if grants.failing else REFRESH_SECONDS)
        upstreams = dns() if dns is not None else []
        write("ip6tables-restore", ipv6_rules(upstreams))
        write("iptables-restore", resolved(upstreams))
        done += 1


def main() -> int:
    try:
        entries = allowlist(os.environ)
        configured = configured_dns(os.environ)
    except Invalid as error:
        print(f"出网名单写错了，工作台不会起来：{error}", file=sys.stderr)
        return 1
    print("出网名单：" + " ".join(f"{e.host}:{e.port}" for e in entries), flush=True)
    control = endpoint(os.environ.get("SFLY_WORKBENCH_URL", ""), url=True)
    grants = Grants(entries)
    owner = control if isinstance(control, Entry) else None
    dns = Upstreams(configured, Path(RESOLV_CONF).read_text)
    run(grants, ready=serving(lambda: grants.granted(owner)), dns=dns)
    return 0


if __name__ == "__main__":
    sys.exit(main())
