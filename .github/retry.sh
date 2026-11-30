#!/usr/bin/env bash
# CI 里从外部下载东西的命令（rustup 装工具链、gh 下载 Release 附件）失败时等一会儿再试（#961、#832）。
# 外部服务的 502、DNS 解析失败这类中断常常持续几十秒，命令自己的重试只有几秒：最多试 4 次、两次之间等 20 秒，
# 合起来能扛住约 1 分钟的中断。成功时不等，和直接运行命令一样快。命令要能重跑（失败的那次留下的东西不影响下一次）。
# 用法：bash .github/retry.sh 命令 [参数…]。RETRY_ATTEMPTS、RETRY_DELAY（秒）改次数和间隔（本地试的时候用）。
set -uo pipefail
attempts=${RETRY_ATTEMPTS:-4}
delay=${RETRY_DELAY:-20}
for ((i = 1; ; i++)); do
	"$@" && exit 0
	status=$?
	if ((i >= attempts)); then
		echo "::error::试了 $i 次都失败（最后一次退出码 ${status}）：$*"
		exit "${status}"
	fi
	echo "::warning::第 $i 次失败（退出码 ${status}），$delay 秒后再试：$*"
	sleep "${delay}"
done
