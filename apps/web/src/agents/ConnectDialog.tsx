import type { RefObject } from "react";
import { CONNECT_PANEL } from "#/agents/agents-model";
import { ConnectSteps } from "#/agents/ConnectPanel";
import { DocPageLink } from "#/components/doc-page-link";
import { AGENT_ADMIN } from "#/lib/copy";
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
import { KeyRoundIcon } from "@/components/ui/icon";

/**
 * 「接入一个新的 Agent」弹窗（04-E）：三步接入说明 + 可复制的注册命令。
 * 管理员在这里点「为新 Agent 签发凭据」进入签发（CredentialsDialog）；没有管理范围的人只看到说明和请管理员签发。
 */
export function ConnectDialog({
	open,
	onOpenChange,
	command,
	canAdmin,
	onIssue,
	returnFocus,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	command: string;
	canAdmin: boolean;
	/** 管理员点「为新 Agent 签发凭据」：关掉本弹窗，由页面打开 CredentialsDialog（name=null）。 */
	onIssue: () => void;
	/** 关掉之后焦点回到的元素（页头「接入 Agent」按钮）。 */
	returnFocus?: RefObject<HTMLElement | null>;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent data-slot="connect-dialog" finalFocus={returnFocus} className="max-w-[720px]">
				<DialogHeader>
					<DialogTitle>{CONNECT_PANEL.title}</DialogTitle>
					<DialogDescription>
						{CONNECT_PANEL.description}
						<br />
						在测试机上运行下面的命令：识别架构、下载并校验 Agent，写入配置并注册 systemd 服务。Agent
						按名称注册，同名重新连接会替换旧连接。每台 Agent 用自己的凭据连接：
						{canAdmin
							? "点下面的「为新 Agent 签发凭据」生成写好名字的安装命令。"
							: `${AGENT_ADMIN.askAdmin}，签发之后命令里的名字要和凭据的名字一致。`}
						凭据经环境变量 <code className="font-mono">SFLY_TOKEN</code>{" "}
						传给安装命令：命令运行之后在提示处粘贴凭据（<code className="font-mono">read -rs</code>
						，输入不显示，也不放在命令行参数里）。开发机、配置和自动更新见开发文档的「
						<DocPageLink page="install-agent" />
						」。
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<ConnectSteps command={command} />
				</DialogBody>
				{canAdmin && (
					<DialogFooter>
						<Button variant="primary" onClick={onIssue}>
							<KeyRoundIcon />
							为新 Agent 签发凭据
						</Button>
					</DialogFooter>
				)}
			</DialogContent>
		</Dialog>
	);
}
