#!/usr/bin/env bash
# 用用户的发布路径（sfly publish CLI）把桩节点包 testdata/stub-package（sfly-stub@0.1.0）发布到当前验证环境。
# 用法：publish-stub.sh [运行目录] [项目目录，默认 testdata/stub-package]
# 输出同时追加到 evidence/publish-<包目录名>.txt（重复发布的结果也留着）。
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=preflight.sh
source "$HERE/preflight.sh"
require_linux
need uv "用 uv 运行仓库里的 sfly CLI（版本见 .tool-versions）。装法：https://docs.astral.sh/uv/"

VERIFY_ROOT=${SFLY_VERIFY_ROOT:-$HOME/.local/state/sfly-verify}
RUN=${1:-$VERIFY_ROOT/current}
# shellcheck disable=SC1091 # state.env 是 up.sh 运行时写的，检查时不存在
source "$RUN/state.env"
PROJECT=${2:-$REPO/testdata/stub-package}
export TMPDIR=${TMPDIR:-$HOME/.t}

cd "$REPO"
# 不带凭据的发布是 401（#494）：用 up.sh 给命令行存下的登录（SFLY_HOME=$CLI_HOME，管理员的个人令牌）。
SFLY_HOME="$CLI_HOME" uv run --locked --quiet sfly publish "$PROJECT" --server "$HTTP_URL" 2>&1 |
	tee -a "$RUN/evidence/publish-$(basename "$PROJECT").txt"
