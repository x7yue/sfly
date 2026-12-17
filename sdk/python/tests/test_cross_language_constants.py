"""SDK 和命令行里手抄的常量和控制面、Agent 的一致（#434）：一边改了另一边没改时这里失败。"""

from __future__ import annotations

import ast
import json
import math
import re
from pathlib import Path

from sfly import context, feishu, runner
from sfly.capabilities.errors import Kind
from sfly.cli import run_logs, run_query, run_view, scan

REPO = Path(__file__).resolve().parents[3]


def _source(path: str) -> str:
    return (REPO / path).read_text(encoding="utf-8")


def _constant(path: str, pattern: str) -> int:
    """读 `pattern`（含一个分组）匹配到的常量；值可以写成 `1024 * 1024`、`1_000` 这样的乘积。"""
    found = re.search(pattern, _source(path), re.MULTILINE)
    assert found, f"没有从 {path} 里读到 {pattern}"
    return math.prod(int(part.replace("_", "")) for part in found[1].split("*"))


def _ts(path: str, name: str) -> int:
    return _constant(path, rf"^export const {name} = ([\d_ *]+);")


def _query_bound(path: str, field: str, key: str) -> int:
    routes = json.loads(_source("sdk/python/src/sfly/schemas/routes.json"))["routes"]
    found = [r for r in routes if r["method"] == "GET" and r["path"] == path]
    assert found, f"routes.json 里没有 GET {path}：路由改了路径时，这里跟着改"
    return int(found[0]["query"]["properties"][field][key])


def _query_maximum(path: str, field: str = "limit") -> int:
    return _query_bound(path, field, "maximum")


def test_output_limit_is_the_same_in_the_runner_the_agent_and_the_control_plane() -> None:
    server = _ts("packages/schema/src/package-limits.ts", "MAX_OUTPUT_BYTES")
    assert runner.MAX_OUTPUT_BYTES == server
    rust = _constant("agent/src/executor.rs", r"^pub const MAX_OUTPUT_BYTES: usize = ([\d_ *]+);")
    assert runner.MAX_OUTPUT_BYTES == rust


def test_metric_limits_are_the_ones_in_packages_schema() -> None:
    series = "packages/schema/src/series.ts"
    assert context.MAX_SERIES == _ts(series, "MAX_SERIES")
    assert context.MAX_LABEL_VALUE_CHARS == _ts(series, "MAX_LABEL_VALUE_CHARS")
    metadata = "packages/schema/src/package-metadata.ts"
    assert scan.MAX_LABEL_KEYS == _ts(metadata, "MAX_LABEL_KEYS")


def test_page_limits_are_the_ones_the_control_plane_accepts() -> None:
    assert run_query._MAX_RUNS == _query_maximum("/projects/:project/runs")
    assert run_view._RUN_LOOKUP_LIMIT == _query_maximum("/projects/:project/runs")
    for path in ("/tasks/:id/logs", "/runs/:id/logs"):
        assert run_logs._MAX_PAGE_LINES == _query_maximum(path), path
        # 关键字用 maxLength（字符串），上下文行数用 maximum（整数）。
        assert run_logs._MAX_GREP_CHARS == _query_bound(path, "grep", "maxLength"), path
        assert run_logs._MAX_CONTEXT == _query_maximum(path, "context"), path


def test_builtin_node_types_are_named_the_way_the_console_names_them() -> None:
    source = _source("packages/orchestration/src/node-display.ts")
    block = re.search(r"NODE_KIND_LABEL[^{]*\{(.*?)\n\};", source, re.DOTALL)
    assert block, "没有从 node-display.ts 里读到 NODE_KIND_LABEL"
    console = dict(re.findall(r'(\w+): "([^"]+)"', block[1]))
    # 包节点在命令行里写 `包名/节点名`，不用种类名。
    del console["package"]
    assert run_view._BUILTIN_TYPES == console


def test_feishu_signature_bytes_is_the_one_the_control_plane_reserves() -> None:
    # 控制面按这个数从 20 KB 里扣出组装预算（#478），SDK 本地调试按同一个数截断正文：
    # 两边各留一份实现，谁改了自己那份而没改另一份时这里失败。
    ts = _ts("packages/orchestration/src/feishu-message.ts", "FEISHU_SIGNATURE_BYTES")
    assert feishu.SIGNATURE_BYTES == ts


def test_call_error_kinds_are_the_ones_the_agent_replies_with() -> None:
    source = _source("agent/src/calls/mod.rs")
    block = re.search(r"pub enum ErrorKind \{(.*?)\n\}", source, re.DOTALL)
    assert block, "没有从 agent/src/calls/mod.rs 里读到 ErrorKind"
    variants = re.findall(r"^    (\w+),$", block[1], re.MULTILINE)
    rust = {re.sub(r"(?<!^)([A-Z])", r"_\1", v).lower() for v in variants}
    sdk = {value for name, value in vars(Kind).items() if name.isupper()}
    assert rust == sdk


def _ts_string(path: str, name: str) -> str:
    """读 TS 里 `const NAME = "..."`（单引号或双引号）的字符串字面量。"""
    found = re.search(
        rf"^(?:export\s+)?const\s+{name}\s*=\s*(['\"].*?['\"])\s*;",
        _source(path),
        re.MULTILINE,
    )
    assert found, f"没有从 {path} 里读到 {name} 的字符串字面量"
    value = ast.literal_eval(found[1])
    assert isinstance(value, str)
    return value


def _ts_string_array(path: str, name: str) -> tuple[str, ...]:
    """读 TS 里 `export const NAME = [...] as const` 的字符串数组。"""
    found = re.search(
        rf"^export\s+const\s+{name}\s*=\s*\[(.*?)\]\s*as\s+const\s*;",
        _source(path),
        re.MULTILINE | re.DOTALL,
    )
    assert found, f"没有从 {path} 里读到 {name} 的数组字面量"
    items = re.findall(r"""(?:'[^']*'|"[^"]*")""", found[1])
    values = tuple(ast.literal_eval(item) for item in items)
    assert all(isinstance(value, str) for value in values)
    return values


def test_feishu_body_limit_is_the_one_packages_orchestration_defines() -> None:
    ts = "packages/orchestration/src/feishu-message.ts"
    assert feishu.BODY_LIMIT_BYTES == _ts(ts, "FEISHU_BODY_LIMIT_BYTES")


def test_feishu_message_types_are_the_ones_packages_orchestration_lists() -> None:
    ts = "packages/orchestration/src/feishu-message.ts"
    assert feishu.MSG_TYPES == _ts_string_array(ts, "FEISHU_MSG_TYPES")


def test_feishu_at_all_is_the_one_the_control_plane_sends() -> None:
    ts = "apps/server/src/feishu/messages.ts"
    assert feishu.AT_ALL == _ts_string(ts, "AT_ALL")


def test_feishu_truncated_mark_is_the_one_the_control_plane_appends() -> None:
    ts = "apps/server/src/feishu/messages.ts"
    assert feishu.TRUNCATED_MARK == _ts_string(ts, "TRUNCATED_MARK")


def test_feishu_body_limit_label_is_computed_from_the_same_limit() -> None:
    ts = "packages/orchestration/src/feishu-message.ts"
    found = re.search(
        r"^export\s+const\s+FEISHU_BODY_LIMIT_LABEL\s*=\s*`\$\{\s*(\w+)\s*/\s*([\d_]+)\s*\}([^`]*)`\s*;",
        _source(ts),
        re.MULTILINE,
    )
    assert found, "没有从 feishu-message.ts 里读到 FEISHU_BODY_LIMIT_LABEL 的模板算式"
    source_name, divisor_text, suffix = found[1], found[2], found[3]
    assert source_name == "FEISHU_BODY_LIMIT_BYTES", f"标签算式用的常量变了：{source_name}"
    limit = _ts(ts, "FEISHU_BODY_LIMIT_BYTES")
    divisor = int(divisor_text.replace("_", ""))
    assert limit % divisor == 0, f"标签算式的除数 {divisor} 不能整除上限 {limit}"
    shown = f"{limit // divisor}{suffix}"
    assert feishu._LIMIT_LABEL == shown
