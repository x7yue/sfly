#!/usr/bin/env bash
# 一条命令检查任务派发协议模型：check.sh
# - Safe：心跳不迟到、投递及时；LateHeartbeats：连接正常时租约也可能过期；SlowDelivery：消息可能晚于两个心跳周期。
#   三个配置下七条性质都必须成立（期望：无违例）。
# 完整输出（含反例）写到 $SFLY_FORMAL_OUT（默认 ~/.local/state/sfly-formal/<时间>/）。
# 退出码：0 = 结果与 SKILL.md 记录的一致；1 = 不一致（新违例或发现消失）；2 = 工具或模型错误。
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
MODEL=$HERE/model
OUT=${SFLY_FORMAL_OUT:-$HOME/.local/state/sfly-formal/$(date +%Y%m%d-%H%M%S)}
mkdir -p "$OUT"

status=0
run() { # 配置名 期望（pass | 违反的不变式名）
	local cfg=$1 want=$2 log=$OUT/$1.txt
	"$HERE/tlc.sh" "$MODEL/TaskDispatch.tla" "$MODEL/$cfg.cfg" "$log"
	local code=$?
	local got
	if ((code == 0)); then
		got=pass
	elif ((code == 12)); then
		got=$(sed -n 's/^Error: Invariant \([A-Za-z0-9_]*\) is violated.*/\1/p' "$log" | head -1)
	else
		echo "ERROR ${cfg}：TLC 退出码 ${code}，看 $log 的最后几行"
		status=2
		return
	fi
	local states
	states=$(sed -nE 's/(^|.*[^0-9,])([0-9][0-9,]*) distinct states found.*/\2/p' "$log" | tail -1)
	if [[ $got == "$want" ]]; then
		echo "ok    ${cfg}：${got}（${states:-?} 个不同状态）"
	else
		echo "DIFF  ${cfg}：期望 ${want}，实际 ${got}（反例在 ${log}）"
		((status < 1)) && status=1
	fi
}

run Safe pass
run LateHeartbeats pass
run SlowDelivery pass
echo "完整输出：$OUT"
if ((status == 2)); then
	echo "工具或模型出错。缺 Java 21 或 tla2tools 时，tlc.sh 在上面写了怎么补；否则先看日志的最后几行。" >&2
fi
exit $status
