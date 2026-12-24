"""`sfly agent credentials import`：导入预生成的 Agent 凭据哈希（单台或 `--from-file` 批量）。

绝不接收或回显明文 `token`：只接受 13 位前缀（`sfly_agt_<4位小写hex>`）和 64 位小写 SHA-256 哈希。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

from sfly.cli.client import segment
from sfly.cli.errors import CliError
from sfly.cli.output import format_table
from sfly.cli.session import Session

_PREFIX_RE = re.compile(r"^sfly_agt_[0-9a-f]{4}$")
_HASH_RE = re.compile(r"^[0-9a-f]{64}$")

ValidateName = Callable[[str], str | None]


def validate_import_fields(
    name: str, prefix: str, token_hash: str, validate_name: ValidateName
) -> str | None:
    """校验导入凭据的三个字段，绝不在报错中回显可能误传的明文凭据。"""
    bad_name = validate_name(name)
    if bad_name is not None:
        return bad_name
    if not _PREFIX_RE.fullmatch(prefix):
        return (
            "凭据前缀格式无效：必须为 sfly_agt_ 后跟 4 位小写十六进制字符"
            "（共 13 字符，不要传入明文凭据）"
        )
    if not _HASH_RE.fullmatch(token_hash):
        return "凭据哈希格式无效：必须为 64 位小写 SHA-256 十六进制字符串（不要传入明文凭据）"
    return None


def _read_import_source(source: str) -> str:
    if source == "-":
        return sys.stdin.read()
    try:
        return Path(source).read_text(encoding="utf-8")
    except OSError as exc:
        raise CliError("invalid_arguments", f"无法读取文件 {source}：{exc}") from exc


def _parse_import_entries(raw: str) -> list[tuple[str, str, str, str | None]]:
    """解析批量导入内容，返回 `(name, prefix, token_hash, parse_error)` 列表。

    自动识别 JSON 数组（`[{"name", "prefix", "token_hash"}]`）或纯文本行
    （`<name> <prefix> <token_hash>`，空白或 Tab 分隔，忽略空行和 `#` 注释行）。
    """
    stripped = raw.lstrip()
    if not stripped:
        raise CliError("invalid_arguments", "输入为空，没有可导入的凭据条目")
    if stripped.startswith("["):
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise CliError("invalid_arguments", f"JSON 解析失败：{exc.msg}") from exc
        if not isinstance(data, list):
            raise CliError("invalid_arguments", "JSON 顶层必须是数组")
        if not data:
            raise CliError("invalid_arguments", "JSON 数组为空，没有可导入的凭据条目")
        entries: list[tuple[str, str, str, str | None]] = []
        for idx, item in enumerate(data, start=1):
            label = f"第 {idx} 项"
            if not isinstance(item, dict):
                entries.append((label, "", "", "条目必须是 JSON 对象"))
                continue
            raw_name = item.get("name")
            shown_name = raw_name if isinstance(raw_name, str) and raw_name else label
            if "token" in item:
                entries.append(
                    (shown_name, "", "", "禁止包含明文 token 字段，只允许 name、prefix、token_hash")
                )
                continue
            prefix = item.get("prefix")
            token_hash = item.get("token_hash")
            if (
                not isinstance(raw_name, str)
                or not raw_name
                or not isinstance(prefix, str)
                or not isinstance(token_hash, str)
            ):
                entries.append(
                    (shown_name, "", "", "条目必须包含字符串字段 name、prefix、token_hash")
                )
                continue
            entries.append((raw_name, prefix, token_hash, None))
        return entries

    entries = []
    for lineno, line in enumerate(raw.splitlines(), start=1):
        text = line.strip()
        if not text or text.startswith("#"):
            continue
        parts = text.split()
        if len(parts) != 3:
            entries.append(
                (
                    f"第 {lineno} 行",
                    "",
                    "",
                    "每行必须为 <name> <prefix> <token_hash>"
                    "（3 列空白分隔；名称含空格请改用 JSON 数组）",
                )
            )
            continue
        entries.append((parts[0], parts[1], parts[2], None))
    if not entries:
        raise CliError("invalid_arguments", "输入中没有可导入的凭据条目")
    return entries


def _import_one(session: Session, name: str, prefix: str, token_hash: str) -> dict[str, Any]:
    result = session.client.request(
        "POST",
        session.client.in_project(f"/agents/{segment(name)}/credentials/import"),
        body={"prefix": prefix, "token_hash": token_hash},
    )
    return dict(result)


def run_import(session: Session, args: argparse.Namespace, validate_name: ValidateName) -> int:
    has_single = args.name is not None or args.prefix is not None or args.token_hash is not None
    if args.from_file is not None:
        if has_single:
            raise CliError(
                "invalid_arguments", "--from-file 不能与 <名称>、--prefix、--hash 同时使用"
            )
        return _import_batch(session, args.from_file, validate_name)
    if not args.name or args.prefix is None or args.token_hash is None:
        raise CliError(
            "invalid_arguments",
            "请提供 <名称> --prefix <前缀> --hash <sha256>，或使用 --from-file <路径|->",
        )
    bad = validate_import_fields(args.name, args.prefix, args.token_hash, validate_name)
    if bad is not None:
        raise CliError("invalid_arguments", bad)
    res = _import_one(session, args.name, args.prefix, args.token_hash)
    created = bool(res["created"])
    cred = res["credential"]
    text = (
        f"已为 {args.name} 导入凭据哈希 {cred['prefix']}…（id: {cred['id']}）"
        if created
        else f"{args.name} 的凭据哈希 {cred['prefix']}… 已存在，已跳过（id: {cred['id']}）"
    )
    session.out.emit({"name": args.name, "credential": cred, "created": created}, text)
    return 0


def _import_batch(session: Session, source: str, validate_name: ValidateName) -> int:
    entries = _parse_import_entries(_read_import_source(source))
    results: list[dict[str, Any]] = []
    rows: list[list[str]] = []
    created_count = 0
    exists_count = 0
    failed_count = 0
    for name, prefix, token_hash, parse_error in entries:
        safe_prefix = prefix if _PREFIX_RE.fullmatch(prefix) else ""
        error_msg = parse_error or validate_import_fields(name, prefix, token_hash, validate_name)
        if error_msg is not None:
            failed_count += 1
            results.append(
                {
                    "name": name,
                    "prefix": safe_prefix,
                    "status": "failed",
                    "error": {"code": "invalid_arguments", "message": error_msg},
                }
            )
            rows.append([name, (safe_prefix + "…") if safe_prefix else "-", "失败", error_msg])
            continue
        try:
            res = _import_one(session, name, prefix, token_hash)
        except CliError as err:
            failed_count += 1
            results.append(
                {
                    "name": name,
                    "prefix": safe_prefix,
                    "status": "failed",
                    "error": {"code": err.code, "message": err.message},
                }
            )
            rows.append([name, safe_prefix + "…", "失败", err.message])
            continue
        created = bool(res["created"])
        cred = res["credential"]
        if created:
            created_count += 1
            status_key, status_label = "created", "新建"
        else:
            exists_count += 1
            status_key, status_label = "exists", "已存在（跳过）"
        results.append(
            {
                "name": name,
                "prefix": cred["prefix"],
                "status": status_key,
                "created": created,
                "id": cred["id"],
                "credential": cred,
            }
        )
        rows.append([name, cred["prefix"] + "…", status_label, cred["id"]])

    payload = {
        "total": len(results),
        "created": created_count,
        "exists": exists_count,
        "failed": failed_count,
        "results": results,
    }
    table = format_table(["Agent", "前缀", "结果", "id / 原因"], rows)
    summary = (
        f"共 {len(results)} 条：新建 {created_count}，已存在 {exists_count}，失败 {failed_count}"
    )
    session.out.emit(payload, f"{table}\n{summary}")
    return 2 if failed_count > 0 else 0
