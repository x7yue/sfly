import {
	domainKey,
	dotSegmentMessage,
	FEISHU_BOT_NAME_MAX,
	type FeishuBotReference,
	type FeishuBotView,
	feishuBotsApi,
	isDotSegment,
	isHttpUrl,
	SIGNATURE_SECRET_MAX,
} from "@sfly/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useEffect, useRef, useState } from "react";
import { ErrorMessage } from "#/components/feedback/error-message";
import { notify } from "#/components/feedback/notify";
import { MemberText, UntrustedText } from "#/components/untrusted-text";
import { apiQuery, callApi } from "#/lib/api";
import { cn } from "#/lib/cn";
import { FEISHU_BOT_SETUP, INSPECTOR_PAGE, TERM } from "#/lib/copy";
import { INLINE_LINK } from "#/lib/inline-link";
import { member } from "#/lib/member-fields";
import { useProject } from "#/lib/project";
import { fixed } from "#/lib/untrusted-text";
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

/**
 * 飞书机器人的弹窗（ADR 0020、ADR 0037）：登记、替换 Webhook 地址、设置签名密钥、删除确认。成功后让飞书机器人领域的查询
 * 全部重新获取。接口只返回打码的地址和「有没有设置过签名密钥」，所以修改时只能整个重新填，看不到原值。
 */

/** 飞书机器人相关查询全部失效。 */
function useInvalidateBots() {
	const queryClient = useQueryClient();
	return () => queryClient.invalidateQueries({ queryKey: domainKey(feishuBotsApi.list) });
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const urlProblem = (url: string): { text: string; immediate: boolean } | undefined => {
	const value = url.trim();
	if (value === "") return { text: "填写 Webhook 地址", immediate: false };
	if (/\s/.test(value)) return { text: "Webhook 地址不能含空白字符", immediate: true };
	return isHttpUrl(value)
		? undefined
		: { text: "Webhook 地址必须是 http 或 https 地址", immediate: false };
};

function WebhookField({
	value,
	onChange,
	label,
	submitted,
	autoFocus,
	inputRef,
}: {
	value: string;
	onChange: (value: string) => void;
	label: string;
	submitted: boolean;
	autoFocus?: boolean;
	inputRef?: React.Ref<HTMLInputElement>;
}) {
	const [left, setLeft] = useState(false);
	const problem = urlProblem(value);
	const shown = problem && (problem.immediate || left || submitted) ? problem.text : undefined;
	return (
		<FormField label={label} required error={shown}>
			{(control) => (
				<Input
					{...control}
					ref={inputRef}
					type="url"
					value={value}
					onChange={(e) => onChange(e.target.value)}
					onBlur={() => setLeft(true)}
					placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/…"
					autoComplete="off"
					spellCheck={false}
					autoFocus={autoFocus}
					className="font-mono"
				/>
			)}
		</FormField>
	);
}

const REGISTER_HELP = `${FEISHU_BOT_SETUP.add}场景和节点按名称选择机器人。名称创建后不能修改，要换名称请新建一个再删除旧的。${FEISHU_BOT_SETUP.signature}`;

/** 签名密钥的问题（服务端同样的规则，这里只是提前告诉人）。空着是允许的：不开启签名校验。 */
const signatureProblem = (secret: string): string | undefined => {
	const value = secret.trim();
	if (value === "") return undefined;
	if (/\s/.test(value)) return "签名密钥不能含空白字符";
	return value.length > SIGNATURE_SECRET_MAX
		? `签名密钥不能超过 ${SIGNATURE_SECRET_MAX} 个字符`
		: undefined;
};

/**
 * 签名密钥（#478）：可选的输入框，`type="password"`——它和 Webhook 地址一样是凭据，页面不显示已经登记的值，
 * 也尽量不留在屏幕上。空着表示这个机器人没有开签名校验。
 */
function SignatureField({
	value,
	onChange,
	label,
	submitted,
	autoFocus,
	inputRef,
}: {
	value: string;
	onChange: (value: string) => void;
	label: string;
	submitted: boolean;
	autoFocus?: boolean;
	inputRef?: React.Ref<HTMLInputElement>;
}) {
	const [left, setLeft] = useState(false);
	const problem = signatureProblem(value);
	const shown = problem && (left || submitted) ? problem : undefined;
	return (
		<FormField label={label} error={shown} help={FEISHU_BOT_SETUP.signatureField}>
			{(control) => (
				<Input
					{...control}
					ref={inputRef}
					type="password"
					value={value}
					onChange={(e) => onChange(e.target.value)}
					onBlur={() => setLeft(true)}
					autoComplete="new-password"
					spellCheck={false}
					autoFocus={autoFocus}
					className="font-mono"
					maxLength={SIGNATURE_SECRET_MAX}
				/>
			)}
		</FormField>
	);
}

/** 登记一个飞书机器人：名称（创建后不能修改）和 Webhook 地址。 */
export function RegisterBotDialog({
	open,
	onOpenChange,
	focusAfter,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	focusAfter: (name: string) => HTMLElement | null;
}) {
	const project = useProject();
	const [name, setName] = useState("");
	const [url, setUrl] = useState("");
	const [signature, setSignature] = useState("");
	const [submitted, setSubmitted] = useState(false);
	const nameInput = useRef<HTMLInputElement>(null);
	const urlInput = useRef<HTMLInputElement>(null);
	const signatureInput = useRef<HTMLInputElement>(null);
	const registered = useRef<string | null>(null);
	const invalidate = useInvalidateBots();
	const register = useMutation({
		mutationFn: (body: { name: string; webhook_url: string; signature_secret?: string }) =>
			callApi(feishuBotsApi.create, { params: { project }, body }),
		onSuccess: async (created) => {
			registered.current = created.name;
			await invalidate();
			onOpenChange(false);
			notify.success([
				fixed`已登记飞书机器人「`,
				member("feishu_bot.name", created.name),
				fixed`」`,
			]);
		},
	});
	useEffect(() => {
		if (open) {
			setName("");
			setUrl("");
			setSignature("");
			setSubmitted(false);
			registered.current = null;
			register.reset();
		}
	}, [open, register.reset]);
	const nameProblem =
		name.trim() === ""
			? "填写机器人名称"
			: isDotSegment(name.trim())
				? dotSegmentMessage("机器人名称")
				: undefined;
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				finalFocus={() => (registered.current ? focusAfter(registered.current) : null)}
			>
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						if (nameProblem) nameInput.current?.focus();
						else if (urlProblem(url)) urlInput.current?.focus();
						else if (signatureProblem(signature)) signatureInput.current?.focus();
						else {
							register.mutate({
								name: name.trim(),
								webhook_url: url.trim(),
								...(signature.trim() === "" ? {} : { signature_secret: signature.trim() }),
							});
						}
					}}
				>
					<DialogHeader>
						<DialogTitle>登记飞书机器人</DialogTitle>
						<DialogDescription>{REGISTER_HELP}</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<FormField label="名称" required error={submitted ? nameProblem : undefined}>
							{(control) => (
								<Input
									{...control}
									ref={nameInput}
									value={name}
									onChange={(e) => setName(e.target.value)}
									maxLength={FEISHU_BOT_NAME_MAX}
									autoComplete="off"
									autoFocus
								/>
							)}
						</FormField>
						<WebhookField
							value={url}
							onChange={setUrl}
							label="Webhook 地址"
							submitted={submitted}
							inputRef={urlInput}
						/>
						<SignatureField
							value={signature}
							onChange={setSignature}
							label="签名密钥（可选）"
							submitted={submitted}
							inputRef={signatureInput}
						/>
						{register.isError && <FormAlert>{errorText(register.error)}</FormAlert>}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={register.isPending}>
							登记
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** 替换 Webhook 地址：只能整个替换，页面看不到原值。签名密钥不填就沿用原值。 */
export function ReplaceWebhookDialog({
	bot,
	open,
	onOpenChange,
	onReplaced,
}: {
	bot: FeishuBotView;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** 替换成功后（旧的测试结果已经不适用）。 */
	onReplaced: () => void;
}) {
	const project = useProject();
	const [url, setUrl] = useState("");
	const [submitted, setSubmitted] = useState(false);
	const urlInput = useRef<HTMLInputElement>(null);
	const invalidate = useInvalidateBots();
	const replace = useMutation({
		mutationFn: (webhook_url: string) =>
			callApi(feishuBotsApi.update, {
				params: { project, name: bot.name },
				body: { webhook_url },
			}),
		onSuccess: async () => {
			onOpenChange(false);
			onReplaced();
			notify.success([
				fixed`已替换「`,
				member("feishu_bot.name", bot.name),
				fixed`」的 Webhook 地址`,
			]);
			await invalidate();
		},
	});
	useEffect(() => {
		if (open) {
			setUrl("");
			setSubmitted(false);
			replace.reset();
		}
	}, [open, replace.reset]);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						if (urlProblem(url)) urlInput.current?.focus();
						else replace.mutate(url.trim());
					}}
				>
					<DialogHeader>
						<DialogTitle>
							替换「
							<MemberText field="feishu_bot.name" text={bot.name} />
							」的 Webhook 地址
						</DialogTitle>
						<DialogDescription>
							Webhook 地址相当于一个凭据，页面不显示原来的地址，只能整个替换。当前地址{" "}
							<span className="font-mono">{bot.webhook_url}</span>
						</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<WebhookField
							value={url}
							onChange={setUrl}
							label="新的 Webhook 地址"
							submitted={submitted}
							autoFocus
							inputRef={urlInput}
						/>
						{replace.isError && <FormAlert>{errorText(replace.error)}</FormAlert>}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={replace.isPending}>
							替换
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/**
 * 设置或替换签名密钥（#478）：页面不显示已经登记的密钥，只能整个重新填（`type="password"`，也不留在屏幕上）。
 * 换了密钥之后旧的测试结果已经不适用，`onReplaced` 用来清掉它。
 */
export function SignatureDialog({
	bot,
	open,
	onOpenChange,
	onReplaced,
}: {
	bot: FeishuBotView;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** 设置成功后（旧的测试结果已经不适用）。 */
	onReplaced: () => void;
}) {
	const project = useProject();
	const [secret, setSecret] = useState("");
	const [submitted, setSubmitted] = useState(false);
	const secretInput = useRef<HTMLInputElement>(null);
	const invalidate = useInvalidateBots();
	const setSignature = useMutation({
		mutationFn: (signature_secret: string) =>
			callApi(feishuBotsApi.update, {
				params: { project, name: bot.name },
				body: { signature_secret },
			}),
		onSuccess: async () => {
			onOpenChange(false);
			onReplaced();
			notify.success([fixed`已设置「`, member("feishu_bot.name", bot.name), fixed`」的签名密钥`]);
			await invalidate();
		},
	});
	useEffect(() => {
		if (open) {
			setSecret("");
			setSubmitted(false);
			setSignature.reset();
		}
	}, [open, setSignature.reset]);
	const problem = signatureProblem(secret);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						if (problem || secret.trim() === "") secretInput.current?.focus();
						else setSignature.mutate(secret.trim());
					}}
				>
					<DialogHeader>
						<DialogTitle>
							{bot.signature ? "替换「" : "设置「"}
							<MemberText field="feishu_bot.name" text={bot.name} />
							」的签名密钥
						</DialogTitle>
						<DialogDescription>
							{bot.signature
								? "签名密钥相当于一个凭据，页面不显示原来的密钥，只能整个替换。"
								: "飞书群里这个机器人开了「签名校验」时，把飞书给出的密钥填在这里；控制面之后每次发消息都会带上时间戳和签名。"}
						</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<SignatureField
							value={secret}
							onChange={setSecret}
							label="签名密钥"
							submitted={submitted}
							autoFocus
							inputRef={secretInput}
						/>
						{setSignature.isError && <FormAlert>{errorText(setSignature.error)}</FormAlert>}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={setSignature.isPending}>
							{bot.signature ? "替换" : "设置"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** 一处引用的说明（场景里的哪个地方）。输入键是节点包声明的、不限字符，所以单独过 `UntrustedText`；节点 ID 是成员写的，按字段表。 */
function ReferenceText({ reference }: { reference: FeishuBotReference }) {
	switch (reference.kind) {
		case "feishu_bot_input":
			return (
				<>
					节点 <MemberText field="node.id" text={reference.node_id} /> 的输入{" "}
					<UntrustedText text={reference.input} />
				</>
			);
		case "run_notification":
			return `${TERM.runNotification}（${INSPECTOR_PAGE.sceneSettings}）`;
	}
}

/** 引用这个机器人的场景：删除之前列出，让人知道删除会影响哪些场景。 */
function BotReferences({ bot, enabled }: { bot: FeishuBotView; enabled: boolean }) {
	const project = useProject();
	const references = useQuery({
		...apiQuery(feishuBotsApi.references, { params: { project, name: bot.name } }),
		enabled,
	});
	if (references.isPending)
		return <p className="m-0 text-meta text-muted-foreground">正在查找引用这个机器人的场景…</p>;
	if (references.isError) {
		return (
			<p role="alert" className="m-0 text-meta text-danger">
				无法查找引用这个机器人的场景：
				<ErrorMessage error={references.error} />
			</p>
		);
	}
	const { scenarios } = references.data;
	// 按引用的种类写后果（#1078）：节点的输入和运行通知被删掉机器人时的后果不一样，只写这次有的。
	const used = (kind: FeishuBotReference["kind"]) =>
		scenarios.some((s) => s.references.some((r) => r.kind === kind));
	const byNodes = used("feishu_bot_input");
	const notified = used("run_notification");
	if (scenarios.length === 0) {
		return <p className="m-0 text-meta text-ink-subtle">没有场景引用这个机器人。</p>;
	}
	return (
		<div className="flex flex-col gap-1.5">
			<p className="m-0 text-meta text-ink-subtle">
				下面 {scenarios.length} 个场景的最新版本引用了这个机器人。
				{byNodes && "删除后这些节点的输入选的机器人不存在，保存时会有警告，触发时会被拦下。"}
				{notified &&
					"运行通知的设置不会被改动，运行结束时在运行抽屉里记为「未发送：机器人已删除」，运行不受影响。"}
			</p>
			<ul aria-label="引用这个机器人的场景" className="m-0 flex list-none flex-col gap-1 p-0">
				{scenarios.map((s) => (
					<li key={s.orchestration_id} className="flex flex-col text-meta">
						<Link
							to="/p/$project/orchestrations/$id"
							params={{ project, id: s.orchestration_id }}
							className={cn("w-fit", INLINE_LINK)}
						>
							<MemberText field="scenario.name" text={s.name} />
						</Link>
						<span className="text-muted-foreground">
							{s.references.map((reference, index) => (
								// 引用没有自己的编号，列表只由服务端按顺序给出、不在页面上重排：按位置做 key。
								// biome-ignore lint/suspicious/noArrayIndexKey: 同上
								<Fragment key={index}>
									{index > 0 && "、"}
									<ReferenceText reference={reference} />
								</Fragment>
							))}
						</span>
					</li>
				))}
			</ul>
		</div>
	);
}

/** 删除确认；先列出引用这个机器人的场景。 */
export function DeleteBotDialog({
	bot,
	open,
	onOpenChange,
}: {
	bot: FeishuBotView;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const project = useProject();
	const invalidate = useInvalidateBots();
	const remove = useMutation({
		mutationFn: () => callApi(feishuBotsApi.remove, { params: { project, name: bot.name } }),
		onSuccess: async () => {
			onOpenChange(false);
			notify.success([fixed`已删除飞书机器人「`, member("feishu_bot.name", bot.name), fixed`」`]);
			await invalidate();
		},
	});
	useEffect(() => {
		if (open) remove.reset();
	}, [open, remove.reset]);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						删除飞书机器人「
						<MemberText field="feishu_bot.name" text={bot.name} />
						」？
					</DialogTitle>
					<DialogDescription>
						删除后，这个名称不再对应任何机器人，之后可以用同一个名称重新登记。飞书群里的机器人不受影响。
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<BotReferences bot={bot} enabled={open} />
					{remove.isError && <FormAlert>删除失败：{errorText(remove.error)}</FormAlert>}
				</DialogBody>
				<DialogFooter>
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						取消
					</Button>
					<Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
						删除
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
