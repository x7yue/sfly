#!/bin/sh
# 假执行器：本地协议（docs/ARCHITECTURE.md §5.4）的用例表（local-protocol-cases.json）用它做「执行器那一端」，
# Agent 和本地调试各自读它留下的东西。读取端把它当 Python 启动（`<根目录>/bin/python -u -m sfly.runner`），参数不看。
#
# 根目录（这个文件的链接所在的 bin/ 的上一级）里的 case/ 有什么就做什么，没有的跳过：
#   events.jsonl      一次写进事件管道（$SFLY_EVENTS）
#   stdout / stderr   原样写到标准输出 / 标准错误
#   output.json       写成 $SFLY_OUTPUT
#   exit-code         退出码，没有时是 0
#   behavior          取消用例（cancel_cases）：先写好 case/ready，再按它等平台取消（取消标记、SIGTERM），
#                     其余文件不看：
#                       return-on-marker  不理 SIGTERM，看到取消标记就写成功的结果、以 0 退出（节点看到取消后正常返回）
#                       fail-on-term      收到 SIGTERM 写失败的结果、以 1 退出
#                       succeed-on-term   收到 SIGTERM 写成功的结果、以 0 退出
#                       ignore-term       不理 SIGTERM，一直不退出（宽限期过后被强制杀掉）
dir=$(cd "$(dirname "$0")/.." && pwd)/case
behavior=$(cat "$dir/behavior" 2>/dev/null)
if [ -n "$behavior" ]; then
	case "$behavior" in
	return-on-marker | ignore-term) trap '' TERM ;;
	fail-on-term) trap 'printf "%s" "{\"status\":\"failed\",\"error\":{\"type\":\"Cancelled\",\"message\":\"收到 SIGTERM\"}}" >"$SFLY_OUTPUT"; exit 1' TERM ;;
	succeed-on-term) trap 'printf "%s" "{\"status\":\"success\",\"outputs\":{\"done\":true}}" >"$SFLY_OUTPUT"; exit 0' TERM ;;
	esac
	: >"$dir/ready"
	while :; do
		if [ "$behavior" = return-on-marker ] && [ -e "$SFLY_CANCEL" ]; then
			printf "%s" '{"status":"success","outputs":{"done":true}}' >"$SFLY_OUTPUT"
			exit 0
		fi
		sleep 0.02
	done
fi
[ -f "$dir/events.jsonl" ] && cat "$dir/events.jsonl" >"$SFLY_EVENTS"
[ -f "$dir/stdout" ] && cat "$dir/stdout"
[ -f "$dir/stderr" ] && cat "$dir/stderr" >&2
[ -f "$dir/output.json" ] && cat "$dir/output.json" >"$SFLY_OUTPUT"
exit "$(cat "$dir/exit-code" 2>/dev/null || echo 0)"
