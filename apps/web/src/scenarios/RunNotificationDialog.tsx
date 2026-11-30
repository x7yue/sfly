import {
	feishuBotsApi,
	type OrchestrationBase,
	orchestrationsApi,
	RUN_NOTIFICATION_NOTE_MAX,
	RUN_NOTIFICATION_TITLE_MAX,
	type RunNotificationSettings,
	type RunNotificationTrigger,
} from "@sfly/schema";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { DocPageLink } from "#/components/doc-page-link";
import { notify } from "#/components/feedback/notify";
import { MemberText } from "#/components/untrusted-text";
import { FeishuBotSelect } from "#/editor/inspector/FeishuBotSelect";
import { apiQuery, callApi } from "#/lib/api";
import { DOC_PAGE, PAGE, TERM } from "#/lib/copy";
import { INLINE_LINK } from "#/lib/inline-link";
import { useProject } from "#/lib/project";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { FormAlert, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { useInvalidateScenarios } from "./dialogs";

/** 触发条件的文字（GLOSSARY「运行通知」）。 */
const TRIGGERS: ReadonlyArray<{ value: RunNotificationTrigger; label: string }> = [
	{ value: "failed", label: "仅失败" },
	{ value: "failed_or_cancelled", label: "失败和取消" },
];

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * 运行通知是兜底：场景运行失败（或取消）时，由控制面往选中的飞书机器人发一张卡片，成功的运行不发；
 * 日常的结果由场景里的节点用 `ctx.notify` 发。这些设置和名称、说明一样不属于场景版本，修改后立即生效、不产生新版本。
 * 机器人为空即关闭；选中的机器人已被删除时给出提示，运行不受影响。
 */
export function RunNotificationDialog({
	scenario,
	open,
	onOpenChange,
	returnFocus,
}: {
	scenario: OrchestrationBase;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	returnFocus?: React.RefObject<HTMLElement | null>;
}) {
	const project = useProject();
	const invalidate = useInvalidateScenarios();
	const bots = useQuery({
		...apiQuery(feishuBotsApi.list, { params: { project } }),
		enabled: open,
	});
	const [settings, setSettings] = useState<RunNotificationSettings>(scenario.run_notification);
	useEffect(() => {
		if (open) setSettings(scenario.run_notification);
	}, [open, scenario.run_notification]);
	const save = useMutation({
		mutationFn: (value: RunNotificationSettings) =>
			callApi(orchestrationsApi.update, {
				params: { id: scenario.id },
				body: { run_notification: value },
			}),
		onSuccess: async () => {
			onOpenChange(false);
			notify.success("已保存运行通知");
			await invalidate();
		},
	});
	useEffect(() => {
		if (open) save.reset();
	}, [open, save.reset]);
	const registered = bots.data?.bots ?? [];
	const missing =
		settings.bot !== null &&
		bots.data !== undefined &&
		!registered.some((b) => b.name === settings.bot);
	const set = (changes: Partial<RunNotificationSettings>) =>
		setSettings((current) => ({ ...current, ...changes }));

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent finalFocus={returnFocus}>
				<form
					onSubmit={(e) => {
						e.preventDefault();
						save.mutate(settings);
					}}
				>
					<DialogHeader>
						<DialogTitle>{TERM.runNotification}</DialogTitle>
						<DialogDescription>
							运行出问题时往选中的{TERM.feishuBot}
							发一张卡片，写明第一个失败的节点和原因，不用在链上加节点。这些设置不属于场景版本，
							修改后不会生成新版本，立即生效；复制场景时一并复制。
						</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<FormField label={TERM.feishuBot}>
							{(control) => (
								<FeishuBotSelect
									control={control}
									label={TERM.feishuBot}
									value={settings.bot ?? undefined}
									bots={registered}
									emptyLabel="（不发送运行通知）"
									invalid={missing}
									onChange={(bot) => set({ bot: bot ?? null })}
								/>
							)}
						</FormField>
						{missing && (
							<p role="alert" className="m-0 text-xs text-danger-fg">
								{TERM.feishuBot}「
								<MemberText field="feishu_bot.name" text={settings.bot ?? ""} />
								」已被删除，满足触发条件的运行不会发送通知，运行抽屉里记为「未发送」。
								可以换一个机器人，或者到
								<Link to="/p/$project/feishu-bots" params={{ project }} className={INLINE_LINK}>
									{PAGE.feishuBots}
								</Link>
								重新登记同名的机器人。
							</p>
						)}
						<FormField
							label="触发条件"
							help={
								<>
									按上面选的发：只在失败时发，或者失败和被取消时发。成功的运行不发运行通知，日常的结果由场景里的节点用{" "}
									<code className="font-mono">ctx.notify</code> 发，见
									<DocPageLink page="feishu-notify">「{DOC_PAGE["feishu-notify"]}」</DocPageLink>
									。不想发运行通知，就把{TERM.feishuBot}设成「（不发送运行通知）」。
								</>
							}
						>
							{(control) => (
								<NativeSelect
									{...control}
									value={settings.trigger}
									onChange={(e) => set({ trigger: e.target.value as RunNotificationTrigger })}
								>
									{TRIGGERS.map((t) => (
										<NativeSelectOption key={t.value} value={t.value}>
											{t.label}
										</NativeSelectOption>
									))}
								</NativeSelect>
							)}
						</FormField>
						<FormField
							label="卡片标题"
							help="留空时用场景名。群里有多个场景或环境时，可以写成「【订单压测-A 环境】」。"
						>
							{(control) => (
								<Input
									{...control}
									value={settings.title}
									onChange={(e) => set({ title: e.target.value })}
									maxLength={RUN_NOTIFICATION_TITLE_MAX}
									placeholder={scenario.name}
								/>
							)}
						</FormField>
						<FormField label="附加说明" help="Markdown，放在卡片正文的最前面，可以 @ 人。">
							{(control) => (
								<Textarea
									{...control}
									value={settings.note}
									onChange={(e) => set({ note: e.target.value })}
									maxLength={RUN_NOTIFICATION_NOTE_MAX}
									rows={3}
								/>
							)}
						</FormField>
						{save.isError && <FormAlert>{errorText(save.error)}</FormAlert>}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={save.isPending}>
							保存
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
