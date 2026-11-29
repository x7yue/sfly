"""`sfly secret`：项目密钥（#503，ADR 0029「密钥」）。

列名字、设置（新建或整个替换）、删除；控制面没有读回原值的接口，命令也没有。
值不收在命令行参数里（进程列表、shell 历史里看得见）：从标准输入读，或者 `--from-file` 读文件；
标准输入是终端时不回显地读一行。
"""

from __future__ import annotations

import argparse
import getpass
import json
import sys
from pathlib import Path
from typing import Any

from sfly.cli.client import segment
from sfly.cli.errors import CliError
from sfly.cli.output import format_table
from sfly.cli.session import Session, command, common_options


def register(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    parser = sub.add_parser(
        "secret",
        help="项目密钥：列名字、设置、删除（要「管理」范围，没有读回原值的办法）",
        description="项目密钥加密存放在控制面上，secret 参数的值引用它。"
        "列表只有名字和设置的时间、人；设置是新建或整个替换，值从标准输入或文件读，不写在命令行上。"
        "都要「管理」范围，设置和删除只认人的凭据（sfly login 或个人令牌）。"
        "退出码：成功 0，命令出错 2。",
    )
    group = parser.add_subparsers(dest="secret_command", required=True)

    listing = group.add_parser(
        "list",
        parents=[common_options()],
        help="列出项目密钥（只有名字和设置的时间、人，没有值）",
        description="列出项目里的密钥，按名字排序。没有值：控制面不返回原值。",
    )
    listing.set_defaults(func=command(_list))

    setting = group.add_parser(
        "set",
        parents=[common_options()],
        help="设置一个密钥（没有就新建，有就整个替换）；值从标准输入或 --from-file 读",
        description="把 <名字> 设成标准输入的内容（末尾的一个换行去掉），"
        "或 --from-file 指定的文件的内容。"
        "标准输入是终端时不回显地读一行。默认按字符串存；--json-value 时按 JSON 解析"
        "（数字、对象这类 secret 参数用）。"
        "例如 sfly secret set db-password < password.txt，"
        '或 printf %s "$TOKEN" | sfly secret set api-token。',
    )
    setting.add_argument("name", metavar="名字", help="密钥名：1 到 64 个字母、数字、_、-、.")
    setting.add_argument("--from-file", metavar="文件", help="从这个文件读值（UTF-8，内容原样）")
    setting.add_argument(
        "--json-value", action="store_true", help="把读到的内容按 JSON 解析，不当字符串"
    )
    setting.set_defaults(func=command(_set))

    removing = group.add_parser(
        "delete",
        parents=[common_options()],
        help="删除一个密钥",
        description="删除名为 <名字> 的密钥。",
    )
    removing.add_argument("name", metavar="名字", help="密钥名")
    removing.set_defaults(func=command(_delete))


def _list(session: Session, args: argparse.Namespace) -> None:
    secrets = session.client.get(session.client.in_project("/secrets"))["secrets"]
    if secrets:
        text = format_table(
            ["名字", "最后设置", "设置的人"],
            [[s["name"], s["updated_at"], s["updated_by"]] for s in secrets],
        )
    else:
        text = "还没有项目密钥：sfly secret set <名字> < 值的文件"
    session.out.emit(secrets, text)


def _read_value(args: argparse.Namespace) -> str:
    """要设置的值的原文：文件，或标准输入（终端时不回显地读一行；管道里去掉末尾的一个换行）。"""
    if args.from_file is not None:
        try:
            return Path(args.from_file).expanduser().read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as error:
            raise CliError("invalid_arguments", f"读不了 {args.from_file}：{error}") from None
    if sys.stdin.isatty():
        return getpass.getpass(f"{args.name} 的值（不回显）：")
    text = sys.stdin.read()
    return text.removesuffix("\n")


def _set(session: Session, args: argparse.Namespace) -> None:
    raw = _read_value(args)
    value: Any = raw
    if args.json_value:
        try:
            value = json.loads(raw)
        except json.JSONDecodeError as error:
            # 不回显读到的内容：它就是密钥。
            raise CliError(
                "invalid_arguments", f"--json-value：读到的内容不是 JSON（{error.msg}）"
            ) from None
    if value == "" or value is None:
        raise CliError("invalid_arguments", "读到的值是空的：从标准输入或 --from-file 给一个值")
    saved = session.client.request(
        "PUT", session.client.in_project(f"/secrets/{segment(args.name)}"), body={"value": value}
    )
    session.out.emit(saved, f"已设置项目密钥 {saved['name']}（值不会显示）")


def _delete(session: Session, args: argparse.Namespace) -> None:
    session.client.request("DELETE", session.client.in_project(f"/secrets/{segment(args.name)}"))
    session.out.emit({"name": args.name, "deleted": True}, f"已删除项目密钥 {args.name}")
