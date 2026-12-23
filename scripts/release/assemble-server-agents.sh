#!/usr/bin/env bash
# 把独立构建的双架构 Agent 发布包解包进不带 Agent 的控制面打包目录（out/server/agent/<架构>/sfly-agent），
# 与 apps/server/scripts/bundle.ts 的产物布局一致。用于 release.yml / release-beta.yml 将
# 控制面预构建与 Agent 编译并行后再组装镜像构建上下文。
#   scripts/release/assemble-server-agents.sh <版本号> [server_dir] [agent_dir]
set -euo pipefail

version=${1:?用法：assemble-server-agents.sh <版本号> [server_dir] [agent_dir]}
server_dir=${2:-out/server}
agent_dir=${3:-out/agent}

if [[ ! -f "$server_dir/main.mjs" ]]; then
	echo "${server_dir}/main.mjs 不存在，先完成控制面打包（--without-agents）" >&2
	exit 1
fi
wheel="sfly-${version}-py3-none-any.whl"
if [[ ! -f "$server_dir/sdk/$wheel" ]]; then
	echo "${server_dir}/sdk/${wheel} 不存在（版本须与控制面 ${version} 一致）" >&2
	exit 1
fi
client="sfly-client-${version}.tgz"
if [[ ! -f "$server_dir/client/$client" ]]; then
	echo "${server_dir}/client/${client} 不存在（版本须与控制面 ${version} 一致）" >&2
	exit 1
fi

for arch in x86_64 aarch64; do
	tarball="${agent_dir}/sfly-agent-${version}-${arch}-unknown-linux-musl.tar.gz"
	if [[ ! -f "$tarball" ]]; then
		echo "${tarball} 不存在（版本须与控制面 ${version} 一致）" >&2
		exit 1
	fi
	dest="${server_dir}/agent/${arch}"
	rm -rf "$dest"
	mkdir -p "$dest"
	tar -xzf "$tarball" -C "$dest" sfly-agent
	if [[ ! -x "$dest/sfly-agent" ]]; then
		echo "${dest}/sfly-agent 不可执行或未正确解包" >&2
		exit 1
	fi
done

echo "assemble: ${server_dir}/agent/{x86_64,aarch64}/sfly-agent (${version})"
