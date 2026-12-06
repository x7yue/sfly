// 第一句话照常做完；之后收到 clear_queue 就退出（退出码 5，不回应）的假 pi。
let pending = "";
const write = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
process.stdin.on("data", (chunk) => {
	pending += chunk.toString("utf8");
	let lf = pending.indexOf("\n");
	while (lf !== -1) {
		const command = JSON.parse(pending.slice(0, lf));
		pending = pending.slice(lf + 1);
		if (command.type === "clear_queue") process.exit(5);
		write({ type: "response", id: command.id, command: command.type, success: true });
		if (command.type === "prompt") write({ type: "agent_settled" });
		lf = pending.indexOf("\n");
	}
});
process.stdin.on("end", () => process.exit(0));
