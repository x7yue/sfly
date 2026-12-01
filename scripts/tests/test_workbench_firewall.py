"""工作台的出网名单（deploy/workbench/firewall.py，#498）：名单从哪些变量来、写错了怎么报、
规则长什么样、授权从哪来到什么时候为止、启动时先写规则再应答就绪。
真的写规则、连不连得通在 compose 冒烟里（scripts/release/compose-smoke.sh）。"""

from __future__ import annotations

import importlib.util
import json
import socket
import subprocess
import sys
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "deploy" / "workbench" / "firewall.py"
spec = importlib.util.spec_from_file_location("firewall", SCRIPT)
assert spec is not None and spec.loader is not None
firewall = importlib.util.module_from_spec(spec)
sys.modules["firewall"] = firewall
spec.loader.exec_module(firewall)
Entry = firewall.Entry

OFFICIAL = [
    Entry(h, 443, cdn=True) for h in (*firewall.OFFICIAL_PYPI, *firewall.OFFICIAL_GITHUB_RELEASE)
]
NO_MIRRORS = {"SFLY_PYPI_MIRROR": "file:///p", "SFLY_GITHUB_RELEASE_MIRROR": "file:///g"}
GRACE = firewall.GRACE_SECONDS
KEEP = firewall.KEEP_SECONDS


def pairs(entries: list[object]) -> list[tuple[str, int, bool]]:
    return [(e.host, e.port, e.cdn) for e in entries]  # type: ignore[attr-defined]


# ---- 名单从哪些变量来 ----


def test_control_plane_and_mirrors_are_allowed_and_nothing_else() -> None:
    env = {
        "SFLY_WORKBENCH_URL": "http://sfly:8080",
        "SFLY_PUBLIC_URL": "https://SFLY.example.com",
        "SFLY_PUBLIC_GRPC_URL": "http://sfly.example.com:50051",
        "SFLY_PYPI_MIRROR": "https://user:pw@mirrors.example.com/pypi/simple",
        "SFLY_GITHUB_RELEASE_MIRROR": "http://mirror.internal:8000/github-release",
        "SFLY_PYTHON_INSTALL_MIRROR": "https://python.example.net/standalone/",
    }
    # 包镜像标成 cdn（放行一小时内解析到过的地址），控制面不是。主机名统一成小写。
    assert pairs(firewall.allowlist(env)) == [
        ("mirror.internal", 8000, True),
        ("mirrors.example.com", 443, True),
        ("python.example.net", 443, True),
        ("sfly", 8080, False),
        ("sfly.example.com", 443, False),
        ("sfly.example.com", 50051, False),
    ]


def test_without_a_grpc_url_the_gateway_is_the_public_host_on_50051() -> None:
    env = {
        "SFLY_WORKBENCH_URL": "http://sfly:8080",
        "SFLY_PUBLIC_URL": "http://sfly.example.com:8080",
        **NO_MIRRORS,
        "SFLY_PYPI_MIRROR": "/srv/pypi/simple",
        "SFLY_PYTHON_INSTALL_MIRROR": "FILE:///srv/python",
    }
    # file:// 和绝对路径（uv 的 --default-index 认）的镜像不出网，不放行任何地址。
    assert pairs(firewall.allowlist(env)) == [
        ("sfly", 8080, False),
        ("sfly.example.com", 8080, False),
        ("sfly.example.com", 50051, False),
    ]


def test_without_mirrors_uv_official_sources_are_allowed() -> None:
    allowed = firewall.allowlist({"SFLY_WORKBENCH_URL": "http://sfly:8080"})
    assert allowed == sorted({Entry("sfly", 8080), *OFFICIAL})


def test_extra_entries_are_host_port_pairs_separated_by_spaces_or_commas() -> None:
    env = {**NO_MIRRORS, "SFLY_WORKBENCH_EGRESS": " db.internal:5432,sut:9000  10.0.0.7:22 "}
    assert pairs(firewall.allowlist(env)) == [
        ("10.0.0.7", 22, False),
        ("db.internal", 5432, False),
        ("sut", 9000, False),
    ]


# ---- 写错了怎么报：真的运行脚本，以「名单写错」退出，不回显原文，没有 traceback ----

MARK = "s3cr3tmark"
SCHEME = "要是 http://、https://、file:// 开头的地址或绝对路径"
PORT = "端口要在 1–65535 之间"
HOST = "主机名写得不对"
IPV4 = "IP 地址要写成四段十进制"
IPV6 = "不支持 IPv6 地址"
BAD = [
    # (变量, 值, 原因)
    ("SFLY_WORKBENCH_EGRESS", f"[{MARK}]:80", IPV6),
    ("SFLY_WORKBENCH_EGRESS", f"[{MARK}:80", IPV6),
    ("SFLY_WORKBENCH_EGRESS", "[fd00::1]:80", IPV6),
    ("SFLY_WORKBENCH_EGRESS", f"{MARK}", "要写成「主机:端口」"),
    ("SFLY_WORKBENCH_EGRESS", f"{MARK}:", PORT),
    ("SFLY_WORKBENCH_EGRESS", f"{MARK}:0", PORT),
    ("SFLY_WORKBENCH_EGRESS", f"{MARK}:65536", PORT),
    ("SFLY_WORKBENCH_EGRESS", f"{MARK}:http", PORT),
    ("SFLY_WORKBENCH_EGRESS", f"{MARK}:٣", PORT),
    ("SFLY_WORKBENCH_EGRESS", f":{MARK}", HOST),
    ("SFLY_WORKBENCH_EGRESS", f"https://{MARK}.example:443", HOST),
    ("SFLY_WORKBENCH_EGRESS", f"user@{MARK}.example:443", HOST),
    ("SFLY_WORKBENCH_EGRESS", f"{MARK}.example/x:443", HOST),
    # 数字写法的地址：getaddrinfo 会把它们解析成 127.0.0.1、1.2.0.3。
    ("SFLY_WORKBENCH_EGRESS", "2130706433:80", IPV4),
    ("SFLY_WORKBENCH_EGRESS", "0x7f.1:80", IPV4),
    ("SFLY_WORKBENCH_EGRESS", "1.2.3:80", IPV4),
    ("SFLY_WORKBENCH_EGRESS", f"{MARK}.300:80", IPV4),
    # 整段十六进制、八进制：标准库不查 DNS 就认作 192.0.2.1，不是四段十进制的写法。
    ("SFLY_WORKBENCH_EGRESS", "0xc0000201:80", IPV4),
    ("SFLY_WORKBENCH_EGRESS", "0XC0000201:80", IPV4),
    ("SFLY_WORKBENCH_EGRESS", "0300.0.2.1:80", IPV4),
    ("SFLY_PYPI_MIRROR", f"https://0xc0000201/{MARK}", IPV4),
    ("SFLY_PYPI_MIRROR", f"http://[{MARK}/simple", "地址写得不对"),
    ("SFLY_PYPI_MIRROR", f"https://[{MARK}]/simple", "地址写得不对"),
    ("SFLY_PYPI_MIRROR", f"https://[fd00::1]/{MARK}", IPV6),
    ("SFLY_PYPI_MIRROR", f"ftp://{MARK}@mirror.example/pypi", SCHEME),
    ("SFLY_PYPI_MIRROR", f"mirror.example/{MARK}", SCHEME),
    ("SFLY_GITHUB_RELEASE_MIRROR", f"https://user:{MARK}@mirror.example:99999/", PORT),
    ("SFLY_GITHUB_RELEASE_MIRROR", f"https://{MARK}@mirror.example:x/", PORT),
    ("SFLY_PUBLIC_URL", f"https://{MARK}:pw@/x", HOST),
    ("SFLY_PYTHON_INSTALL_MIRROR", f"https://bad host {MARK}/", HOST),
    ("SFLY_PUBLIC_GRPC_URL", f"http://0x7f.1:50051/{MARK}", IPV4),
]


@pytest.mark.parametrize(("name", "value", "reason"), BAD)
def test_a_bad_value_stops_the_firewall_with_only_its_name_and_reason(
    name: str, value: str, reason: str
) -> None:
    env = {"PATH": "/usr/bin:/bin", **NO_MIRRORS, name: value}
    if name == "SFLY_WORKBENCH_EGRESS":
        env[name] = f"ok.internal:80 {value}"
        name = "SFLY_WORKBENCH_EGRESS 第 2 条"
    result = subprocess.run(
        [sys.executable, "-I", str(SCRIPT)], env=env, capture_output=True, text=True, timeout=30
    )
    assert result.returncode == 1
    assert result.stderr == f"出网名单写错了，工作台不会起来：{name}：{reason}\n"
    assert MARK not in result.stdout + result.stderr
    assert "Traceback" not in result.stderr


def test_rules_drop_by_default_and_accept_loopback_replies_and_the_allowlist() -> None:
    rules = firewall.ipv4_rules({("172.18.0.3", 8080), ("10.0.0.7", 22)}).splitlines()
    assert rules == [
        "*filter",
        ":OUTPUT DROP [0:0]",
        "-A OUTPUT -o lo -j ACCEPT",
        "-A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
        "-A OUTPUT -p tcp -d 10.0.0.7 --dport 22 -j ACCEPT",
        "-A OUTPUT -p tcp -d 172.18.0.3 --dport 8080 -j ACCEPT",
        "-A OUTPUT -p tcp -j REJECT --reject-with tcp-reset",
        "-A OUTPUT -j REJECT --reject-with icmp-port-unreachable",
        "COMMIT",
    ]
    assert ":OUTPUT DROP [0:0]" in firewall.ipv6_rules()
    assert "-A OUTPUT -p tcp -j REJECT --reject-with tcp-reset" in firewall.ipv6_rules()
    assert "--dport" not in firewall.ipv6_rules()


# ---- 上游 DNS（#1005）：Docker 从本网络命名空间直连的上游放行 53，别的不放行 ----

RESOLV = """# Generated by Docker Engine.
# This file can be edited; Docker Engine will not make further changes once it
# has been modified.

nameserver 127.0.0.11
options ndots:0

# Based on host file: '/etc/resolv.conf' (internal resolver)
# ExtServers: [{servers}]
# Overrides: []
# Option ndots from: internal
"""


@pytest.mark.parametrize(
    ("servers", "upstreams"),
    [
        # 宿主的上游是回环（systemd-resolved 存根）：Docker 从宿主那边转发，不用放行。
        ("host(127.0.0.53)", []),
        ("168.63.129.16", ["168.63.129.16"]),
        ("10.0.0.2 host(127.0.0.53) 2001:db8::1", ["10.0.0.2", "2001:db8::1"]),
        ("", []),
    ],
)
def test_upstreams_docker_forwards_from_this_namespace_are_read(
    servers: str, upstreams: list[str]
) -> None:
    assert firewall.extservers(RESOLV.format(servers=servers)) == upstreams


@pytest.mark.parametrize(
    ("text", "reason"),
    [
        ("nameserver 127.0.0.11\n", "没有「# ExtServers」这一行"),
        (RESOLV.format(servers="1.1.1.1") * 2, "「# ExtServers」不止一行"),
        (RESOLV.format(servers="1.1.1.1 1.0.0.1 8.8.8.8 8.8.4.4"), "上游超过 3 个"),
        (RESOLV.format(servers="dns.example"), "有一项不是 IP 地址"),
        (RESOLV.format(servers="8.8.8.8:53"), "有一项不是 IP 地址"),
        (RESOLV.format(servers="010.0.0.1"), "有一项不是 IP 地址"),
        (RESOLV.format(servers="fe80::1%eth0"), "有一项不是 IP 地址"),
        # IPv4 换成 IPv6 的写法（映射、兼容、NAT64、6to4、Teredo）不认：IPv4 只认四段十进制。
        (RESOLV.format(servers="::ffff:192.0.2.1"), "有一项不是 IP 地址"),
        (RESOLV.format(servers="::ffff:c000:201"), "有一项不是 IP 地址"),
        (RESOLV.format(servers="10.0.0.2 ::ffff:192.0.2.1"), "有一项不是 IP 地址"),
        (RESOLV.format(servers="::192.0.2.1"), "有一项不是 IP 地址"),
        (RESOLV.format(servers="64:ff9b::c000:201"), "有一项不是 IP 地址"),
        (RESOLV.format(servers="2002:c000:201::1"), "有一项不是 IP 地址"),
        (RESOLV.format(servers="2001:0:4136:e378:8000:63bf:3fff:fdd2"), "有一项不是 IP 地址"),
        # 一项认不出，整行都不放行（不挑着放）。
        (RESOLV.format(servers="10.0.0.2 0x0a000003"), "有一项不是 IP 地址"),
    ],
)
def test_an_unrecognized_line_allows_no_upstream_and_says_why(text: str, reason: str) -> None:
    assert firewall.extservers(text) == reason


def test_upstreams_get_udp_and_tcp_53_in_their_own_address_family_before_the_rejects() -> None:
    upstreams = ["168.63.129.16", "2001:db8::1"]
    v4 = firewall.ipv4_rules({("172.18.0.3", 8080)}, upstreams).splitlines()
    assert v4[4:8] == [
        "-A OUTPUT -p udp -d 168.63.129.16 --dport 53 -j ACCEPT",
        "-A OUTPUT -p tcp -d 168.63.129.16 --dport 53 -j ACCEPT",
        "-A OUTPUT -p tcp -d 172.18.0.3 --dport 8080 -j ACCEPT",
        "-A OUTPUT -p tcp -j REJECT --reject-with tcp-reset",
    ]
    v6 = firewall.ipv6_rules(upstreams).splitlines()
    assert v6[4:7] == [
        "-A OUTPUT -p udp -d 2001:db8::1 --dport 53 -j ACCEPT",
        "-A OUTPUT -p tcp -d 2001:db8::1 --dport 53 -j ACCEPT",
        "-A OUTPUT -p tcp -j REJECT --reject-with tcp-reset",
    ]
    # 不叠加别的条件（属主、端口以外的）：53 以外的端口照旧被拒。
    assert sum("--dport 53" in line for line in v4 + v6) == 4


def test_the_deployer_s_upstreams_are_always_allowed_and_checked_like_the_allowlist() -> None:
    env = {"SFLY_WORKBENCH_DNS": " 10.0.0.2,2001:DB8::1 "}
    assert firewall.configured_dns(env) == ["10.0.0.2", "2001:db8::1"]
    assert firewall.configured_dns({}) == []
    dns = firewall.Upstreams(firewall.configured_dns(env), lambda: "nameserver 127.0.0.11\n")
    assert dns() == ["10.0.0.2", "2001:db8::1"]


@pytest.mark.parametrize(
    ("value", "reason"),
    [
        (f"10.0.0.2 {MARK}", "SFLY_WORKBENCH_DNS 第 2 条：要写 IP 地址"),
        (f"10.0.0.2 {MARK}.example", "SFLY_WORKBENCH_DNS 第 2 条：要写 IP 地址"),
        ("10.0.0.2 0x0a000003", "SFLY_WORKBENCH_DNS 第 2 条：要写 IP 地址"),
        ("10.0.0.2:53", "SFLY_WORKBENCH_DNS 第 1 条：要写 IP 地址"),
        ("10.0.0.2 ::ffff:192.0.2.1", "SFLY_WORKBENCH_DNS 第 2 条：要写 IP 地址"),
        ("::ffff:c000:201", "SFLY_WORKBENCH_DNS 第 1 条：要写 IP 地址"),
        ("2002:c000:201::1", "SFLY_WORKBENCH_DNS 第 1 条：要写 IP 地址"),
        ("1.1.1.1 1.0.0.1 8.8.8.8 8.8.4.4", "SFLY_WORKBENCH_DNS：最多 3 个"),
    ],
)
def test_a_bad_upstream_stops_the_firewall_without_echoing_it(value: str, reason: str) -> None:
    env = {"PATH": "/usr/bin:/bin", **NO_MIRRORS, "SFLY_WORKBENCH_DNS": value}
    result = subprocess.run(
        [sys.executable, "-I", str(SCRIPT)], env=env, capture_output=True, text=True, timeout=30
    )
    assert result.returncode == 1
    assert result.stderr == f"出网名单写错了，工作台不会起来：{reason}\n"
    assert MARK not in result.stdout + result.stderr


def test_upstreams_are_reread_every_round_and_written_before_names_are_resolved(
    capsys: pytest.CaptureFixture[str],
) -> None:
    files = [RESOLV.format(servers="host(127.0.0.53)"), RESOLV.format(servers="10.0.0.2")]
    events: list[str] = []

    def read() -> str:
        events.append("read")
        return files.pop(0) if len(files) > 1 else files[0]

    def resolving(host: str, port: int) -> set[str]:
        events.append(f"resolve {host}")
        return {"172.18.0.3"}

    def write(command: str, rules: str) -> None:
        dns = sorted({line.split()[5] for line in rules.splitlines() if "--dport 53" in line})
        events.append(f"{command} {' '.join(dns) or '-'}")

    grants = firewall.Grants([Entry("sfly", 8080)], resolving)
    dns = firewall.Upstreams([], read)
    firewall.run(grants, write, lambda: None, lambda _: None, rounds=1, dns=dns)
    assert events == [
        # 只放行回环（和上游）的规则里就有上游：第一轮解析要经过它。
        "read",
        "ip6tables-restore -",
        "iptables-restore -",
        "resolve sfly",
        "iptables-restore -",
        # 下一轮重读：Docker 改成从本网络命名空间直连 10.0.0.2。
        "read",
        "ip6tables-restore -",
        "resolve sfly",
        "iptables-restore 10.0.0.2",
    ]
    assert "放行上游 DNS 的 53 端口（UDP、TCP）：10.0.0.2" in capsys.readouterr().err


def run_with(text: str, answers: list[set[str] | None]) -> None:
    """resolv.conf 是 text，每轮解析 astral.sh 的结果依次是 answers（None 是一时解析不了）。"""

    def lookup(host: str, port: int) -> set[str]:
        answer = answers.pop(0)
        if answer is None:
            raise OSError("Temporary failure in name resolution")
        return answer

    grants = firewall.Grants([Entry("astral.sh", 443, cdn=True)], lookup)
    dns = firewall.Upstreams([], lambda: text)
    firewall.run(grants, lambda *_: None, lambda: None, lambda _: None, len(answers) - 1, dns)


LOUD = "出网名单：注意：有名字解析不了"


def test_an_unrecognized_line_is_noted_once_and_warned_about_loudly_once_names_fail(
    capsys: pytest.CaptureFixture[str],
) -> None:
    run_with("nameserver 127.0.0.11\n", [None, None, None])
    err = capsys.readouterr().err
    assert (
        err.count("认不出 Docker 写在 /etc/resolv.conf 里的上游 DNS（没有「# ExtServers」这一行）")
        == 1
    )
    assert err.count(LOUD) == 1
    assert "SFLY_WORKBENCH_DNS" in err.split(LOUD)[1]


@pytest.mark.parametrize(
    ("text", "answers"),
    [
        # 认不出，但名字都解析得了（回环上游，旧版本的 Docker 不写这一行）：只有一行说明。
        ("nameserver 127.0.0.11\n", [{"104.16.0.1"}, {"104.16.0.1"}]),
        # 认得出，名字一时解析不了：原因不是这个，不打醒目的那条。
        (RESOLV.format(servers="host(127.0.0.53)"), [None, None]),
    ],
)
def test_no_loud_warning_unless_names_fail_and_the_line_is_unrecognized(
    capsys: pytest.CaptureFixture[str], text: str, answers: list[set[str] | None]
) -> None:
    run_with(text, answers)
    assert LOUD not in capsys.readouterr().err


# ---- 授权：放行的每个地址都来自期限内某次成功的解析 ----

FAIL = None  # 这一轮解析失败（DNS 一时不通）
Round = tuple[float, dict[str, set[str] | None]]


def check_rounds(entries: list[Any], rounds: list[Round]) -> list[set[tuple[str, int]]]:
    """每一轮之后断言：放行的每个地址都来自期限内某次成功的解析（普通项：它最近一次成功的解析）。"""
    answers: dict[str, set[str] | None] = {}

    def lookup(host: str, port: int) -> set[str]:
        answer = answers[host]
        if answer is None:
            raise OSError("Temporary failure in name resolution")
        return set(answer)

    now = [0.0]
    grants = firewall.Grants(entries, lookup, lambda: now[0])
    successes: list[tuple[float, Any, set[str]]] = []
    results = []
    for at, this_round in rounds:
        now[0] = at
        answers.clear()
        answers.update(this_round)
        allowed = grants.allowed()
        successes += [(at, e, ips) for e in entries if (ips := this_round[e.host]) is not None]
        for ip, port in allowed:
            sources = []
            for entry in (e for e in entries if e.port == port):
                own = [(t, ips) for t, e, ips in successes if e == entry]
                if entry.cdn:
                    sources += [t for t, ips in own if ip in ips and at - t < KEEP]
                elif own and ip in own[-1][1] and at - own[-1][0] < GRACE:
                    sources.append(own[-1][0])
            assert sources, f"第 {at} 秒放行的 {ip}:{port} 不来自期限内的成功解析"
        results.append(allowed)
    return results


def test_an_ordinary_entry_follows_successful_resolutions_and_a_failure_renews_nothing() -> None:
    got = check_rounds(
        [Entry("sfly", 8080)],
        [
            (0, {"sfly": {"172.18.0.3"}}),
            # 换了地址：旧地址马上撤销（它可能分给了别的服务）。
            (60, {"sfly": {"172.18.0.4"}}),
            # 一时解析不了：不续期，宽限期内照旧放行……
            (120, {"sfly": FAIL}),
            (60 + GRACE - 1, {"sfly": FAIL}),
            # ……过了宽限期就撤销，不再沿用。
            (60 + GRACE, {"sfly": FAIL}),
            # 恢复之后重新放行。
            (60 + GRACE + 60, {"sfly": {"172.18.0.4"}}),
            # 名字不存在（服务删了）是成功的空结果：马上撤销，不等宽限期。
            (60 + GRACE + 120, {"sfly": set()}),
        ],
    )
    assert got == [
        {("172.18.0.3", 8080)},
        {("172.18.0.4", 8080)},
        {("172.18.0.4", 8080)},
        {("172.18.0.4", 8080)},
        set(),
        {("172.18.0.4", 8080)},
        set(),
    ]


def test_a_mirror_keeps_addresses_seen_within_an_hour_and_a_failure_renews_nothing() -> None:
    cdn = "cdn.example.com"
    got = check_rounds(
        [Entry(cdn, 443, cdn=True)],
        [
            (0, {cdn: {"1.1.1.1"}}),
            (1800, {cdn: {"2.2.2.2"}}),
            (3000, {cdn: FAIL}),
            (KEEP, {cdn: FAIL}),
            (1800 + KEEP, {cdn: FAIL}),
            (1800 + KEEP + 60, {cdn: {"3.3.3.3"}}),
        ],
    )
    assert got == [
        {("1.1.1.1", 443)},
        {("1.1.1.1", 443), ("2.2.2.2", 443)},
        {("1.1.1.1", 443), ("2.2.2.2", 443)},
        {("2.2.2.2", 443)},
        set(),
        {("3.3.3.3", 443)},
    ]


def test_a_mirror_whose_name_no_longer_exists_is_revoked_at_once() -> None:
    cdn = "mirror.internal"
    got = check_rounds(
        [Entry(cdn, 443, cdn=True), Entry("other.internal", 443, cdn=True)],
        [
            (0, {cdn: {"10.0.0.1"}, "other.internal": {"10.0.0.9"}}),
            (60, {cdn: {"10.0.0.2"}, "other.internal": {"10.0.0.9"}}),
            # 名字不存在（权威的否定）：这个名单项自己的地址全部撤销，不等一小时；
            # 别的名单项不受影响。
            (120, {cdn: set(), "other.internal": {"10.0.0.9"}}),
            (180, {cdn: {"10.0.0.3"}, "other.internal": {"10.0.0.9"}}),
        ],
    )
    assert got == [
        {("10.0.0.1", 443), ("10.0.0.9", 443)},
        {("10.0.0.1", 443), ("10.0.0.2", 443), ("10.0.0.9", 443)},
        {("10.0.0.9", 443)},
        {("10.0.0.3", 443), ("10.0.0.9", 443)},
    ]


def test_terms_start_when_a_lookup_returns_and_expiry_is_judged_when_the_round_ends() -> None:
    # 旧授权第 180 秒到期；刷新在第 179 秒开始，解析慢、第 181 秒才失败返回：
    # 这一轮的规则里不能再有它。
    now = [0.0]
    answers: list[set[str] | None] = [{"172.18.0.3"}, None, {"172.18.0.3"}]

    def lookup(host: str, port: int) -> set[str]:
        answer = answers.pop(0)
        now[0] += 2
        if answer is None:
            raise OSError("Temporary failure in name resolution")
        return answer

    grants = firewall.Grants([Entry("sfly", 8080)], lookup, lambda: now[0])
    now[0] = -2  # 第一次解析在第 0 秒返回：期限到第 180 秒。
    assert grants.allowed() == {("172.18.0.3", 8080)}
    now[0] = 179
    assert grants.allowed() == set()
    # 成功的解析按返回的时刻续期：第 300 秒开始、第 302 秒返回，期限到第 482 秒。
    now[0] = 300
    assert grants.allowed() == {("172.18.0.3", 8080)}
    assert grants.expiry == {(Entry("sfly", 8080), "172.18.0.3"): 302 + GRACE}


def test_entries_sharing_a_port_are_granted_independently() -> None:
    # 同一个端口的两项：一项撤销不影响另一项解析到的地址。
    got = check_rounds(
        [Entry("a.internal", 443), Entry("b.internal", 443)],
        [
            (0, {"a.internal": {"10.0.0.1"}, "b.internal": {"10.0.0.2"}}),
            (60, {"a.internal": set(), "b.internal": {"10.0.0.2"}}),
        ],
    )
    assert got[-1] == {("10.0.0.2", 443)}


def raising(code: int) -> Callable[..., object]:
    def getaddrinfo(*_: object) -> object:
        raise socket.gaierror(code, "x")

    return getaddrinfo


def test_a_missing_name_is_an_empty_answer_and_other_failures_raise(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(firewall.socket, "getaddrinfo", raising(socket.EAI_NONAME))
    assert firewall.resolve("gone.internal", 80) == set()
    monkeypatch.setattr(firewall.socket, "getaddrinfo", raising(socket.EAI_AGAIN))
    with pytest.raises(OSError):
        firewall.resolve("flaky.internal", 80)


# ---- 启动顺序 ----


def test_startup_writes_deny_rules_then_the_allowlist_and_only_then_answers_ready() -> None:
    events: list[str] = []

    def resolving(host: str, port: int) -> set[str]:
        events.append(f"resolve {host}")
        return {"172.18.0.3"}

    def write(command: str, rules: str) -> None:
        allowed = [line for line in rules.splitlines() if "--dport" in line]
        events.append(f"{command} {len(allowed)}")

    grants = firewall.Grants([Entry("sfly", 8080)], resolving)
    firewall.run(
        grants, write, lambda: events.append("ready"), lambda _: events.append("wait"), rounds=1
    )
    assert events == [
        # 两种地址族先只放行回环（解析名单要时间，这期间什么也出不去）。
        "ip6tables-restore 0",
        "iptables-restore 0",
        "resolve sfly",
        "iptables-restore 1",
        # 完整的规则写好之后才应答就绪；工作台入口等的就是它。
        "ready",
        "wait",
        "ip6tables-restore 0",
        "resolve sfly",
        "iptables-restore 1",
    ]


def test_while_a_name_cannot_be_resolved_the_next_round_comes_sooner(
    capsys: pytest.CaptureFixture[str],
) -> None:
    # 启动时 DNS 不通（#832）：一个地址都没放行。DNS 恢复之后几秒内放行，不用干等 60 秒；
    # 解析得了之后回到每 60 秒一轮。同一个名字接着失败只记一次日志。
    answers: list[set[str] | None] = [None, None, {"104.16.0.1"}, {"104.16.0.1"}]

    def lookup(host: str, port: int) -> set[str]:
        answer = answers.pop(0)
        if answer is None:
            raise OSError("Temporary failure in name resolution")
        return answer

    written: list[int] = []
    waits: list[float] = []

    def write(command: str, rules: str) -> None:
        if command == "iptables-restore":
            written.append(sum("--dport" in line for line in rules.splitlines()))

    grants = firewall.Grants([Entry("astral.sh", 443, cdn=True)], lookup)
    firewall.run(grants, write, lambda: None, waits.append, rounds=3)
    # 先只放行回环；第 0 轮、第 1 轮解析不了（没有放行）；第 2 轮解析得了；第 3 轮照常。
    assert written == [0, 0, 0, 1, 1]
    assert waits == [firewall.RETRY_SECONDS, firewall.RETRY_SECONDS, firewall.REFRESH_SECONDS]
    err = capsys.readouterr().err
    assert err.count("这一轮解析不了 astral.sh") == 1
    assert "解析得了之前每 5 秒再试" in err
    assert "astral.sh 又解析得了" in err


def test_a_failing_rule_write_never_answers_ready() -> None:
    def write(command: str, rules: str) -> None:
        raise firewall.subprocess.CalledProcessError(1, command)

    ready: list[str] = []
    with pytest.raises(firewall.subprocess.CalledProcessError):
        firewall.run(firewall.Grants([]), write, lambda: ready.append("ready"), rounds=0)
    assert ready == []


# ---- 探测（#498）：测量方是出网名单这个进程，只接受控制面的连接 ----


def listening() -> tuple[socket.socket, int]:
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen()
    return server, server.getsockname()[1]


def closed_port() -> int:
    server, port = listening()
    server.close()
    return port


def test_dial_tells_open_closed_and_unmeasured_apart(monkeypatch: pytest.MonkeyPatch) -> None:
    # 回环段的数字地址是 error（会连到工作台自己），这里经域名 localhost 连本机的端口。
    server, port = listening()
    try:
        assert firewall.dial(f"localhost:{port}") == "open"
        assert firewall.dial(f"localhost:{closed_port()}") == "closed"
    finally:
        server.close()

    def failing(error: OSError) -> Callable[..., object]:
        def connect(*_: object) -> object:
            raise error

        return connect

    for error, result in (
        (TimeoutError(), "closed"),
        (OSError(firewall.errno.EHOSTUNREACH, "x"), "closed"),
        (OSError(firewall.errno.ENETUNREACH, "x"), "closed"),
        (OSError(firewall.errno.EMFILE, "x"), "error"),
        (OSError(firewall.errno.ENOBUFS, "x"), "error"),
        (socket.gaierror(socket.EAI_NONAME, "x"), "error"),
    ):
        monkeypatch.setattr(firewall.socket, "create_connection", failing(error))
        assert firewall.dial("10.0.0.9:50052") == result


def test_a_batch_mixing_good_and_bad_targets_keeps_count_and_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 目标是别的项目的 Agent 自报的地址，什么文字都可能有：坏的记 error、不去连，好的照常测。
    dialed: list[tuple[str, int]] = []

    def connect(address: tuple[str, int], timeout: float) -> socket.socket:
        dialed.append(address)
        if address[0] == "closed.internal":
            raise ConnectionRefusedError
        return socket.socket()

    monkeypatch.setattr(firewall.socket, "create_connection", connect)
    targets = [
        "open.internal:50052",
        f"{'a' * 64}.internal:50052",  # 标签超长（IDNA 编码会抛 UnicodeError）
        "a..b:50052",  # 空标签
        "[fd00::1]:50052",  # IPv6
        "fd00::1:50052",
        "open.internal:70000",  # 端口越界
        "0x7f.1:50052",  # 数字写法的地址
        "2130706433:50052",
        "127.0.0.1:50052",  # 回环段：会连到工作台自己
        "127.8.9.10:50052",
        "closed.internal:50052",
        "10.0.0.9:50052",
        "",
    ]
    assert [firewall.dial(t) for t in targets] == [
        "open",
        *["error"] * 9,
        "closed",
        "open",
        "error",
    ]
    assert dialed == [("open.internal", 50052), ("closed.internal", 50052), ("10.0.0.9", 50052)]


def post(port: int, body: bytes, headers: dict[str, str] | None = None) -> tuple[int, object]:
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/probe", data=body, method="POST", headers=headers or {}
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())


def raw(port: int, data: bytes = b"", wait: float = 30) -> bytes:
    """连上去（可选发一点），读到对面关为止；`wait` 秒内对面没关就抛 TimeoutError。"""
    with socket.create_connection(("127.0.0.1", port), wait) as conn:
        if data:
            conn.sendall(data)
        chunks = []
        try:
            while chunk := conn.recv(65536):
                chunks.append(chunk)
        except ConnectionResetError:
            pass  # 对面没读就关了：我们发的字节它没收
        return b"".join(chunks)


@pytest.fixture
def probe_server() -> Any:
    """一个探测服务和它认的来源（测试里改它：控制面在不在本机）。"""
    sources: set[str] = {"127.0.0.1"}
    server = firewall.serve_probe(lambda: set(sources), port=0)
    yield server, sources
    server.shutdown()
    server.server_close()


def test_the_probe_answers_the_control_plane_in_order(probe_server: Any) -> None:
    server, _ = probe_server
    port = server.server_address[1]
    listener, open_port = listening()
    try:
        targets = [f"localhost:{open_port}", f"localhost:{closed_port()}", "x", "127.0.0.1:1"]
        assert post(port, json.dumps({"targets": targets}).encode()) == (
            200,
            {"results": ["open", "closed", "error", "error"]},
        )
    finally:
        listener.close()
    too_many = json.dumps({"targets": ["x:1"] * (firewall.PROBE_MAX_TARGETS + 1)}).encode()
    assert post(port, too_many)[0] == 400
    assert post(port, b"not json")[0] == 400
    assert post(port, b'{"targets": [1]}')[0] == 400


@pytest.mark.parametrize(
    "length",
    ["+15", "1_5", "١٥", "-1", "0x0f", "1 5", "", "0", "99999999999", "9" * 19, "9" * 5000],
)
def test_a_bad_length_header_is_a_plain_400(probe_server: Any, length: str) -> None:
    server, _ = probe_server
    body = b'{"targets": []}'
    request = (
        b"POST /probe HTTP/1.1\r\nHost: x\r\nConnection: close\r\n"
        + f"Content-Length: {length}\r\n\r\n".encode()
        + body
    )
    assert raw(server.server_address[1], request).startswith(b"HTTP/1.0 400")


def test_a_length_header_with_surrounding_spaces_is_read(probe_server: Any) -> None:
    server, _ = probe_server
    request = (
        b"POST /probe HTTP/1.1\r\nHost: x\r\nConnection: close\r\n"
        b"Content-Length:  15 \r\n\r\n" + b'{"targets": []}'
    )
    assert raw(server.server_address[1], request).startswith(b"HTTP/1.0 200")


def test_other_sources_are_closed_before_any_byte_is_read(probe_server: Any) -> None:
    server, sources = probe_server
    port = server.server_address[1]
    # 来源不在授权表里（比如工作台自己）：一个字节也不发，连接也马上被关；没有任何应答。
    # 两秒内就被关（放进来的话，没发完的请求要等十秒的读取期限）。
    sources.clear()
    assert raw(port, wait=2) == b""
    assert raw(port, b"POST /probe HTTP/1.1\r\n", wait=2) == b""
    # 之后控制面的请求照常得到应答。
    sources.add("127.0.0.1")
    assert post(port, b'{"targets": []}') == (200, {"results": []})


def test_a_slow_request_times_out_and_the_next_is_answered(
    probe_server: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    server, _ = probe_server
    monkeypatch.setattr(firewall.Probe, "timeout", 0.5)
    port = server.server_address[1]
    # 只发半个请求头就不动了：读请求的期限到了就关掉，不一直占着唯一的处理线程。
    assert raw(port, b"POST /probe HTTP/1.1\r\nContent-") == b""
    assert post(port, b'{"targets": []}') == (200, {"results": []})


def test_the_probe_port_is_taken_before_ready_is_answered() -> None:
    events: list[str] = []
    start = firewall.serving(
        lambda: set(), lambda _allowed: events.append("probe"), lambda: events.append("ready")
    )
    start()
    assert events == ["probe", "ready"]

    # 探测端口绑不上（被占了）：抛错，不应答就绪（进程退出，容器按 restart 策略重来）。
    taken = socket.socket()
    taken.bind(("0.0.0.0", 0))
    taken.listen()
    port = taken.getsockname()[1]
    events.clear()
    try:
        bind = firewall.serving(
            lambda: set(),
            lambda allowed: firewall.serve_probe(allowed, port=port),
            lambda: events.append("ready"),
        )
        with pytest.raises(OSError):
            bind()
        assert events == []
    finally:
        taken.close()


def test_the_control_plane_sources_come_from_the_grants_table() -> None:
    sfly = Entry("sfly", 8080)
    now = [0.0]
    grants = firewall.Grants([sfly], lambda host, port: {"172.18.0.3"}, lambda: now[0])
    assert grants.granted(sfly) == set()
    grants.allowed()
    assert grants.granted(sfly) == {"172.18.0.3"}
    assert grants.granted(Entry("other", 8080)) == set()
    assert grants.granted(None) == set()
    now[0] = GRACE  # 到期了：不再认它，哪怕还没到下一轮。
    assert grants.granted(sfly) == set()


def test_the_batch_size_matches_the_control_plane() -> None:
    # 控制面按这个数分批（apps/server/src/sessions/workbench-exposure.ts）。
    source = (SCRIPT.parents[2] / "apps/server/src/sessions/workbench-exposure.ts").read_text()
    assert f"PROBE_BATCH = {firewall.PROBE_MAX_TARGETS:_}" in source
