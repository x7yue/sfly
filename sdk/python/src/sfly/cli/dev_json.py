"""六个开发节点命令的 `--json`（#422）：结果文档、错误文档与固定它们的 schema。

约定和平台命令（`sfly/cli/output.py`）一致：`--json` 时标准输出只有一个 JSON 文档，进度、日志和
提示仍走标准错误；退出码和文本时相同。和平台命令不同的是错误文档也写在标准输出——这些命令由脚本
和 AI 编程助手执行，标准错误里是节点自己的日志（`sfly debug`）。

`schema` 里的结构是对外的约定：改字段等于改约定，`tests/test_dev_commands_json.py` 对每次输出
按这里校验。大的内容（节点输出、完整的失败堆栈）不内联，给路径、大小和怎么读剩下的。
"""

from __future__ import annotations

import math
import os
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any

from sfly.cli.dev_version import DEV_VERSION
from sfly.cli.output import dump_json, write_json

if TYPE_CHECKING:
    from sfly.local_events import ActionRecord, Execution, MetricPoint, NodeError

#: 结果文档里内联内容的上限（字节）：超过的只给路径、大小和怎么读。
INLINE_LIMIT = 64 * 1024

#: 错误文档的 `code`：用法错误一类，其余按命令分。
ERROR_CODES = (
    "invalid_arguments",
    "init_failed",
    "build_failed",
    "publish_failed",
    "dev_failed",
    "scan_failed",
    "skill_failed",
)

_FILE_REFERENCE = {
    "type": "object",
    "required": ["path", "size", "note"],
    "additionalProperties": False,
    "properties": {
        "path": {"type": "string"},
        "size": {"type": "integer", "minimum": 0},
        "note": {"type": "string"},
    },
}

_DEBUG_ERROR = {
    "type": "object",
    "required": [
        "kind",
        "type",
        "message",
        "location",
        "traceback",
        "traceback_truncated",
        "traceback_file",
    ],
    "additionalProperties": False,
    "properties": {
        "kind": {"type": "string"},
        "type": {"type": ["string", "null"]},
        "message": {"type": "string"},
        "location": {"type": ["string", "null"]},
        "traceback": {"type": ["string", "null"]},
        "traceback_truncated": {"type": "boolean"},
        "traceback_file": {"oneOf": [{"type": "null"}, _FILE_REFERENCE]},
    },
}

_METRIC = {
    "type": "object",
    "required": ["name", "labels", "kind", "count", "last", "min", "max"],
    "additionalProperties": False,
    "properties": {
        "name": {"type": "string"},
        "labels": {"type": "object", "additionalProperties": {"type": "string"}},
        "kind": {"type": "string"},
        "count": {"type": "integer", "minimum": 0},
        "last": {"type": ["number", "null"]},
        "min": {"type": ["number", "null"]},
        "max": {"type": ["number", "null"]},
    },
}

_DEBUG_ACTIONS = {
    "type": "object",
    "required": ["count", "marks", "failed", "failed_actions"],
    "additionalProperties": False,
    "properties": {
        "count": {"type": "integer", "minimum": 0},
        "marks": {"type": "integer", "minimum": 0},
        "failed": {"type": "integer", "minimum": 0},
        "failed_actions": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["id", "name", "reason", "duration_ms"],
                "additionalProperties": False,
                "properties": {
                    "id": {"type": "integer"},
                    "name": {"type": "string"},
                    "reason": {"type": ["string", "null"]},
                    "duration_ms": {"type": ["integer", "null"]},
                },
            },
        },
    },
}

_STRING_LIST = {"type": "array", "items": {"type": "string"}}

SCHEMAS: dict[str, dict[str, Any]] = {
    "init": {
        "type": "object",
        "required": ["directory", "files"],
        "additionalProperties": False,
        "properties": {
            "directory": {"type": "string"},
            "files": _STRING_LIST,
        },
    },
    "build": {
        "type": "object",
        "required": ["archive"],
        "additionalProperties": False,
        "properties": {"archive": {"type": "string"}},
    },
    "publish": {
        "type": "object",
        "required": ["project", "name", "version", "sha256", "size", "published_at"],
        "additionalProperties": False,
        "properties": {
            "project": {"type": "string"},
            "name": {"type": "string"},
            "version": {"type": "string"},
            "sha256": {"type": "string"},
            "size": {"type": "integer", "minimum": 0},
            "published_at": {"type": ["string", "null"]},
        },
    },
    "dev": {
        "type": "object",
        "required": ["agent", "package", "version", "source"],
        "additionalProperties": False,
        "properties": {
            "agent": {"type": ["string", "null"]},
            "package": {"type": ["string", "null"]},
            "version": {"const": DEV_VERSION},
            "source": {"type": ["string", "null"]},
        },
    },
    "debug": {
        "type": "object",
        "required": [
            "status",
            "run_dir",
            "outputs",
            "outputs_file",
            "error",
            "metrics",
            "actions",
            "artifacts",
            "logs",
        ],
        "additionalProperties": False,
        "properties": {
            "status": {"enum": ["success", "failed", "cancelled"]},
            "run_dir": {"type": "string"},
            "outputs": {"type": ["object", "null"]},
            "outputs_file": {"oneOf": [{"type": "null"}, _FILE_REFERENCE]},
            "error": {"oneOf": [{"type": "null"}, _DEBUG_ERROR]},
            "metrics": {"type": "array", "items": _METRIC},
            "actions": _DEBUG_ACTIONS,
            "artifacts": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["name", "size", "path"],
                    "additionalProperties": False,
                    "properties": {
                        "name": {"type": "string"},
                        "size": {"type": "integer", "minimum": 0},
                        "path": {"type": "string"},
                    },
                },
            },
            "logs": {
                "type": "object",
                "required": ["count", "stdout", "stderr"],
                "additionalProperties": False,
                "properties": {
                    "count": {"type": "integer", "minimum": 0},
                    "stdout": {"type": "string"},
                    "stderr": {"type": "string"},
                },
            },
        },
    },
    "skill-update": {
        "type": "object",
        "required": ["updated", "refused"],
        "additionalProperties": False,
        "properties": {
            "updated": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["name", "path", "files"],
                    "additionalProperties": False,
                    "properties": {
                        "name": {"type": "string"},
                        "path": {"type": "string"},
                        "files": _STRING_LIST,
                    },
                },
            },
            "refused": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["name", "path", "modified", "added", "removed"],
                    "additionalProperties": False,
                    "properties": {
                        "name": {"type": "string"},
                        "path": {"type": "string"},
                        "modified": _STRING_LIST,
                        "added": _STRING_LIST,
                        "removed": _STRING_LIST,
                    },
                },
            },
        },
    },
    "error": {
        "type": "object",
        "required": ["error"],
        "additionalProperties": False,
        "properties": {
            "error": {
                "type": "object",
                "required": ["code", "message", "next"],
                "additionalProperties": False,
                "properties": {
                    "code": {"enum": list(ERROR_CODES)},
                    "message": {"type": "string"},
                    "next": {"type": ["string", "null"]},
                },
            }
        },
    },
}


def emit(value: Mapping[str, Any]) -> None:
    """把结果文档写到标准输出（一行）。"""
    write_json(value)


def error_event(code: str, message: str, next: str | None = None) -> dict[str, Any]:
    """错误文档：和平台命令的 `{"error": {"code", "message", "next"}}` 相同，写在标准输出。"""
    return {"error": {"code": code, "message": message, "next": next}}


def init_event(target: Path) -> dict[str, Any]:
    """`sfly init` 的结果：节点包目录和生成的文件（相对路径）。"""
    return {"directory": str(target), "files": generated_files(target)}


def generated_files(root: Path) -> list[str]:
    """节点包目录里生成的文件：相对 POSIX 路径，按名字排序。

    不含 uv 建的 `.git`（版本库不是这个命令生成的内容），含 `.claude/skills/` 下的软链接。
    """
    names: list[str] = []
    for directory, dirnames, filenames in os.walk(root):
        base = Path(directory)
        if base == root:
            dirnames[:] = [name for name in dirnames if name != ".git"]
        names += [
            path.relative_to(root).as_posix()
            for path in (base / name for name in dirnames)
            if path.is_symlink()
        ]
        names += [
            (base / name).relative_to(root).as_posix()
            for name in filenames
            if not (base == root and name == ".git")
        ]
    return sorted(names)


def build_event(archive: Path) -> dict[str, Any]:
    return {"archive": str(archive)}


def publish_event(result: Mapping[str, Any], project: str) -> dict[str, Any]:
    """`sfly publish` 的结果：发布到哪个项目，控制面记下的包名、版本、摘要和大小。

    `metadata`（节点和默认图表）不内联：要它的话用 `sfly package show`。
    """
    return {
        "project": project,
        "name": result["name"],
        "version": result["version"],
        "sha256": result["sha256"],
        "size": result["size"],
        "published_at": result.get("published_at"),
    }


def dev_event(reply: Mapping[str, Any]) -> dict[str, Any]:
    """`sfly dev` 的结果：哪台 Agent 上加载了哪个包。旧版 Agent 不说这三项时为 null。"""
    return {
        "agent": reply.get("agent"),
        "package": reply.get("package"),
        "version": DEV_VERSION,
        "source": reply.get("source"),
    }


def skill_update_event(result: Any) -> dict[str, Any]:
    """`sfly skill update` 的结果：换成当前版本的 skill，和改动过而没有更新的。"""
    return {
        "updated": [
            {"name": installed.name, "path": str(installed.path), "files": installed.files}
            for installed in result.updated
        ],
        "refused": [
            {
                "name": refusal.name,
                "path": str(refusal.path),
                "modified": refusal.changes.modified,
                "added": refusal.changes.added,
                "removed": refusal.changes.removed,
            }
            for refusal in result.refused
        ],
    }


def debug_event(result: Execution) -> dict[str, Any]:
    """`sfly debug` 的结果：状态、输出、错误、指标、动作、产物和日志一次给全。"""
    outputs, outputs_file = _outputs(result)
    return {
        "status": result.status,
        "run_dir": str(result.work_dir),
        "outputs": outputs,
        "outputs_file": outputs_file,
        "error": _error(result.error, result.work_dir),
        "metrics": _metrics(result.metrics),
        "actions": _actions(result),
        "artifacts": [
            {"name": name, "size": path.stat().st_size, "path": str(path)}
            for name, path in result.artifacts.items()
        ],
        "logs": {
            "count": len(result.logs),
            "stdout": str(result.work_dir / "stdout.log"),
            "stderr": str(result.work_dir / "stderr.log"),
        },
    }


def _outputs(result: Execution) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """节点的输出：不大就内联；大了只给完整的 `output.json`（输出值在 `outputs` 键下）。"""
    if result.status != "success" or result.outputs is None:
        return None, None
    size = len(dump_json(result.outputs).encode("utf-8"))
    if size <= INLINE_LIMIT:
        return result.outputs, None
    path = result.work_dir / "output.json"
    note = "输出较大，没有内联：完整结果在 {path}（JSON，输出值在 outputs 键下）"
    return None, _file_reference(path, size, note)


def _error(error: NodeError | None, work_dir: Path) -> dict[str, Any] | None:
    if error is None:
        return None
    traceback = error.traceback
    truncated = len(traceback.encode("utf-8")) > INLINE_LIMIT
    file = (
        _file_reference(
            work_dir / "stderr.log",
            len(traceback.encode("utf-8")),
            "堆栈较大，没有内联：完整堆栈在标准错误的日志里，"
            "见 {path}（日志在运行目录的 stderr.log）",
        )
        if truncated
        else None
    )
    return {
        "kind": error.kind,
        "type": error.type,
        "message": error.message,
        "location": error.location,
        "traceback": None if truncated else traceback,
        "traceback_truncated": truncated,
        "traceback_file": file,
    }


def _file_reference(path: Path, fallback_size: int, note: str) -> dict[str, Any]:
    """大内容的位置：路径、大小（文件没有时用内容本身的字节数）和怎么读。"""
    try:
        size = path.stat().st_size
    except OSError:
        size = fallback_size
    return {"path": str(path), "size": size, "note": note.format(path=path)}


def _finite(value: float) -> float | None:
    """JSON 里没有 NaN 和无穷：不是有限数时给 null。"""
    return value if math.isfinite(value) else None


def _metrics(points: Sequence[MetricPoint]) -> list[dict[str, Any]]:
    """每个序列（指标名加标签）一行：类型、上报次数、最后值、最小值、最大值。"""
    summary: dict[tuple[str, tuple[tuple[str, str], ...]], dict[str, Any]] = {}
    for point in points:
        key = (point.name, tuple(sorted(point.labels.items())))
        row = summary.setdefault(
            key,
            {
                "name": point.name,
                "labels": dict(point.labels),
                "kind": point.kind,
                "values": [],
            },
        )
        row["values"].append(point.value)
    metrics = []
    for row in summary.values():
        values: list[float] = row.pop("values")
        metrics.append(
            {
                **row,
                "count": len(values),
                "last": _finite(values[-1]),
                "min": _finite(min(values)),
                "max": _finite(max(values)),
            }
        )
    return metrics


def _actions(result: Execution) -> dict[str, Any]:
    """动作的数量和失败数（摘要里有准确值，明细被截断时也准），失败的动作带原因和耗时。"""
    records = [record for record in result.actions if record.kind == "action"]
    failed = [record for record in records if record.result == "failed"]
    summary = result.action_summary
    if summary is not None:
        count, marks, failed_count = summary.total - summary.marks, summary.marks, summary.failed
    else:
        marks = sum(1 for record in result.actions if record.kind == "mark")
        count, failed_count = len(records), len(failed)
    return {
        "count": count,
        "marks": marks,
        "failed": failed_count,
        "failed_actions": [_failed_action(record) for record in failed],
    }


def _failed_action(record: ActionRecord) -> dict[str, Any]:
    return {
        "id": record.id,
        "name": record.name,
        "reason": record.reason,
        "duration_ms": record.duration_ms,
    }
