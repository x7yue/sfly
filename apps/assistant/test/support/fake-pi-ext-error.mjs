// 接受 prompt 之后先写两条 extension_error（一条事件名正常，一条不是字符串），再停下来的假 pi。
let pending = "";
const write = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
process.stdin.on("data", (chunk) => {
	pending += chunk.toString("utf8");
	let lf = pending.indexOf("\n");
	while (lf !== -1) {
		const command = JSON.parse(pending.slice(0, lf));
		pending = pending.slice(lf + 1);
		write({ type: "response", id: command.id, command: command.type, success: true });
		if (command.type === "prompt") {
			write({
				type: "extension_error",
				extensionPath: "/srv/internal/path/ext.ts",
				event: "message_end",
				error: "INJECTED-error",
			});
			write({
				type: "extension_error",
				extensionPath: "/srv/internal/path/ext.ts",
				event: { x: 1 },
			});
			write({ type: "agent_settled" });
		}
		lf = pending.indexOf("\n");
	}
});
process.stdin.on("end", () => process.exit(0));
