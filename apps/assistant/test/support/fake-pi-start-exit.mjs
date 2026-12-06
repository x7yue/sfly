// 收到第一条命令就退出的假 pi：退出前往标准错误写几行（第一个参数选哪几行），退出码 3。
const SCRIPTS = {
	a: [
		"[sfly-extension] tools-missing:bash",
		"[sfly-extension] tools-missing:write",
		"[sfly-extension] tools-missing:bash",
		"[sfly-extension] tools-missing:rm",
		"Error: /srv/internal/path/ext.ts INJECTED-a",
	],
	b: ['Error: Failed to load extension "/srv/internal/path/ext.ts": INJECTED-b'],
	c: ["启动出错 /srv/internal/path INJECTED-c"],
	d: ["启动出错 hv-synth-Jd5Lc81bF0gH3sQ7uE9 /srv/internal/path"],
};
const lines = SCRIPTS[process.argv[2]] ?? [];
process.stdin.once("data", () => {
	process.stderr.write(`${lines.join("\n")}\n`, () => process.exit(3));
});
