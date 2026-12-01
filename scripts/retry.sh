#!/usr/bin/env bash
# 用法：bash scripts/retry.sh 命令 [参数…]。只用在下载失败时把原因写进标准错误的命令上（rustup、gh、curl -fsS、docker build、docker pull、npm）。
# 从外部下载东西的命令遇到能恢复的网络错误时，等 20 秒再试，最多试 4 次，合起来能扛住约 1 分钟的中断（#961、#832）。
# 按命令写进标准错误的原因判断，不按退出码（rustup、gh、docker 不管什么原因失败都退出 1）：
# - 再试：服务端错误（5xx）、408、429，连不上（拒绝连接、连接被重置、请求没发出去），DNS 解析失败，超时；
#   还有 GitHub 的 618（Release 附件跳转到的签名地址过期了，jwt:expired）：重跑整条命令会重新请求原来的地址、拿到新的签名（#832）；
# - 马上以原来的退出码退出：404、403 这类确定的失败（docker 的 `not found`），校验不对，以及认不出的失败（不知道再试有没有用，就不多等）。
# 成功时不等，和直接运行命令一样快。被包的命令要能重跑（失败的那次留下的东西不影响下一次）。
# docker build 用 --quiet 时 RUN 步骤的输出不进标准错误：镜像里 apt-get 这类下载自己设重试（见 deploy/workbench/Dockerfile）。
# RETRY_ATTEMPTS、RETRY_DELAY（秒）改次数和间隔（本地试的时候用）。
set -uo pipefail
attempts=${RETRY_ATTEMPTS:-4}
delay=${RETRY_DELAY:-20}
# 能恢复的错误在各个命令输出里的写法：rustup（reqwest）、gh 和 docker（Go 的 net/http、containerd）、curl、apt、npm。
transient='(HTTP |status code: |returned error: )(5[0-9][0-9]|408|429|618)([^0-9]|$)'
transient+='|[^0-9](5[0-9][0-9]|408|429) (Bad Gateway|Service Unavailable|Gateway Time-?out|Internal Server Error|Request Time-?out|Too Many Requests)'
transient+='|error sending request|dns error|failed to do request|[Cc]ould not resolve|[Cc]ouldn.t resolve|no such host'
transient+='|[Tt]emporary failure (in name resolution|resolving)|[Cc]onnection refused|[Cc]onnection reset'
transient+='|[Tt]imed out|[Tt]imeout|i/o timeout|TLS handshake|unexpected EOF'
# npm 的网络错误只写代码（连接被重置、拒绝连接、超时、DNS 解析失败），404 是 `code E404`，不在这里。
transient+='|npm (error|ERR!) code (E(CONNRESET|CONNREFUSED|TIMEDOUT|SOCKETTIMEDOUT|NOTFOUND|AI_AGAIN|AI_FAIL)|ERR_SOCKET_TIMEOUT)'
# 确定的失败：4xx（408、429 除外）。和上面同时出现时（比如重定向链里先 502 后 404）按确定的失败处理。
status4xx='(HTTP |status code: |returned error: )4[0-9][0-9]([^0-9]|$)'
retryable4xx='(HTTP |status code: |returned error: )(408|429)([^0-9]|$)'
log=$(mktemp)
trap 'rm -f "$log"' EXIT
for ((i = 1; ; i++)); do
	# 标准错误照常输出，同时记一份用来判断；标准输出不经过这里。
	{ "$@" 2>&1 1>&3 3>&- | tee "$log" >&2; status=${PIPESTATUS[0]}; } 3>&1
	((status == 0)) && exit 0
	if grep -Eq "$status4xx" "$log" && ! grep -Eq "$retryable4xx" "$log"; then
		echo "::error::确定的失败（退出码 ${status}），不再试：$*"
		exit "${status}"
	fi
	if ! grep -Eq "$transient" "$log"; then
		echo "::error::失败（退出码 ${status}），输出里没有能恢复的网络错误，不再试：$*"
		exit "${status}"
	fi
	if ((i >= attempts)); then
		echo "::error::试了 $i 次都失败（最后一次退出码 ${status}）：$*"
		exit "${status}"
	fi
	echo "::warning::第 $i 次失败（退出码 ${status}，网络错误），${delay} 秒后再试：$*"
	sleep "${delay}"
done
