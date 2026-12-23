import { expect, type Locator } from "@playwright/test";
import type { E2eFixtures } from "./fixtures";

/**
 * 等弹窗的进场过渡停下再截图。Base UI 在弹窗挂载后的下一帧才去掉 `data-starting-style`、开始 opacity 与 scale 的过渡
 * （DIALOG_MOTION，--dur-base）；过渡没走完就截时弹窗还略小于 1，文字看不出来，但图标描边的抗锯齿会差一点点。
 */
export async function settleDialog(dialog: Locator) {
	await expect
		.poll(
			() =>
				dialog.evaluate((el) => {
					if (el.hasAttribute("data-starting-style")) return true;
					return el.getAnimations({ subtree: true }).some((a) => a.playState === "running");
				}),
			{ message: "弹窗的进场过渡没有停下" },
		)
		.toBe(false);
}

/** 两台固定属性的 Agent：linux 有装好的节点包，mac 有公开地址。跨页面的视觉用例重复用同一组。 */
export async function twoAgents(connectAgent: E2eFixtures["connectAgent"]) {
	await connectAgent({
		name: "agent-linux",
		agentVersion: "0.1.0",
		os: "linux",
		arch: "x86_64",
		slots: 4,
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
		capabilities: [{ name: "files", version: 1 }],
		peer: { port: 50052 },
	});
	const mac = await connectAgent({
		name: "agent-mac",
		agentVersion: "0.1.0",
		os: "macos",
		arch: "aarch64",
		slots: 2,
		capabilities: [{ name: "files", version: 1 }],
		peer: { port: 50052, publicAddress: "10.20.30.40" },
	});
	return mac;
}
