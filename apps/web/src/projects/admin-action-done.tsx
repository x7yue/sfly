import type { AdminActionView } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { MemberText, UntrustedText } from "#/components/untrusted-text";
import { PROJECTS, scopesText } from "#/lib/copy";
import { useProjects } from "#/lib/project";

type Done = NonNullable<AdminActionView["done"]>;

const LINK = "underline decoration-border underline-offset-2";

/** 修改场景时改了的几项的说法（`scenario_updated.changed`）。 */
const SCENARIO_SETTING_LABEL = {
	name: "名称",
	description: "说明",
	run_notification: "运行通知",
	focus_items: "关注项",
} as const;

/**
 * 「平台管理员的操作」里「做了什么」的一句话（#1089、#1119）：写下时算好的种类和对象。成员写的名字（项目名、场景名、预设名、
 * 密钥名、令牌名、机器人名、包名）按字段表、登录名、Agent 名按单行的不可信文字显示；场景、运行链到它的页面。
 */
export function DoneText({ project, done }: { project: string; done: Done }): ReactNode {
	const projects = useProjects();
	/** 副本可能在别的项目（#930）：按项目标识取显示名，取不到就显示标识本身（两者都是成员写的，按字段表显示）。 */
	const projectName = (id: string) =>
		projects.data?.projects.find((item) => item.id === id)?.display_name ?? id;
	const login = (name: string) => <UntrustedText text={name} mode="line" />;
	const agent = (name: string) => (
		<>
			Agent <span className="font-mono">{login(name)}</span>
		</>
	);
	const devAgent = (name: string) => (
		<>
			开发 Agent <span className="font-mono">{login(name)}</span>
		</>
	);
	const role = (r: keyof typeof PROJECTS.role) => PROJECTS.role[r];
	const scenarioLink = (id: string, name: string, at = project) => (
		<Link to="/p/$project/orchestrations/$id" params={{ project: at, id }} className={LINK}>
			<MemberText field="scenario.name" text={name} />
		</Link>
	);
	const scenario = (id: string, name: string, at = project) => (
		<>场景「{scenarioLink(id, name, at)}」</>
	);
	const preset = (name: string) => (
		<>
			运行预设「
			<MemberText field="preset.name" text={name} />」
		</>
	);
	const run = (id: string, text: string) => (
		<Link to="/p/$project/runs/$id" params={{ project, id }} className={LINK}>
			{text}
		</Link>
	);
	const bot = (name: string) => (
		<>
			飞书机器人「
			<MemberText field="feishu_bot.name" text={name} />」
		</>
	);
	switch (done.kind) {
		// ---- 项目和成员 ----
		case "project_created":
			return (
				<>
					建了项目「
					<MemberText field="project.display_name" text={done.display_name} />」
				</>
			);
		case "project_renamed":
			return (
				<>
					把项目的显示名从「
					<MemberText field="project.display_name" text={done.from} />
					」改成「
					<MemberText field="project.display_name" text={done.display_name} />」
				</>
			);
		case "member_added":
			return (
				<>
					加了成员 {login(done.login_name)}（{role(done.role)}）
				</>
			);
		case "member_role_changed":
			return done.from === done.role ? (
				<>
					成员 {login(done.login_name)} 的角色没有变（{role(done.role)}）
				</>
			) : (
				<>
					把成员 {login(done.login_name)} 从{role(done.from)}改成{role(done.role)}
				</>
			);
		case "member_removed":
			return (
				<>
					移除了成员 {login(done.login_name)}（原来是{role(done.role)}）
				</>
			);
		case "secret_set":
			return (
				<>
					{done.created ? "新建了项目密钥 " : "重新设置了项目密钥 "}
					<span className="font-mono">
						<MemberText field="secret.name" text={done.name} />
					</span>
					{!done.created && " 的值"}
				</>
			);
		case "secret_deleted":
			return (
				<>
					删除了项目密钥{" "}
					<span className="font-mono">
						<MemberText field="secret.name" text={done.name} />
					</span>
				</>
			);
		case "token_issued":
			return (
				<>
					签发了项目令牌「
					<MemberText field="token.name" text={done.name} />
					」（范围：{scopesText(done.scopes)}）
				</>
			);
		case "token_revoked":
			return (
				<>
					吊销了项目令牌「
					<MemberText field="token.name" text={done.name} />」
				</>
			);
		// ---- 场景和运行预设 ----
		case "scenario_created":
			return <>建了{scenario(done.scenario_id, done.name)}</>;
		case "scenario_version_saved":
			return (
				<>
					保存了{scenario(done.scenario_id, done.name)} v{done.version}
				</>
			);
		case "scenario_updated": {
			const others = done.changed
				.filter((field) => field !== "name" || done.from_name === null)
				.map((field) => SCENARIO_SETTING_LABEL[field])
				.join("、");
			if (done.from_name === null) {
				return (
					<>
						改了{scenario(done.scenario_id, done.name)}的{others}
					</>
				);
			}
			return (
				<>
					把场景「
					<MemberText field="scenario.name" text={done.from_name} />
					」改名为「{scenarioLink(done.scenario_id, done.name)}」
					{others !== "" && <>，改了它的{others}</>}
				</>
			);
		}
		case "scenario_copied": {
			// 记录写在源项目，副本可能在目标项目（#930）：链接按副本所在的项目拼，提到别的项目时写出是哪个。
			const elsewhere = done.copy_project !== project;
			return (
				<>
					复制了{scenario(done.scenario_id, done.name)}，副本是
					{scenario(done.copy_id, done.copy_name, done.copy_project)}
					{elsewhere && (
						<>
							（在项目「
							<MemberText field="project.display_name" text={projectName(done.copy_project)} />
							」里）
						</>
					)}
				</>
			);
		}
		case "scenario_archived":
			return <>归档了{scenario(done.scenario_id, done.name)}</>;
		case "scenario_unarchived":
			return <>恢复了已归档的{scenario(done.scenario_id, done.name)}</>;
		case "preset_created":
			return (
				<>
					给{scenario(done.scenario_id, done.scenario_name)}建了{preset(done.name)}
				</>
			);
		case "preset_updated":
			return done.from_name === null ? (
				<>
					改了{scenario(done.scenario_id, done.scenario_name)}的{preset(done.name)}
				</>
			) : (
				<>
					把{scenario(done.scenario_id, done.scenario_name)}的{preset(done.from_name)}改名为「
					<MemberText field="preset.name" text={done.name} />」
				</>
			);
		case "preset_copied":
			return (
				<>
					复制了{scenario(done.scenario_id, done.scenario_name)}的{preset(done.source_name)}
					，副本是「
					<MemberText field="preset.name" text={done.name} />」
				</>
			);
		case "preset_deleted":
			return (
				<>
					删除了{scenario(done.scenario_id, done.scenario_name)}的{preset(done.name)}
				</>
			);
		// ---- 运行 ----
		case "run_triggered":
			return (
				<>
					触发了{scenario(done.scenario_id, done.scenario_name)} v{done.version} 的一次
					{run(done.run_id, "运行")}
				</>
			);
		case "run_cancelled":
			return (
				<>
					{done.forced ? "强制取消了" : "取消了"}
					{scenario(done.scenario_id, done.scenario_name)}的一次{run(done.run_id, "运行")}
				</>
			);
		// ---- Agent ----
		case "agent_updated_now":
			return (
				<>
					让 {agent(done.agent)} 立即更新
					{done.terminated > 0 ? `，终止了它手上的 ${done.terminated} 个任务` : "（手上没有任务）"}
				</>
			);
		case "agent_credential_issued":
		case "agent_credential_imported":
		case "agent_credential_revoked":
			return (
				<>
					{done.kind === "agent_credential_revoked" ? "吊销了 " : "为 "}
					{agent(done.agent)}
					{done.kind === "agent_credential_issued"
						? " 签发了凭据"
						: done.kind === "agent_credential_imported"
							? " 导入了凭据哈希"
							: " 的凭据"}
					{done.prefix !== "" && (
						<>
							（前缀 <span className="font-mono">{done.prefix}</span>）
						</>
					)}
				</>
			);
		case "agent_disabled":
			return <>停用了 {agent(done.agent)}</>;
		case "agent_enabled":
			return <>恢复了停用的 {agent(done.agent)}</>;
		case "agent_deregistered":
			return <>注销了 {agent(done.agent)}（名字已释放，历史记录保留）</>;
		case "dev_agent_registered":
			return <>注册了{devAgent(done.agent)}</>;
		case "dev_agent_revoked":
			return <>吊销了{devAgent(done.agent)} 的凭据</>;
		// ---- 飞书机器人、节点包 ----
		case "feishu_bot_created":
			return <>登记了{bot(done.name)}</>;
		case "feishu_bot_webhook_replaced":
			return <>重新设置了{bot(done.name)}的 Webhook 地址</>;
		case "feishu_bot_removed":
			return <>删除了{bot(done.name)}</>;
		case "feishu_bot_tested":
			return (
				<>
					给{bot(done.name)}发了测试消息（{done.ok ? "送达了" : "没有送达"}）
				</>
			);
		case "package_published":
			return (
				<>
					发布了节点包{" "}
					<span className="font-mono">
						<MemberText field="package.name" text={done.name} /> {login(done.version)}
					</span>
				</>
			);
	}
}
