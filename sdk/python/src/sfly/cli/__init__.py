"""sfly 命令行入口：init / build / publish / dev / debug / skill update，
以及操作平台的 run / scenario / agent / package / api。

CLI 在开发者机器上运行，可以使用 `sfly[cli]` extra 中的第三方依赖；
这些依赖只在子命令执行时才导入，`import sfly.cli` 本身只用标准库。
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence
from pathlib import Path

from sfly import __version__
from sfly.cli import (
    agent,
    api,
    login,
    package,
    project,
    run_artifacts,
    run_exec,
    run_logs,
    run_query,
    run_results,
    scenario,
    secret,
)
from sfly.cli.home import DEFAULT_SERVER, control_plane_url, dev_socket
from sfly.cli.output import write
from sfly.cli.safe_text import printable


def _init(args: argparse.Namespace) -> int:
    from sfly.cli import dev_json
    from sfly.cli.init import InitError, init

    try:
        project = init(
            Path(args.directory), args.name, control_plane_url(args.server, DEFAULT_SERVER)
        )
    except InitError as error:
        if args.json:
            dev_json.emit(
                dev_json.error_event(
                    "invalid_arguments" if error.usage else "init_failed",
                    f"初始化失败：{error}",
                    "sfly init --help" if error.usage else None,
                )
            )
        else:
            write(f"初始化失败：{error}", sys.stderr)
        return 2 if error.usage else 1
    if args.json:
        dev_json.emit(dev_json.init_event(project))
        return 0
    write(f"已创建节点包目录 {project}")
    write(f"下一步：cd {project} && uv sync && uv run pytest")
    return 0


def _build(args: argparse.Namespace) -> int:
    from sfly.cli import dev_json
    from sfly.cli.build import BuildError, build

    try:
        archive = build(
            Path(args.package_dir).resolve(), Path(args.out).resolve() if args.out else None
        )
    except BuildError as error:
        if args.json:
            dev_json.emit(dev_json.error_event("build_failed", f"构建失败：{error}"))
        else:
            write(f"构建失败：{error}", sys.stderr)
        return 1
    if args.json:
        dev_json.emit(dev_json.build_event(archive))
    else:
        write(f"已生成节点包 {archive}")
    return 0


def _publish(args: argparse.Namespace) -> int:
    from sfly.cli import dev_json
    from sfly.cli.build import BuildError, build
    from sfly.cli.client import Client
    from sfly.cli.publish import PublishError, publish

    path = Path(args.path).resolve()
    try:
        archive = build(path) if path.is_dir() else path
        client = Client.from_options(args.server)
        result = publish(archive, client, args.project)
    except BuildError as error:
        if args.json:
            dev_json.emit(dev_json.error_event("build_failed", f"构建失败：{error}"))
        else:
            write(f"构建失败：{error}", sys.stderr)
        return 1
    except (PublishError, OSError) as error:
        # 控制面的错误信息是服务端的文字，打到终端之前过一遍（#670）。
        message = printable(f"发布失败：{error}")
        if args.json:
            dev_json.emit(dev_json.error_event("publish_failed", message))
        else:
            write(message, sys.stderr)
        return 1
    if args.json:
        dev_json.emit(dev_json.publish_event(result, args.project or client.project))
        return 0
    where = f" 到项目 {args.project}" if args.project else ""
    # 包名、版本是控制面回的（服务端的文字）：同样过一遍。
    write(
        printable(
            f"已发布 {result['name']}@{result['version']}{where}（sha256 {result['sha256']}）"
        )
    )
    return 0


def _dev(args: argparse.Namespace) -> int:
    from sfly.cli import dev_json
    from sfly.cli.build import BuildError
    from sfly.cli.dev import DevError, dev

    try:
        reply = dev(Path(args.package_dir).resolve(), dev_socket(args.socket))
    except BuildError as error:
        if args.json:
            dev_json.emit(dev_json.error_event("build_failed", f"构建失败：{error}"))
        else:
            write(f"构建失败：{error}", sys.stderr)
        return 1
    except (DevError, OSError) as error:
        output = getattr(error, "output", "")
        if output:
            write(output.rstrip(), sys.stderr)
        if args.json:
            dev_json.emit(dev_json.error_event("dev_failed", f"加载开发版本失败：{error}"))
        else:
            write(f"加载开发版本失败：{error}", sys.stderr)
        return 1
    if args.json:
        dev_json.emit(dev_json.dev_event(reply))
    else:
        write(reply.get("message", "已加载开发版本"))
    return 0


def _debug(args: argparse.Namespace) -> int:
    from sfly.cli import dev_json
    from sfly.cli.build import BuildError
    from sfly.cli.debug import EXIT_INVALID, DebugError, debug

    try:
        downloads = {ref: Path(path).absolute() for ref, path in args.download or []}
        agents = {}
        for spec in args.agent or []:
            name, sep, root = spec.partition("=")
            if not sep or not name or not root:
                raise DebugError(f"参数不合法：--agent 的格式是 <名称>=<目录>，收到 {spec!r}")
            agents[name] = Path(root).absolute()
        return debug(
            Path(args.package_dir).resolve(),
            args.node,
            args.params,
            args.grace,
            downloads=downloads,
            agents=agents,
            json_mode=args.json,
        )
    except DebugError as error:
        if args.json:
            dev_json.emit(
                dev_json.error_event("invalid_arguments", str(error), "sfly debug --help")
            )
        else:
            write(error, sys.stderr)
        return EXIT_INVALID
    except BuildError as error:
        if args.json:
            dev_json.emit(dev_json.error_event("scan_failed", f"扫描节点失败：{error}"))
        else:
            write(f"扫描节点失败：{error}", sys.stderr)
        return 1


def _skill_update(args: argparse.Namespace) -> int:
    from sfly.cli import dev_json
    from sfly.cli.skill import SkillError, update

    try:
        result = update(Path(args.package_dir).resolve(), force=args.force)
    except SkillError as error:
        if args.json:
            dev_json.emit(
                dev_json.error_event(
                    "skill_failed",
                    str(error),
                    "sfly skill update --help" if error.usage else None,
                )
            )
        else:
            write(error, sys.stderr)
        return 2 if error.usage else 1
    if args.json:
        dev_json.emit(dev_json.skill_update_event(result))
    else:
        for installed in result.updated:
            write(f"已更新 skill {installed.name}（sfly {__version__}）：{installed.path}")
    # 拒绝的原因（怎么处理）是提示，`--json` 时也写在标准错误。
    for refusal in result.refused:
        write(refusal.message, sys.stderr)
    return 1 if result.refused else 0


class _DeprecatedProjectOption(argparse.Action):
    """`--project` 是 `--package-dir` 的旧名：「项目」这个词留给多项目的租户（ADR 0029），
    旧名保留一个版本，用到时在 stderr 提示一次（stdout 不受影响）。
    之后 `--project` 用来选项目，所以这个版本里它不能表示别的意思。"""

    def __call__(
        self,
        parser: argparse.ArgumentParser,
        namespace: argparse.Namespace,
        values: str | Sequence[str] | None,
        option_string: str | None = None,
    ) -> None:
        if not getattr(namespace, "_warned_project_option", False):
            write(
                "提示：--project 已改名为 --package-dir（指节点包所在的目录）；"
                "旧名这个版本还能用，下个版本起 --project 用来选多项目里的项目。",
                sys.stderr,
            )
            namespace._warned_project_option = True
        setattr(namespace, self.dest, values)


def _add_json_option(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--json",
        action="store_true",
        help="标准输出只有一个 JSON 文档（结果或错误），进度、日志和提示仍走标准错误",
    )


def _add_package_dir_option(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--package-dir",
        default=".",
        metavar="节点包目录",
        help="节点包目录（默认当前目录）",
    )
    parser.add_argument(
        "--project",
        dest="package_dir",
        action=_DeprecatedProjectOption,
        metavar="节点包目录",
        help="--package-dir 的旧名，这个版本还能用（会提示），下个版本起 --project 用来选项目",
    )


def _run_group_hint(first: str) -> str:
    if first.startswith("-"):
        return "sfly run 的第一个参数应该是子命令。本地调试已改为 sfly debug <节点>。"
    return (
        f"sfly run 没有子命令 {first}。"
        f"本地调试已改为 sfly debug <节点>，原来的 sfly run {first} 请改用 sfly debug {first}。"
    )


def subcommands(parser: argparse.ArgumentParser) -> dict[str, argparse.ArgumentParser]:
    """parser 的子命令（没有子命令时是空的）。"""
    for action in parser._actions:
        if isinstance(action, argparse._SubParsersAction):
            return dict(action.choices)
    return {}


def build_parser() -> argparse.ArgumentParser:
    """sfly 的命令和子命令。文档里写的 sfly 命令对着它查（scripts/doc_commands.py）。"""
    parser = argparse.ArgumentParser(prog="sfly", description="sfly 命令行：开发节点包、操作平台")
    parser.add_argument("--version", action="version", version=f"sfly {__version__}")
    sub = parser.add_subparsers(dest="command")

    p_init = sub.add_parser(
        "init",
        help="创建节点包目录（uv 工程 + 控制面的镜像与 sfly 索引配置 + 示例节点 + 两份 skill）",
        description="用 uv init --lib --python 3.13 创建节点包目录，"
        "写入控制面的 PyPI 镜像、Python 下载镜像和 sfly 索引，"
        "加开发依赖（sfly[cli]、pytest、ruff）、一个示例节点及其单元测试，"
        "以及给 AI 编程助手的两份 skill：节点开发 sfly-node-dev、操作平台 sfly-platform"
        "（.agents/skills/<名称>/，.claude/skills/ 下是软链接）。"
        "退出码：成功 0，失败 1，包名不合法或目录非空 2。",
    )
    p_init.add_argument("directory", help="节点包目录（不存在或为空）")
    p_init.add_argument(
        "--name",
        help="包名（默认为目录名）：小写字母、数字、- 和 _，以字母或数字开头",
    )
    p_init.add_argument(
        "--server",
        help="控制面 HTTP 地址（默认 $SFLY_SERVER，其次 $SFLY_HOME/agent.env 的 "
        f"SFLY_CONTROL_PLANE_URL，都没有时 {DEFAULT_SERVER}）",
    )
    _add_json_option(p_init)
    p_init.set_defaults(func=_init)

    p_build = sub.add_parser("build", help="扫描 @node，构建 .sflypkg 节点包")
    p_build.add_argument(
        "package_dir",
        nargs="?",
        default=".",
        metavar="节点包目录",
        help="节点包目录（默认当前目录）",
    )
    p_build.add_argument("--out", help="输出目录（默认 <节点包目录>/dist）")
    _add_json_option(p_build)
    p_build.set_defaults(func=_build)

    p_publish = sub.add_parser(
        "publish",
        help="把节点包发布到控制面",
    )
    p_publish.add_argument(
        "path",
        nargs="?",
        default=".",
        help=".sflypkg 文件，或节点包目录（先构建再发布，默认当前目录）",
    )
    p_publish.add_argument(
        "--server",
        help="控制面 HTTP 地址（默认 $SFLY_SERVER，其次 $SFLY_HOME/agent.env 的 "
        f"SFLY_CONTROL_PLANE_URL，都没有时 {DEFAULT_SERVER}）",
    )
    p_publish.add_argument(
        "--project",
        help="发布到哪个项目：公共项目写 public（标准节点包放在这里，只有平台管理员能发布）；"
        "不写时是 $SFLY_PROJECT，其次 sfly login 时记下的项目，都没有时是默认项目 default",
    )
    _add_json_option(p_publish)
    p_publish.set_defaults(func=_publish)

    p_dev = sub.add_parser(
        "dev", help="让本机 sfly Agent 以可编辑方式加载本地源码目录，注册为 包名@dev"
    )
    p_dev.add_argument(
        "package_dir",
        nargs="?",
        default=".",
        metavar="节点包目录",
        help="节点包目录（默认当前目录）",
    )
    p_dev.add_argument(
        "--socket",
        help="本机 sfly Agent 的本地 socket（默认与 Agent 相同：SFLY_DEV_SOCKET，"
        "其次工作目录 SFLY_WORK_DIR 下的 agent.sock，环境变量优先于 $SFLY_HOME/agent.env；"
        "都没有时 $SFLY_HOME/work/agent.sock）",
    )
    _add_json_option(p_dev)
    p_dev.set_defaults(func=_dev)

    p_debug = sub.add_parser(
        "debug",
        help="本地调试：在当前节点包目录的环境里执行一个节点，打印输出、日志和指标",
        description="在当前节点包目录的环境里用 sfly Agent 同一个执行器执行一个节点"
        "（不经过控制面和 Agent）。产物和工作文件放在 <节点包目录>/.sfly/runs/<时间>-<节点>/。"
        "Ctrl-C 取消，再按一次立即杀掉。"
        "退出码：成功 0，节点失败 1，参数不合法 2，取消 130。",
    )
    p_debug.add_argument("node", help="节点名（@node 的 name，默认为函数名）")
    p_debug.add_argument(
        "--params",
        default="{}",
        metavar="JSON 或 @文件",
        help="节点的输入，JSON 对象（默认 {}）：JSON 文本，或 @文件 从文件读（@- 从标准输入读）",
    )
    _add_package_dir_option(p_debug)
    p_debug.add_argument(
        "--download",
        nargs=2,
        action="append",
        metavar=("产物引用", "文件"),
        help="节点用 ctx.artifacts.download 下载这个产物引用时，得到这个本地文件的内容"
        "（不访问网络）；可以重复给出",
    )
    p_debug.add_argument(
        "--agent",
        action="append",
        metavar="名称=目录",
        help="把一台 Agent 映射到本地目录：节点用 ctx.agent(名称) 访问它时，那台 Agent 上的绝对路径"
        "落在这个目录里；可以重复给出",
    )
    p_debug.add_argument(
        "--grace",
        type=float,
        default=10.0,
        help="取消时从 SIGTERM 到强制杀掉的宽限期，秒（默认 10）",
    )
    _add_json_option(p_debug)
    p_debug.set_defaults(func=_debug)

    p_run = sub.add_parser(
        "run",
        help="操作平台上的运行",
        description="操作平台上的运行。本地调试已改为 sfly debug <节点>。",
    )
    run_sub = p_run.add_subparsers(dest="run_command", metavar="子命令", required=True)
    run_exec.register(run_sub)
    run_logs.register(run_sub)
    run_artifacts.register(run_sub)
    run_query.register(run_sub)
    run_results.register(run_sub)

    p_skill = sub.add_parser(
        "skill", help="管理节点包目录里给 AI 编程助手的 skill（sfly-node-dev、sfly-platform）"
    )
    skill_sub = p_skill.add_subparsers(dest="skill_command", required=True)
    p_skill_update = skill_sub.add_parser(
        "update",
        help="把两份 skill 换成当前 SDK 版本的内容",
        description="用当前 SDK 版本带的内容整个替换 .agents/skills/sfly-node-dev/ 和 "
        ".agents/skills/sfly-platform/（.claude/skills/ 下同名的软链接不存在时一并创建；"
        "节点包目录里还没有的 skill 直接写入）。每份 skill 单独检查：目录内容和上次写入的不同时"
        "不覆盖这一份，加 --force 才覆盖。"
        "退出码：成功 0，有 skill 因改动过没有更新 1，不是节点包目录 2。",
    )
    p_skill_update.add_argument(
        "--force", action="store_true", help="目录改动过也覆盖（改动会丢失）"
    )
    _add_package_dir_option(p_skill_update)
    _add_json_option(p_skill_update)
    p_skill_update.set_defaults(func=_skill_update)

    login.register(sub)
    project.register(sub)
    scenario.register(sub)
    agent.register(sub)
    secret.register(sub)
    package.register(sub)
    api.register(sub)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    arguments = list(sys.argv[1:] if argv is None else argv)
    if arguments[:1] == ["run"] and len(arguments) > 1:
        known = {*subcommands(subcommands(parser)["run"]), "-h", "--help"}
        if arguments[1] not in known:
            write(_run_group_hint(arguments[1]), sys.stderr)
            return 2

    args = parser.parse_args(arguments)
    if args.command is None:
        parser.print_help()
        return 0
    code: int = args.func(args)
    return code
