#!/usr/bin/env bash
# 用固定版本的 TLC 跑一个配置：tlc.sh <模型.tla> <配置.cfg> [输出文件]
# 第一次运行时用 mise 安装 Java（Temurin 21），下载 tla2tools 1.8.0 并校验 sha256，都放在仓库之外。
# 缺前置时打印怎么补（装 mise、手动放 jar、设 SFLY_JAVA），不是只说一句「命令不存在」。
# 退出码：0 = 没有违例，12 = 不变式被违反，2 = 缺前置或工具/模型错误。
set -uo pipefail
if (($# < 2 || $# > 3)); then
	printf '用法：tlc.sh <模型.tla> <配置.cfg> [输出文件]\n' >&2
	exit 2
fi

JAVA_PKG=java@temurin-21.0.13+9.0.LTS
JAR_DIR=${SFLY_FORMAL_CACHE:-$HOME/.cache/sfly-formal}
JAR=$JAR_DIR/tla2tools-1.8.0.jar
JAR_URL=https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
JAR_SHA256=e1f11b75c4b5bc4478ba0ac5cb6ae28e40a01b0016bc33e0aa97da22dfdbcd7f
export TMPDIR=${TMPDIR:-$HOME/.t}
mkdir -p "$TMPDIR" "$JAR_DIR"

# 只用 macOS 和 Linux 都有的写法：绝对路径不用 realpath -m，sha256 在没有 sha256sum 时用 shasum。
# 模型和配置的父目录必须已经存在（打错目录名时不要在这里造出空目录）；只有输出文件需要把父目录建出来。
abspath() {
	(
		# bash 自己的报错只说行号、不说哪个参数，去掉它，由下面 die 统一说清楚。
		# 设了 CDPATH 时 cd 会把目标目录打到 stdout，被命令替换吃进路径里，也一并丢掉。
		cd -P "$(dirname "$1")" >/dev/null 2>&1 || exit 1
		printf '%s/%s\n' "$(pwd -P)" "$(basename "$1")"
	)
}
abspath_out() {
	mkdir -p "$(dirname "$1")" && abspath "$1"
}
sha256() {
	if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}
die() {
	printf 'verify:dispatch：%s\n' "$1" >&2
	shift
	for line in "$@"; do printf '%s\n' "$line" >&2; done
	exit 2
}

# 先都换成绝对路径：下面要 cd 到模型目录，相对路径（尤其是输出文件）会在那里落空。
model=$(abspath "$1") || die "模型路径不可用：$1"
cfg=$(abspath "$2") || die "配置路径不可用：$2"
case ${3:-} in
"" | /dev/stderr | /dev/stdout | /dev/null) out=${3:-/dev/stderr} ;;
*) out=$(abspath_out "$3") || die "输出路径不可用：$3" ;;
esac
[[ -f $model ]] || die "找不到模型文件：$1" "  用法：tlc.sh <模型.tla> <配置.cfg> [输出文件]"
[[ -f $cfg ]] || die "找不到配置文件：$2" "  用法：tlc.sh <模型.tla> <配置.cfg> [输出文件]"

# Java：设了 SFLY_JAVA 就用那个；否则用 mise 装固定版本的 Temurin。
if [[ -n ${SFLY_JAVA:-} ]]; then
	"$SFLY_JAVA" -version >/dev/null 2>&1 ||
		die "SFLY_JAVA=$SFLY_JAVA 跑不起来（要 Java 21）。" "改指向可用的 java，或者 unset SFLY_JAVA 改用 mise。"
	JAVA_CMD=("$SFLY_JAVA")
else
	command -v mise >/dev/null 2>&1 || die \
		"要 Java 21（Temurin），用 mise 装；这台机器上没有 mise。" \
		"  装 mise：brew install mise（其他方式见 https://mise.jdx.dev/getting-started.html）" \
		"  然后再运行一次本命令，它会自动装 ${JAVA_PKG}。" \
		"  已经有 Java 21 时也可以直接指定：SFLY_JAVA=/path/to/java pnpm verify:dispatch"
	mise where "$JAVA_PKG" >/dev/null 2>&1 ||
		mise install "$JAVA_PKG" 2>&1 ||
		die "mise 安装 ${JAVA_PKG} 失败（上面是 mise 的输出）。" \
			"  检查网络后重试：mise install ${JAVA_PKG}" \
			"  或用 SFLY_JAVA=/path/to/java 指定已有的 Java 21。"
	JAVA_CMD=(mise exec "$JAVA_PKG" -- java)
fi

# tla2tools：缺失或校验不过时下载；下载失败时说清楚要手动放哪里。
if [[ ! -f $JAR ]] || [[ $(sha256 "$JAR") != "$JAR_SHA256" ]]; then
	if ! command -v curl >/dev/null 2>&1; then
		die "没有 curl，无法下载 tla2tools 1.8.0。" \
			"  装 curl，或者手动下载 ${JAR_URL}" \
			"  保存为 ${JAR}（sha256 应为 ${JAR_SHA256}）。"
	fi
	curl -fsSL -o "$JAR.part" "$JAR_URL" ||
		die "下载 tla2tools 1.8.0 失败：${JAR_URL}" \
			"  检查网络后重试，或者手动下载后保存为 ${JAR}" \
			"  （sha256 应为 ${JAR_SHA256}）。"
	[[ $(sha256 "$JAR.part") == "$JAR_SHA256" ]] || {
		rm -f "$JAR.part"
		die "下载到的 tla2tools.jar 的 sha256 不对（可能是代理或镜像返回了别的内容）。" \
			"  手动下载 ${JAR_URL}，保存为 ${JAR}。" \
			"  sha256 应为 ${JAR_SHA256}。"
	}
	mv "$JAR.part" "$JAR"
fi

meta=$(mktemp -d "$TMPDIR/tlc-XXXXXX")
cd "$(dirname "$model")" || exit 2
"${JAVA_CMD[@]}" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC \
	-workers auto -cleanup -metadir "$meta" -config "$cfg" "$(basename "$model")" >"$out" 2>&1
code=$?
rm -rf "$meta" ./*_TTrace_*
exit "$code"
