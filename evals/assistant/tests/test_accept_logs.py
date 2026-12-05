"""acceptance/accept.sh 里扫凭据、打日志和 fail 的函数（#1094）。

准备失败时日志要打进 job 日志、上传成产物：打出去、上传之前都先扫凭据，扫到就不打、删掉结果。
函数从脚本里取出来、在和脚本一样的 `set -euo pipefail` 下运行：脚本要起整套 compose，在这里跑不了。
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

ACCEPT = Path(__file__).resolve().parents[1] / "acceptance" / "accept.sh"
SCRIPT = ACCEPT.read_text()
START = SCRIPT.index("# 凭据不能出现在要贴出去、上传的文件里")
FUNCTIONS = SCRIPT[START : SCRIPT.index("# 容器网络里的客户端")]

ADMIN = "adminsecret0123456789abcdef0123"
EDITOR = "editorsecret0123456789abcdef01"
TOKEN = "sfly_agt_0123456789abcdef0123456789abcdef"


def run(out: Path, body: str, token: str = "") -> subprocess.CompletedProcess[str]:
    """token 默认是空的：准备到一半失败时，Agent 凭据还没有签发。"""
    script = f"""set -euo pipefail
out={out}
admin_password={ADMIN} editor_password={EDITOR} secret=sharedsecret0123456789abcdef
token={token} sut_token=
{FUNCTIONS}
{body}
"""
    return subprocess.run(["bash", "-c", script], capture_output=True, text=True)


def results(tmp_path: Path) -> Path:
    out = tmp_path / "accept"
    out.mkdir()
    return out


def test_a_log_without_credentials_is_shown_even_when_no_agent_credential_exists_yet(
    tmp_path: Path,
) -> None:
    # 没有签发的凭据是空串：按空串去搜会匹配每一行，把任何日志都当成有凭据，诊断就看不到了。
    out = results(tmp_path)
    (out / "seed.log").write_text("error: 没有找到 uv\nsfly publish 失败：连接被重置\n")

    result = run(out, f'show_log "{out}/seed.log"')

    assert result.returncode == 0
    assert "sfly publish 失败：连接被重置" in result.stderr
    assert "不显示" not in result.stderr


def test_only_the_last_80_lines_are_shown(tmp_path: Path) -> None:
    out = results(tmp_path)
    (out / "seed.log").write_text("".join(f"第 {n} 行\n" for n in range(1, 201)))

    result = run(out, f'show_log "{out}/seed.log"')

    assert "第 120 行" not in result.stderr
    assert "第 121 行" in result.stderr
    assert "第 200 行" in result.stderr


def test_a_log_with_a_password_is_not_shown(tmp_path: Path) -> None:
    out = results(tmp_path)
    (out / "seed.log").write_text(f"login failed for password {ADMIN}\n")

    result = run(out, f'show_log "{out}/seed.log"')

    assert result.returncode == 0
    assert ADMIN not in result.stderr
    assert "不显示" in result.stderr


def test_a_credential_by_format_is_found_before_it_is_issued(tmp_path: Path) -> None:
    # 按格式搜：值还没有交给脚本（空串），格式照样认得出。
    out = results(tmp_path)
    (out / "compose.log").write_text(f"agent connected with {TOKEN}\n")

    result = run(out, f'leaked_files "{out}"')

    assert result.stdout.strip() == str(out / "compose.log")


def test_a_leak_in_one_log_removes_the_whole_result_directory(tmp_path: Path) -> None:
    out = results(tmp_path)
    (out / "seed.log").write_text("没有凭据\n")
    (out / "compose.log").write_text(f"sfly-1 | Authorization: {EDITOR}\n")

    result = run(out, f'drop_if_leaked "{out}"/*.log')

    assert result.returncode == 1
    assert "结果里有凭据，删掉这次的结果" in result.stderr
    assert not out.exists()


def test_logs_without_credentials_are_kept(tmp_path: Path) -> None:
    out = results(tmp_path)
    (out / "seed.log").write_text("没有凭据\n")
    (out / "compose.log").write_text("sfly-1 | listening\n")

    result = run(out, f'drop_if_leaked "{out}"/*.log', token=TOKEN)

    assert result.returncode == 0
    assert sorted(path.name for path in out.iterdir()) == ["compose.log", "seed.log"]


def test_no_log_files_at_all_is_not_an_error(tmp_path: Path) -> None:
    # 失败得很早、还没有写出任何日志：通配符匹配不到，原样当文件名，搜不到也不报错。
    out = results(tmp_path)

    result = run(out, f'drop_if_leaked "{out}"/*.log')

    assert result.returncode == 0
    assert out.exists()


def test_fail_shows_the_service_logs_after_they_were_written_to_the_result_directory(
    tmp_path: Path,
) -> None:
    out = results(tmp_path)

    result = run(out, 'compose() { echo "sfly-1 | listening"; }\nfail "准备节点包和场景"')

    assert result.returncode == 2
    assert result.stderr.startswith("验收的环境没有准备好：准备节点包和场景\n")
    assert "sfly-1 | listening" in result.stderr
    assert (out / "fail-tail.log").read_text() == "sfly-1 | listening\n"


def test_fail_never_prints_a_credential_the_services_logged(tmp_path: Path) -> None:
    # 打出去的撤不回：服务日志里有凭据（按值、按格式各一条）时 fail 不打，文件留给结尾的扫描删。
    out = results(tmp_path)
    body = f'compose() {{ echo "sfly-1 | password {ADMIN}"; echo "sfly-1 | {TOKEN}"; }}\nfail "x"'

    result = run(out, body)

    assert result.returncode == 2
    assert ADMIN not in result.stdout + result.stderr
    assert TOKEN not in result.stdout + result.stderr
    assert "不显示" in result.stderr
    assert ADMIN in (out / "fail-tail.log").read_text()


def test_fail_still_exits_when_the_service_logs_cannot_be_read(tmp_path: Path) -> None:
    out = results(tmp_path)

    result = run(out, "compose() { return 1; }\nfail x")

    assert result.returncode == 2
    assert "验收的环境没有准备好：x" in result.stderr


# 扫描本身出错（grep 返回 2）：没扫完，不能确认没有凭据，按有凭据处理。
GREP_FAILS = "grep() { return 2; }\n"


def test_a_log_is_not_shown_when_the_scan_itself_fails(tmp_path: Path) -> None:
    out = results(tmp_path)
    (out / "seed.log").write_text(f"login failed for password {ADMIN}\n")

    result = run(out, GREP_FAILS + f'show_log "{out}/seed.log"')

    assert result.returncode == 0
    assert ADMIN not in result.stdout + result.stderr
    assert "凭据扫描出错" in result.stderr
    assert "不显示" in result.stderr


def test_fail_prints_nothing_and_the_result_directory_goes_when_the_scan_fails(
    tmp_path: Path,
) -> None:
    out = results(tmp_path)
    body = (
        GREP_FAILS
        + f'compose() {{ echo "sfly-1 | password {ADMIN}"; }}\n'
        + '(fail "x") || true\ndrop_if_leaked "$out"/*.log'
    )

    result = run(out, body)

    assert result.returncode == 1
    assert ADMIN not in result.stdout + result.stderr
    assert "结果里有凭据，删掉这次的结果" in result.stderr
    assert not out.exists()


@pytest.mark.skipif(os.geteuid() == 0, reason="root 读得了任何文件，造不出读不了的文件")
def test_a_file_the_scan_cannot_read_counts_as_a_leak(tmp_path: Path) -> None:
    out = results(tmp_path)
    (out / "seed.log").write_text("没有凭据\n")
    unreadable = out / "compose.log"
    unreadable.write_text(f"sfly-1 | Authorization: {EDITOR}\n")
    unreadable.chmod(0)

    result = run(out, f'drop_if_leaked "{out}"')

    assert result.returncode == 1
    assert not out.exists()
