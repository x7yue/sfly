"""命令行访问控制面的公共部分：地址、令牌、`x-sfly-client`、HTTP 请求（只用标准库）和错误解析。

所有操作平台的命令都经 `Client` 发请求，不各自拼请求头、不各自处理错误：
- 地址：`--server` > `SFLY_SERVER` > `$SFLY_HOME/agent.env` 的 `SFLY_CONTROL_PLANE_URL` > 默认地址，
  和 `sfly publish` 共用 `home.control_plane_url`；
- 令牌：`SFLY_API_TOKEN` > 凭据文件里这台控制面的（`sfly login` 写的，见 `credentials.py`），
  放进 `Authorization: Bearer`，身份由令牌决定；没有令牌时照样发请求，控制面返回 401（见下）；
- 项目（路径 `/projects/<项目>/…` 里的）：`SFLY_PROJECT` > 登录时记下的（只在令牌来自凭据文件时用：
  `SFLY_API_TOKEN` 的令牌不是那次登录的）> `default`（#499）；
- 每个请求都带 `x-sfly-client: sfly-cli/<版本>`；在 AI 编程助手里运行时再追加 ` agent/<名称>`；
- 控制面在所有响应上带 `x-sfly-time`（控制面的当前时间，ADR 0018）；
  `Client.control_plane_time` 是最近一次响应带来的，命令里要算「已多久」时用它，不用本机时间；
- 控制面在所有响应上带 `x-sfly-version`；与命令行版本不一致时在 stderr 告警一次，命令照常执行；
- 令牌不跟着重定向走：重定向到不同的源（协议、主机、端口任一不同）时去掉 `Authorization`
  （控制面前面的反向代理、单点登录网关、任何一处开放重定向都不该把令牌转给别的主机）；
- 在不是本机的 `http://` 地址上带令牌、或者（`sfly login`）要发账号密码时，
  发之前提示一次（令牌和密码在网络上是明文）；
- 连不上控制面抛 `CliError("unreachable", …)`，控制面返回错误抛 `ApiError`（沿用控制面的错误码）；
  401（没有登录、令牌失效或被吊销）的错误信息写明 `sfly login`，下一步也是它；
- 待批准的操作（#496）按 HTTP 状态码认：回 202、并且接口在路由清单里标了 `approvable` 时，
  `request` 抛 `PendingApproval`（请求没有执行），由命令的外壳输出「等人批准」。不看响应体的字段：
  批准、拒绝的 200 也带着 `pending_operation`；没标 `approvable` 的接口回 202 也不算。
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from datetime import datetime
from email.message import Message
from functools import cache, partial
from http.client import HTTPException, HTTPResponse
from typing import IO, Any

from sfly import __version__
from sfly.cli import credentials, project_record
from sfly.cli.errors import CliError
from sfly.cli.home import control_plane_url
from sfly.cli.output import write
from sfly.cli.routes import Route, load_routes, resolve
from sfly.cli.safe_text import printable

CLIENT_HEADER = "x-sfly-client"
VERSION_HEADER = "x-sfly-version"
TIME_HEADER = "x-sfly-time"

# 控制面不可达、版本告警提示里引用的取值说明。
ADDRESS_HELP = (
    "地址按 --server、SFLY_SERVER、$SFLY_HOME/agent.env 的 SFLY_CONTROL_PLANE_URL 的顺序取值"
)

_AGENT_NAME_MAX = 64

# 401 的提示：没有登录、令牌失效或被吊销时都是它。
LOGIN_HINT = "sfly login"
SESSION_TOKEN_PREFIX = "sfly_ses_"
"""会话令牌（平台的工作台上助手用的，控制面按会话签发）的前缀。"""
SESSION_ID_ENV = "SFLY_SESSION_ID"
PROJECT_ENV = "SFLY_PROJECT"
DEFAULT_PROJECT = "default"
UNAUTHORIZED_TIP = (
    "没有登录，或者令牌已失效、已被吊销：运行 sfly login 登录"
    "（脚本、CI 里设置环境变量 SFLY_API_TOKEN）"
)

# 读响应（下载、事件流、接口原样输出）时每次读多少字节。
READ_CHUNK = 64 * 1024


def is_local_host(host: str) -> bool:
    """主机名是不是「本机」：`localhost`，和环回地址（`127.0.0.0/8` 整段、`::1`）。
    `0.0.0.0` 不算：它不是一个能连的地址，写成它多半是配错了，照旧提示。
    主机名不解析（本机的主机名、局域网地址照旧提示：多一行提示没有害处）。"""
    host = host.lower().rstrip(".")
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def origin_of(url: str) -> tuple[str, str, int | None]:
    """地址的源：（协议, 主机, 端口）；端口没写时按协议的默认端口。大小写不敏感。"""
    parts = urllib.parse.urlsplit(url)
    scheme = parts.scheme.lower()
    port = parts.port or {"http": 80, "https": 443}.get(scheme)
    return scheme, (parts.hostname or "").lower(), port


def without_userinfo(address: str) -> str:
    """写给人看的地址：去掉用户名段（`用户名:密码@`）。`--server`、`SFLY_SERVER` 里可以带用户名和
    密码，报错、提示里写地址的地方都经过这里。没写协议的地址（漏了 `http://`）也一样：到第一个
    `/`、`?`、`#` 为止是主机那一段，去掉其中最后一个 `@` 之前的部分；没有 `@` 的原样返回。
    和 Agent 的 `without_userinfo`（`agent/src/secret.rs`）同一个规则。"""
    scheme, separator, rest = address.partition("://")
    if not separator:
        scheme, rest = "", address
    end = next((i for i, char in enumerate(rest) if char in "/?#"), len(rest))
    authority, tail = rest[:end], rest[end:]
    if "@" not in authority:
        return address
    host = authority.rsplit("@", 1)[1]
    return f"{scheme}{separator}{host}{tail}"


def has_userinfo(address: str) -> bool:
    return without_userinfo(address) != address


def address_problem(address: str) -> str | None:
    """控制面地址里带着用户名段时的说明（地址用去掉用户名段的写法）；没有问题时为 None。
    Python 的 HTTP 客户端不支持地址里的用户名和密码（`http://用户名:密码@主机` 连不上，不带端口时
    还会把原文写进异常），所以带了就在发任何请求之前报错。"""
    if not has_userinfo(address):
        return None
    return (
        f"控制面地址里不要带用户名和密码（{without_userinfo(address)}）："
        "用 SFLY_API_TOKEN 或 sfly login 提供身份"
    )


def check_address(address: str) -> None:
    """地址里带用户名段就抛 `CliError`（还没有发出任何请求）。"""
    if (problem := address_problem(address)) is not None:
        raise CliError(
            "address_has_userinfo",
            problem,
            next="sfly login（脚本、CI 里设置环境变量 SFLY_API_TOKEN）",
        )


_USERINFO_IN_TEXT = re.compile(r"(?<=://)[^\s/@'\"]*@|(?<=')[^\s/@']*@(?=[^\s']*')")


def scrub_userinfo(text: str) -> str:
    """底层异常的原文里可能带着地址里的用户名段（`://用户名:密码@主机`，或 `http.client` 的
    「nonnumeric port: '密码@主机'」）：写给人看之前去掉。"""
    return _USERINFO_IN_TEXT.sub("", text)


class _KeepTokenOnSameOrigin(urllib.request.HTTPRedirectHandler):
    """跟随重定向，但重定向到不同的源时去掉 `Authorization`：urllib 默认把请求头原样带到新地址。"""

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is not None and origin_of(new.full_url) != origin_of(req.full_url):
            for name in [k for k in new.headers if k.lower() == "authorization"]:
                del new.headers[name]
            for name in [k for k in new.unredirected_hdrs if k.lower() == "authorization"]:
                del new.unredirected_hdrs[name]
        return new


_OPENER = urllib.request.build_opener(_KeepTokenOnSameOrigin)


def detect_ai_agent(environ: Mapping[str, str]) -> str | None:
    """当前是否在 AI 编程助手里运行，返回它的名称（规则与 gh 一致）：`AI_AGENT` 有值时用它；
    `CLAUDECODE` 表示 `claude-code`；`CODEX_` 开头的环境变量表示 `codex`；都没有时为 None。
    名称会被整理成请求头里安全的短标识（只留字母、数字、`.`、`_`、`-`）。"""
    if name := _header_token(environ.get("AI_AGENT", "")):
        return name
    if environ.get("CLAUDECODE"):
        return "claude-code"
    if any(key.startswith("CODEX_") for key in environ):
        return "codex"
    return None


def _header_token(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "-", value.strip()).strip("-")[:_AGENT_NAME_MAX]


def client_tag(ai_agent: str | None) -> str:
    """`x-sfly-client` 的值：`sfly-cli/<版本>`，在 AI 编程助手里时追加 ` agent/<名称>`。"""
    tag = f"sfly-cli/{__version__}"
    return f"{tag} agent/{ai_agent}" if ai_agent else tag


class ApiError(CliError):
    """控制面返回了错误响应。`code`、`message` 来自响应体 `{ error: { code, message, details? } }`，
    不是这个格式时为 `http_<状态码>`；`details` 是响应体里的 details（没有时为 None）。"""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        details: Any = None,
        next: str | None = None,
    ) -> None:
        super().__init__(code, message, next)
        self.status = status
        self.details = details

    def replace(self, *, message: str | None = None, next: str | None = None) -> ApiError:
        """换掉说明或下一步的副本（状态码、错误码、details 不变）；没给的字段沿用原来的。"""
        return ApiError(
            self.status,
            self.code,
            self.message if message is None else message,
            self.details,
            self.next if next is None else next,
        )


class PendingApproval(Exception):
    """控制面回了 HTTP 202，并且接口在路由清单里标了 `approvable`：会话令牌越权，请求没有执行，
    存成了一条待批准的操作（#496），等有权限的人批准。

    **是不是待批准的操作只由状态码和接口决定**（`accept_pending`），之后读正文、解析、取 ID 都只是
    补信息：
    读不完、不是 JSON、缺 ID 各自写成一句诊断（`problem`），仍然是待批准的操作（退出码 7），只是给
    不出查结果的命令。
    `raw` 是读到的正文的字节（`sfly api` 原样输出它），`accepted` 是解析出来的 JSON（解析不了时为
    None）。

    不是 `CliError`：命令没有出错，只是要等人。命令的外壳（`session.command`）
    把它输出成「等人批准」，退出码 `EXIT_PENDING_APPROVAL`；
    handler 里 `except CliError` 的地方拦不住它。"""

    def __init__(
        self, method: str, path: str, raw: bytes, accepted: Any, problem: str | None
    ) -> None:
        self.raw = raw
        self.accepted = accepted
        operation = accepted.get("pending_operation") if isinstance(accepted, dict) else None
        self.operation: dict[str, Any] = operation if isinstance(operation, dict) else {}
        if problem is None and not (self.operation_id and self.session_id):
            problem = "响应体里没有操作 ID 和会话 ID"
        self.problem: str | None = (
            None
            if problem is None
            else f"控制面回了 202（待批准的操作），但{problem}（{method} {path}），"
            "查不了结果：请到控制台的会话页看"
        )
        super().__init__(f"待批准的操作 {self.operation_id or '（没有 ID）'}")

    @property
    def operation_id(self) -> str | None:
        value = self.operation.get("id")
        return value if isinstance(value, str) and value else None

    @property
    def session_id(self) -> str | None:
        value = self.operation.get("session_id")
        return value if isinstance(value, str) and value else None

    @property
    def wait_command(self) -> str | None:
        """查结果的命令；响应体里没有 ID 时为 None。"""
        if self.problem is not None:
            return None
        return f"sfly operation wait {self.session_id} {self.operation_id}"


@cache
def _routes() -> list[Route]:
    return load_routes()


def is_approvable(method: str, path: str) -> bool:
    """`method path`（实际的路径，不含 `/api` 前缀）在路由清单里是不是标了 `approvable` 的接口。"""
    route = resolve(_routes(), method.upper(), path.split("?", 1)[0]).route
    return route is not None and route.approvable is not None


def accept_pending(method: str, path: str, response: HTTPResponse) -> PendingApproval | None:
    """这个成功的响应是不是待批准的操作：**只看** HTTP 状态码 202 和接口有没有标 `approvable`，拿
    到状态码就定了；
    别的状态码（包括批准、拒绝的 200，它们也带着 `pending_operation`）、没标的接口都不是，返回 Non
    e，正文一个字节也不读。
    是的话再读正文补信息：读不完（连接断了）、不是 JSON、缺 ID 都写进 `PendingApproval.problem`，
    不抛错。
    普通命令（`Client.request`）和 `sfly api` 都经这一处判断。"""
    if response.status != 202 or not is_approvable(method, path):
        return None
    chunks: list[bytes] = []
    problem: str | None = None
    try:
        while chunk := response.read(READ_CHUNK):
            chunks.append(chunk)
    except (OSError, HTTPException):
        problem = "读响应体时连接断了"
    # 带长度的响应读到的比声明的少：`read` 不报错、返回空，看还差多少（和 `sfly api` 的 `_require_
    # complete` 一样）。
    if problem is None and getattr(response, "length", None):
        problem = "读响应体时连接断了"
    raw = b"".join(chunks)
    accepted: Any = None
    if problem is None:
        try:
            accepted = json.loads(raw) if raw else None
        except ValueError:
            problem = "响应体不是 JSON"
    return PendingApproval(method, path, raw, accepted, problem)


class Client:
    def __init__(
        self,
        server: str,
        *,
        token: str | None = None,
        sends_password: bool = False,
        session_id: str | None = None,
        project: str = DEFAULT_PROJECT,
        project_source: str = "default",
        project_lookup: Callable[[], str | None] | None = None,
        ai_agent: str | None = None,
        stderr: IO[str] | None = None,
        timeout: float = 30.0,
    ) -> None:
        self.server = server.rstrip("/")
        self.token = token
        """身份由它决定：请求带 `Authorization: Bearer`；没有令牌时控制面返回 401。"""
        self.session_id = session_id
        """令牌所属的会话（`SFLY_SESSION_ID`，工作台上控制面设好）：会话令牌的 `latest` 按它找。"""
        self._project = project
        self._project_source = project_source
        self._project_lookup = project_lookup
        """读登录时记下的项目（读不了时抛 `RecordUnreadable`）；没有环境变量指定项目时才有。
        用到项目的那一刻才读：不用项目的命令、`sfly project use`（整份替换记录）都不读它。"""
        self.sends_password = sends_password
        """要把账号密码发给控制面（`sfly login` 换令牌，不带令牌）：往明文地址发之前也提示。"""
        self.ai_agent = ai_agent
        self.timeout = timeout
        self._stderr = stderr
        self._warned_version = False
        self._warned_plain_http = False
        self._owner_name: str | None = None
        self.control_plane_time: datetime | None = None
        """最近一次响应的 `x-sfly-time`（控制面时间）；还没有响应或响应不带它时为 None。"""

    @classmethod
    def from_options(
        cls,
        server: str | None,
        *,
        environ: Mapping[str, str] = os.environ,
    ) -> Client:
        """按命令行选项、环境变量、凭据文件和 `agent.env` 创建（取值顺序见模块说明）。"""
        url = control_plane_url(server)
        resolved = credentials.resolve_token(url, environ)
        if resolved is not None and resolved.source == "file":
            # 凭据文件被改成别人可读（备份、拷贝、手工 chmod）：令牌可能已经被别人看到，提示一次。
            if loose := credentials.loose_permissions():
                write(
                    f"警告：凭据文件 {credentials.credentials_path()} 的权限是 {loose}，"
                    "别人也读得到里面的令牌："
                    f"运行 chmod 600 {credentials.credentials_path()}；"
                    "令牌可能已经泄露的话，sfly logout 后重新 sfly login",
                    sys.stderr,
                )
        project = environ.get(PROJECT_ENV, "").strip()
        lookup: Callable[[], str | None] | None = None
        if not project and resolved is not None and resolved.stored is not None:
            lookup = partial(project_record.recorded, url, resolved.stored)
        client = cls(
            url,
            token=resolved.token if resolved else None,
            session_id=environ.get(SESSION_ID_ENV, "").strip() or None,
            project=project or DEFAULT_PROJECT,
            project_source="env" if project else "default",
            project_lookup=None if project else lookup,
            ai_agent=detect_ai_agent(environ),
        )
        return client

    def _resolve_project(self) -> None:
        """第一次用到项目时读登录时记下的（只读一次）；读不了时报错，不悄悄换成 `default`。"""
        lookup = self._project_lookup
        if lookup is None:
            return
        recorded = lookup()
        self._project_lookup = None
        if recorded:
            self._project, self._project_source = recorded, "login"

    @property
    def project(self) -> str:
        """路径里的项目（`/projects/<项目>/…`）：`SFLY_PROJECT` > 登录时记下的 > `default`。
        记下的项目读不了时报错（不悄悄换成 `default`，命令会作用到另一个项目上）；
        用不到项目的命令不受影响。"""
        self._resolve_project()
        return self._project

    @property
    def project_source(self) -> str:
        """项目是从哪里来的：`env`（`SFLY_PROJECT`）、`login`（登录时记下的）或 `default`。"""
        self._resolve_project()
        return self._project_source

    @property
    def project_from_env(self) -> bool:
        """项目是 `SFLY_PROJECT` 指定的（不读登录时记下的）。"""
        return self._project_lookup is None and self._project_source == "env"

    def headers(self) -> dict[str, str]:
        """每个请求都带的请求头：有令牌时是 `Authorization: Bearer`，身份由令牌决定。"""
        headers = {CLIENT_HEADER: client_tag(self.ai_agent), "Accept": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        return headers

    def in_project(self, path: str, project: str | None = None) -> str:
        """项目下的路径：`/agents` → `/projects/<项目>/agents`；`project` 不写用 `self.project`。"""
        return f"/projects/{segment(project or self.project)}{path}"

    @property
    def session_token(self) -> bool:
        return self.token is not None and self.token.startswith(SESSION_TOKEN_PREFIX)

    def owner_name(self) -> str:
        """「自己」在运行记录里的名字（`latest` 用它找自己触发的最近一次运行）：令牌所属用户的显示名
        （问控制面一次，之后记着）。只有个人令牌问得了所属用户，别的令牌抛 `CliError`；
        没有令牌时照样问，控制面返回 401（错误信息写明 `sfly login`）。"""
        if self._owner_name is None:
            try:
                listing = self.get("/account/tokens")
            except ApiError as error:
                if error.status == 403:
                    raise CliError(
                        "token_without_user",
                        "这个令牌不是个人令牌（例如项目令牌，它没有所属的用户），"
                        "没有「自己触发的运行」可言：给出运行的 id，或用 sfly login 换成个人令牌",
                    ) from None
                raise
            self._owner_name = str(listing["user"]["display_name"])
        return self._owner_name

    def note_plain_http(self, to: IO[str] | None = None) -> None:
        """带着令牌、或者要发账号密码（`sfly login`）往不是本机的 `http://` 地址发请求：提示一次
        （令牌和密码在网络上是明文）。第一次 `sfly login` 还没有令牌，发出去的是密码，也要提示。
        每个请求发出之前都会调用；`sfly login` 在读密码**之前**先调用一次，
        想放弃的人不用输完密码才看到（提示只出一次）。"""
        if self._warned_plain_http:
            return
        what = "令牌" if self.token else "密码" if self.sends_password else None
        if what is None:
            return
        scheme, host, _ = origin_of(self.server)
        if scheme != "http" or is_local_host(host):
            return
        self._warned_plain_http = True
        write(
            f"警告：{self.shown_server} 是 http 地址，{what}会以明文发送，网络上的人看得到："
            "有条件的话用 https 地址访问控制面",
            to or self._stderr or sys.stderr,
        )

    def url(self, path: str, query: Mapping[str, Any] | None = None) -> str:
        """控制面上 `path`（以 `/` 开头，参数已编码）加查询参数的完整地址；值为 None 的参数省略。"""
        return self._url(self.server, path, query)

    @property
    def shown_server(self) -> str:
        """控制面地址，写给人看的写法（去掉用户名段）。"""
        return without_userinfo(self.server)

    def shown_url(self, path: str, query: Mapping[str, Any] | None = None) -> str:
        """`url()`，写给人看的写法（报错、提示里的命令用它）。"""
        return self._url(self.shown_server, path, query)

    @staticmethod
    def _url(server: str, path: str, query: Mapping[str, Any] | None) -> str:
        url = f"{server}{path}"
        pairs = {k: _query_value(v) for k, v in (query or {}).items() if v is not None}
        return f"{url}?{urllib.parse.urlencode(pairs)}" if pairs else url

    def request(
        self,
        method: str,
        path: str,
        *,
        query: Mapping[str, Any] | None = None,
        body: Any = None,
        raw: bytes | None = None,
        headers: Mapping[str, str] | None = None,
        timeout: float | None = None,
    ) -> Any:
        """发一个 JSON 请求（`raw` 给了就发原样的字节），返回解析后的响应体（没有时为 None）。
        响应是待批准的操作（HTTP 202，并且接口标了 `approvable`）时抛 `PendingApproval`：
        请求没有执行，没有原来的响应可以返回。"""
        with self.open(
            method, path, query=query, body=body, raw=raw, headers=headers, timeout=timeout
        ) as response:
            # 先按状态码和接口判断待批准的操作（`accept_pending`），再碰正文：正文怎么坏都不影响退
            # 出码 7。
            if (pending := accept_pending(method, path, response)) is not None:
                raise pending
            try:
                raw = response.read()
            except (OSError, HTTPException) as error:
                raise self._unreachable(error) from None
        if not raw:
            return None
        try:
            return json.loads(raw)
        except ValueError:
            raise CliError(
                "invalid_response",
                f"控制面的响应不是 JSON（{method} {path}）",
                next=f"curl {self.shown_url('/health')}",
            ) from None

    def get(self, path: str, query: Mapping[str, Any] | None = None) -> Any:
        return self.request("GET", path, query=query)

    def open(
        self,
        method: str,
        path: str,
        *,
        query: Mapping[str, Any] | None = None,
        body: Any = None,
        raw: bytes | None = None,
        headers: Mapping[str, str] | None = None,
        timeout: float | None = None,
    ) -> HTTPResponse:
        """发请求并返回打开的响应（调用方负责关闭），给流式读取（SSE、下载）用；
        `body` 是 JSON 请求体，`raw` 是原样的字节（上传归档，Content-Type 由 `headers` 给）；
        失败时抛 `CliError`（连不上）或 `ApiError`（错误响应）。"""
        check_address(self.server)
        data = raw
        self.note_plain_http()
        send = {**self.headers(), **(headers or {})}
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            send["Content-Type"] = "application/json"
        request = urllib.request.Request(
            self.url(path, query), data=data, method=method, headers=send
        )
        try:
            response: HTTPResponse = _OPENER.open(request, timeout=timeout or self.timeout)
        except urllib.error.HTTPError as error:
            self._observe(error.headers)
            raise self._unauthorized(self._api_error(error)) from None
        except (urllib.error.URLError, OSError, HTTPException, ValueError) as error:
            reason = error.reason if isinstance(error, urllib.error.URLError) else error
            raise self._unreachable(reason) from None
        self._observe(response.headers)
        return response

    def _unreachable(self, reason: object) -> CliError:
        return CliError(
            "unreachable",
            f"无法连接控制面 {self.shown_server}：{scrub_userinfo(str(reason))}\n{ADDRESS_HELP}",
            next=f"curl {self.shown_url('/health')}",
        )

    def _observe(self, headers: Message[str, str]) -> None:
        """记下控制面时间；控制面版本和命令行不一致时在 stderr 告警一次（命令照常执行）。"""
        if sent := headers.get(TIME_HEADER):
            try:
                self.control_plane_time = datetime.fromisoformat(sent.replace("Z", "+00:00"))
            except ValueError:
                pass
        server_version = headers.get(VERSION_HEADER)
        if not server_version or server_version == __version__ or self._warned_version:
            return
        self._warned_version = True
        write(
            f"警告：sfly 命令行（{__version__}）与控制面（{printable(server_version)}）版本不一致，"
            "可能不兼容。升级：重新运行 install.sh --dev，"
            f'或在项目里 uv add --dev "sfly[cli]=={printable(server_version)}"',
            self._stderr or sys.stderr,
        )

    def _api_error(self, error: urllib.error.HTTPError) -> ApiError:
        text = error.read().decode("utf-8", "replace")
        status = error.code
        next_command = f"curl {self.shown_url('/health')}" if status >= 500 else None
        if parsed := parse_error_body(text):
            code, message, details = parsed
            return ApiError(status, code, message, details, next_command)
        snippet = text.strip()[:200]
        detail = f"：{snippet}" if snippet else ""
        return ApiError(
            status, f"http_{status}", f"控制面返回 HTTP {status}{detail}", None, next_command
        )

    def _unauthorized(self, error: ApiError) -> ApiError:
        """401：没有登录、令牌失效或被吊销，错误信息和下一步都写明 `sfly login`。
        登录名或密码不对（`invalid_credentials`）是另一回事，`sfly login` 自己处理，
        不加这条提示。"""
        if error.status != 401 or error.code == "invalid_credentials":
            return error
        return error.replace(message=f"{error.message}。{UNAUTHORIZED_TIP}", next=LOGIN_HINT)


def parse_error_body(text: str) -> tuple[str, str, Any] | None:
    """解析控制面的错误响应体 `{ error: { code, message, details? } }`，
    返回 (code, message, details)；不是这个格式时返回 None。"""
    try:
        error = json.loads(text).get("error")
    except (ValueError, AttributeError):
        return None
    if not isinstance(error, dict):
        return None
    code, message = error.get("code"), error.get("message")
    if not isinstance(code, str) or not isinstance(message, str):
        return None
    return code, message, error.get("details")


def segment(value: str) -> str:
    """路径里的一段（场景 id、运行 id……）编码后再拼进 `Client` 的 `path`。"""
    return urllib.parse.quote(value, safe="")


def _query_value(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)
