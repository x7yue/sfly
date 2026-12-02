// 助手页和会话页的文案（从 lib/copy.ts 原样搬出来：copy.ts 超过了单文件 1000 行的上限）。引用照旧从 `#/lib/copy` 取，那里再导出。

/**
 * 助手页和会话页（#542，GLOSSARY「助手」「会话」「一轮」「工作台」「助手服务」）。页面只认平台的会话事件，
 * 文字里不出现底层的名字。
 */
export const SESSION = {
	/** 助手页顶部的就绪一行：就绪时写工作台在线；不就绪时逐条写缺什么（原因来自就绪状态的 `problems`）。 */
	ready: (workbench: string | null) =>
		workbench === null ? "可以用" : `可以用 · 工作台 ${workbench} 在线`,
	notReady: "现在不能用：",
	/**
	 * 工作台够得着项目外 Agent 的能力端口（#498，就绪状态的 `exposure`）：哪几台、什么地址，该找谁做什么，隔离做到哪一层
	 * （ADR 0029「隔离做到哪一层」，#504 之后能力端口要票据，这一行是诊断）。不挡着用助手。
	 */
	exposure: {
		title: "工作台连得到项目外 Agent 的能力端口：",
		hint: "出网名单没有挡住它们：端口连得上，只是调用要票据。请部署者把它们从出网名单（SFLY_WORKBENCH_EGRESS）里去掉，或检查网络。",
		isolation:
			"机器层面按项目隔离：Agent 的能力端口只接受同一个项目的票据，出网名单是另一层防护（部署文档「助手和工作台」）。",
		/** 没测成的项目外 Agent 只给个数：名字和地址是别的项目的。 */
		unmeasured: (count: number) => `另有 ${count} 台项目外的 Agent 没测成（不算连不通）。`,
		/**
		 * 最近一轮整个没测成：`noProbe` 是没有给这台工作台配置探测地址（SFLY_FIREWALL_PROBES），否则是探测服务连不上；
		 * `last` 是上次测成的时间。
		 */
		failed: (at: string, noProbe: boolean, last: string | null) =>
			`${at} 那一轮没测成工作台够不够得着项目外的 Agent（` +
			(noProbe
				? "没有给这台工作台配置出网名单的探测地址 SFLY_FIREWALL_PROBES"
				: "出网名单容器上的探测服务连不上") +
			"，请部署者检查）" +
			(last === null ? "，之前也没有测成过。" : `，上面是 ${last} 测成的结果。`),
	},
	workbenchOffline: (workbench: string) => `工作台 ${workbench} 不在线`,
	/**
	 * 会话的「联调时可以使用项目密钥」（#497，`use_project_secrets`）：会话页的开关、助手页新建时的勾选、成果栏和时间线上运行的标记。
	 * 说法和控制面一致：没勾选时会话触发的运行「不解析 secret 参数」（`secret_params_withheld` 的说明），带 secret 值的任务不派到工作台
	 * （`secret_task_on_workbench`）；放行办法也和控制面的报错写的一样：触发时给值，或者勾选它。只有人能改，会话令牌改不了（403）。
	 */
	/** 会话的勾选（#495）：建会话的表单和会话页共用。 */
	grants: {
		scenarios: "可以改的场景",
		scenariosHint: "助手只能改这个会话自己建的和这里勾选了的场景（联调副本是会话自己建的）。",
		agents: "可以用的 Agent",
		/**
		 * 会话触发的运行只能用勾选了的 Agent（#495）：节点派发到的、节点输入里选的都算；控制面触发时拒绝（`agent_not_granted`），
		 * 运行中途才定下的派发前再查。勾选在触发时记在运行上，之后改只影响之后触发的运行。
		 */
		agentsHint:
			"助手触发的运行只能用这里勾选了的 Agent（节点派发到的和节点输入里选的都算）：用到没勾选的，触发时就被拒绝；运行中途才定下的，派发前再查一次。改勾选只影响之后触发的运行。",
		bots: "可以发消息的机器人",
		/**
		 * 会话触发的运行只往勾选了的机器人发消息（#495，#931）：运行通知和 `ctx.notify` 入队时按会话此刻的勾选和发起人此刻的范围判断，
		 * 不发的不入队、在运行通知的状态（「未发送：原因」）或任务日志里留说明。和 Agent 不同，不是触发时的快照。
		 */
		botsHint:
			"助手触发的运行只往这里勾选了的机器人发消息（运行通知和节点发的通知都算），按发消息那一刻的勾选；会话的发起人没有「运行」权限时一律不发。没发的在运行通知的状态或任务日志里写明原因。",
		choose: "选择",
		search: "搜索",
		empty: "没有可以勾选的",
		none: "没有勾选",
		/** 会话已结束：只列出结束时勾选了什么。 */
		ended: "勾选（会话已结束，不能再改）",
		updateFailed: "勾选没有改成",
		/** 页面开着时会话结束了：结束之后另读一次，读到之前不列清单。 */
		endedLoading: "会话已结束，正在读取结束时的勾选…",
		endedFailed: (reason: string) => `会话已结束，读不到结束时的勾选：${reason}`,
		retry: "重试",
		/** 候选清单读不到（不是「没有可以勾选的」）。 */
		loadFailed: (what: string, reason: string) => `读不到${what}的清单：${reason}`,
		/** 助手页新建会话时勾选下面的一句。 */
		createHint: "只有发起人能改，之后可以在会话页增减。",
		/**
		 * 收起时的一行摘要（#1083）：密钥、场景、Agent、机器人各一段，现在是什么；点「修改」展开成四组勾选，说明在展开之后。
		 * 没勾选 Agent 时写明后果：触发运行要人批准。
		 */
		summary: {
			label: "这个会话的权限",
			secretsOn: "密钥：用",
			secretsOff: "密钥：不用",
			scenariosNone: "场景：只改会话自己建的",
			scenarios: (n: number) => `场景：另加勾选的 ${n} 个`,
			agentsNone: "Agent：没有勾选，触发运行要人批准",
			agents: "Agent：",
			botsNone: "机器人：不发消息",
			bots: "机器人：",
			edit: "修改",
			collapse: "收起",
		},
	},
	secrets: {
		label: "联调时可以使用项目密钥",
		on: "助手触发的运行照常使用场景里的默认值和运行预设里的 secret 值，带 secret 值的任务也可以派到工作台。",
		off: "助手触发的运行不解析 secret 参数（场景里的默认值、运行预设里的值都不用，必填的要在触发时给值），带 secret 值的任务也不派到工作台。",
		scope: "只影响之后触发的运行，助手改不了。",
		/** 会话已结束：开关不再有用，只写结束时是什么。 */
		ended: (on: boolean) => `联调时可以使用项目密钥：${on ? "已勾选" : "没勾选"}（会话已结束）`,
		/** 助手页新建会话时勾选框下面的一句。 */
		createHint:
			"不勾选时，助手触发的运行不解析 secret 参数（场景里的默认值、运行预设里的 secret 值都不用）；之后可以在会话页改。",
		updateFailed: "没有改成",
		/** 运行卡片上的标记：这次运行触发时会话没勾选（`secrets_withheld`）。 */
		withheld: "没有解析 secret 参数",
		withheldTitle:
			"触发时会话没勾选「联调时可以使用项目密钥」：场景里的默认值、运行预设里的 secret 值都没用，只用了触发时给的值",
		/**
		 * 成果栏「运行」下面的一句：有运行标着没有解析时，写明怎么放行。`allowed`、`not_allowed` 是进行中的会话现在勾没勾选；
		 * 会话结束之后（`ended`）不能再勾选、也不能再让助手触发，下面的勾选也不再叫「这个会话的权限」（#1113），只说要新建会话。
		 */
		withheldNote: (state: "allowed" | "not_allowed" | "ended") =>
			({
				allowed:
					"标着「没有解析 secret 参数」的运行是勾选之前触发的。现在已经勾选，让助手重新触发就会使用场景里的默认值和运行预设里的 secret 值。",
				not_allowed:
					"标着「没有解析 secret 参数」的运行没用场景里的默认值和运行预设里的 secret 值。要用，在下面「这个会话的权限」里勾选「联调时可以使用项目密钥」，再让助手重新触发；或者让助手在触发时给值。",
				ended:
					"标着「没有解析 secret 参数」的运行没用场景里的默认值和运行预设里的 secret 值。会话已结束，不能再勾选或重新触发；要用，新建一个会话并勾选「联调时可以使用项目密钥」。",
			})[state],
	},
	/**
	 * 就绪状态里每一种问题后面写该找谁、做什么（和控制面给的「缺什么」那句分开写：「缺什么」带着具体的变量名、哪一台，由控制面写；
	 * 找谁由页面按种类写）。部署者是装平台、配置容器和环境变量的人；项目管理员是项目里有管理权限的成员。
	 * 工作台由项目管理员登记（`PUT /projects/:project/workbench`，#549，部署文档「登记工作台」），不是环境变量，所以「没有登记工作台」找项目管理员。
	 * 工作台本身就是一台 Agent（GLOSSARY「工作台」）：「不在线」「已被停用」和「能力端口不可用」是同一种问题（`workbench_offline`，说明由控制面写）。
	 */
	readinessHint: {
		assistant_not_configured: "请部署者在控制面上开启助手",
		assistant_unreachable: "请部署者检查助手容器有没有在运行",
		workbench_not_set: "请项目管理员登记工作台（见部署文档「登记工作台」）",
		workbench_offline: "请部署者检查工作台有没有在运行、能不能连上控制面、能力端口有没有上报",
		model_not_configured: "请部署者在助手容器上配置模型",
		model_unreachable: "请部署者检查助手容器能不能连上模型",
	},
	input: {
		label: "要做什么？",
		placeholder: "要做什么？例如：给 http_check 加一个超时参数",
		start: "开始",
		starting: "正在开始…",
	},
	list: {
		heading: "会话",
		label: "会话列表",
		empty: "在上面说一句话，助手就会开始。",
		emptyTitle: "还没有会话",
		loadFailed: "无法加载会话",
		title: "会话",
		author: "发起人",
		status: "状态",
		activity: "最近活动",
		/** 会话多于接口一次给的个数（`truncated`）时，列表上面的一句提示。 */
		truncated: (limit: number) => `只显示了最近活动的 ${limit} 个会话`,
		/** 排队中的会话（和停止途中说了话、排在这一轮后面的在做的会话）在状态后面写排第几。 */
		queuePosition: (position: number) => `排在第 ${position} 位`,
		/**
		 * 上一轮的结局不是「完成」时，在状态下面标出来（`last_turn_outcome`）：「上一轮被打断」。完成的不标；还没有结束过一轮的没有。
		 * 在做的会话也标：它标的是在这一轮之前的那一轮。
		 */
		lastTurn: (outcome: string) => `上一轮${outcome}`,
		outcome: {
			stopped: "已停止",
			limit: "到了上限",
			model_unavailable: "模型不可用",
			interrupted: "被打断",
			failed: "出错",
		},
	},
	status: {
		idle: "空闲",
		running: "在做",
		queued: "排队中",
		ended: "已结束",
	},
	/** 新建会话失败。 */
	createFailed: "无法开始会话",
	/** 会话页。 */
	page: {
		loadFailed: "无法加载这个会话",
		timeline: "会话的时间线",
		/** 时间线的滚动区域（键盘可以聚焦、用方向键滚）。 */
		scrollRegion: "会话的内容",
		loadOlder: "加载更早的",
		loadingOlder: "正在加载…",
		loadOlderFailed: "无法加载更早的内容",
		stop: "停止",
		stopTitle: "停止这一轮",
		/** 排队中点「停止」是移出队列。 */
		stopQueuedTitle: "移出队列：这句话不会交给助手",
		stopping: "正在停止…",
		/** 有话排在这一轮后面（停止途中说的）时，停止按钮的字：这时它做的是撤掉那句话。只由时间线的状态定。 */
		cancelBehind: "撤掉排着的话",
		cancelBehindTitle: "撤掉排在这一轮后面的话，不开始新的一轮",
		stopFailed: "无法停止这一轮",
		/** 撤掉排着的话没有成功（这一轮其实还在停止）。 */
		cancelFailed: "没能撤掉排着的话",
		thinking: "思考中",
		/** 等模型回复：没有听到「思考」（它只发一次、不存，刷新之后补不回来），也没有别的进行中的提示。后面接已等了多久。 */
		waiting: "等模型回复",
		/** 往上翻看之后有了新内容：不自己跳走，给一个回到底部的入口。 */
		newContent: "有新内容",
		newContentTitle: "回到最新的内容",
		sendLabel: "接着说",
		sendPlaceholder: "接着说",
		send: "发送",
		sending: "正在发送…",
		/** 在做时输入框发出去的是插话。 */
		steerLabel: "插话",
		steerPlaceholder: "插话：助手在当前这一步做完后会看到",
		sendSteer: "发送插话",
		steerHint: "插话在当前这一步做完后送到；要马上停下用停止",
		/** 输入框不可用时，原因也写在输入框里（不可用的输入框看起来和可用的差不多）。 */
		queuedPlaceholder: "排队中，轮到它之后才能说话",
		behindPlaceholder: "这一轮正在停止，暂时不能说话",
		endingPlaceholder: "正在结束…",
		/** 排队中：排在第几位、在等谁（会话的标题和发起人是别人写的文字）。 */
		queuedBefore: (position: number) => `排在第 ${position} 位：`,
		/** 「（<发起人>）正在做」：发起人是别人写的文字，夹在两段控制台的文案中间，只有它自己进隔离。 */
		queuedWaitingFor: { prefix: "（", suffix: "）正在做" },
		queuedNobody: "等助手空出来",
		queuedOpen: "打开它",
		/** 停止途中说了话：这句话排在这一轮后面。 */
		behind: (position: number | null) =>
			position === null
				? "这一轮正在停止，有话排在它后面；不想让它开始，点「撤掉排着的话」"
				: `这一轮正在停止，有话排在它后面（第 ${position} 位）；不想让它开始，点「撤掉排着的话」`,
		sendFailed: "无法发送",
		turnRunning: "助手正在做这一轮；要改方向先停止",
		sessionQueued: "这个会话在排队，等它开始之后再说，或者先停止",
		sessionEnded: "这个会话已经结束或者正在结束，不能再说话",
		ended: "这个会话已经结束，不能再说话",
		/** 会话被结束时输入框里还有没发出去的话：留在页面上，只读，可以复制。 */
		endedDraft: "没有发出去的话还在这里，可以复制：",
		draftLabel: "没有发出去的话",
		/** 说话的请求没有得到回应（503、断网），可是这句话已经记在时间线上：指向那一条，输入框清空，免得再点一次成了第二句。 */
		recorded: "这句话已经记在时间线上，没有确认送到：看时间线上那一条",
		/** 读屏的播报（页面里的 `output aria-live` 区）：状态变了、屏幕上别处看得到、听不到的几件事。一轮结束读结局那一句（`turnEnd`）。 */
		announce: {
			started: "轮到这个会话了，助手开始做",
			steerDropped: "有一句插话没有送到，看时间线",
			ended: (by: string) => `这个会话已经结束（${by}）`,
		},
		/** 结束请求在路上：输入框下的说明。 */
		endingNote: "正在结束这个会话…",
		/** 会话被删了（新建会话等第一轮结局期间点了停止，没有被碰过的会话会被删掉）：回到列表。 */
		gone: "这个会话已经没有了",
		end: "结束会话",
		endTitle: "结束这个会话：之后不能再说话",
		endDialogTitle: "结束这个会话？",
		endDialogLead: "结束会话之后：",
		/** 结束会话的三件后果，一件一行。 */
		endDialogEffects: ["在做的一轮会停下", "排着的话会撤掉", "结束之后不能再说话"] as const,
		endDialogKept: "工作区、提交、场景版本和运行都留着，不删除任何东西。",
		endCancel: "取消",
		endConfirm: "结束会话",
		/** 结束请求在路上：「结束会话」按钮（顶栏的和确认框里的）的字。 */
		endingButton: "正在结束…",
		endFailed: "无法结束会话",
	},
	/** 时间线上的话的标记。 */
	message: {
		steer: "插话",
		behind: "排在这一轮后面",
		cancelled: "已撤掉",
		waiting: "等待送达",
		delivered: "已送到",
		dropped: "没有送到",
	},
	/** 平台记录（控制面收到并执行了的请求、平台自己做的提交）的标签：和助手说的话分开。 */
	platformRecord: "平台记录",
	platformRecordTitle: "这是平台自己记下的，不是助手说的",
	/** 会话已结束的一行：「会话已结束（<谁>）」，谁是别人写的昵称，夹在两段文案中间。 */
	sessionEnded: { prefix: "会话已结束（", suffix: "）" },
	tool: {
		read: "读",
		write: "写",
		edit: "改",
		command: "$",
		unknown: "工具",
		running: "在做",
		/** 一轮已经有了结局、这个调用却一直没有结果（被停止、到了上限、中断）。 */
		abandoned: "已中止",
		failed: "出错",
		/** 命令越权、请求存成了待批准的操作（退出码 7，后面有新建的那条平台记录，#1084）：没有失败，在等人批准。 */
		toOperation: "转成待批准的操作",
		exitCode: (code: number) => `退出码 ${code}`,
		duration: (text: string) => `用时 ${text}`,
		/** 两种截断都说得通：事件里的文字超过上限只留头尾；pi 自己截断时只留了末尾（命令的输出）或一部分（读文件）。 */
		truncated: "输出太长，只显示了一部分",
		noOutput: "（没有输出）",
		/** 同时有别的调用在做（模型一次发出了好几个）。 */
		parallel: "并行",
		parallelTitle: "和别的调用同时在做：结果先后到，不一定按开始的先后",
		/** 只有结果、没有对上的调用（调用在更早的一页里）：写明是哪一次调用的结果。 */
		earlier: {
			command: "命令",
			edit: "编辑",
			other: "工具调用",
			note: "更早的调用，加载更早的内容后显示",
			/** 已经没有更早的内容了，调用还是没有：它没有记在时间线上。 */
			missing: "这次调用没有记下",
		},
		/** 展开后的小标题。 */
		outputLive: "输出（实时）",
		outputWaiting: "还没有输出",
		diffHeading: "改动",
		/** 命令还在跑时展开，输出只留最后一段；人往上翻之后不再自动滚到底，这里给一个回到底部的入口。 */
		outputTail: "只显示最后一段输出",
		followOutput: "回到最新输出",
		expand: "展开",
		collapse: "收起",
	},
	/**
	 * 平台在一轮结束时提交工作区的记录（#546）：一行摘要，展开是文件列表和差异。样式和平台记录的其他两类一起在 #550 统一。
	 * 加号和减号：新增、删除的行数；二进制文件没有行数。
	 */
	commit: {
		summary: (files: number, additions: number, deletions: number) =>
			`这一轮改了 ${files} 个文件 +${additions} −${deletions}`,
		/** 上一轮（被打断的）留下的改动，在这一轮开始前补提交的。 */
		leftover: (turn: number, files: number, additions: number, deletions: number) =>
			`第 ${turn} 轮被打断时留下的改动：${files} 个文件 +${additions} −${deletions}`,
		/** 会话开始之前工作区里就有的改动，在第 1 轮开始前补提交的。 */
		beforeSession: (files: number, additions: number, deletions: number) =>
			`会话开始之前工作区里留下的改动：${files} 个文件 +${additions} −${deletions}`,
		/** 提交号（短写）旁边的读屏名称。 */
		hash: "提交号",
		binary: "二进制文件",
		additions: (n: number) => `+${n}`,
		deletions: (n: number) => `−${n}`,
		files: "改动的文件",
		truncated: "差异太长，只显示了开头",
	},
	/**
	 * 「经 会话「<标题>」」：运行的触发人、场景版本的作者后面，操作是哪个会话的令牌做的（ADR 0029「经 …」，#547）。标题是别人写的文字
	 * （会话的第一句话），夹在两段控制台的文案中间，只有它自己进隔离。
	 */
	via: { prefix: "经 会话「", suffix: "」", open: "打开这个会话" },
	/**
	 * 场景页的「谁正在改这个场景」（场景视图的 `editing_sessions`，#495）：没结束、能写这个场景的会话（场景是它建的或在它的勾选里），
	 * 控制面从库里算。「会话「A」、「B」可以改这个场景」，标题链到会话页。
	 */
	editing: {
		prefix: "会话",
		separator: "、",
		suffix: "可以改这个场景，它保存的新版本会出现在版本历史里",
	},
	/**
	 * 时间线上平台留下的记录（`platform` 的 `run`、`scenario_version`，#547）：助手用会话令牌触发了运行、保存了场景的版本。
	 * 只有控制面写，助手在对话里说的不进来。统一的样式在 #550。
	 */
	record: {
		run: "触发了运行",
		/** 「场景「<名称>」」：名称是登录的人写的，不是不可信文字，但夹在文案中间，和 `via` 一样拆开写。 */
		scenario: { prefix: "场景「", suffix: "」" },
		version: { prefix: "保存了场景「", suffix: "」的" },
		versionLabel: (number: number) => `版本 ${number}`,
		turn: (turn: number) => `第 ${turn} 轮`,
		openRun: "打开运行监控",
		openVersion: "打开版本历史",
	},
	/**
	 * 会话页右侧的「成果」（#547、#551）：这个会话留下了什么，三块（场景、运行、工作区的提交），全部来自这个会话的 `platform` 事件，
	 * 没有内容的块不显示；运行的卡片和时间线上内嵌的是同一个组件，状态和运行监控里的一致。
	 */
	results: {
		title: "成果",
		scenarios: "场景",
		runs: "运行",
		commits: "工作区的提交",
		/** 整栏没有任何成果时的一句话。 */
		empty: "助手对平台做的事会出现在这里",
		/** 事件只读到了最近一页：更早的成果在「加载更早的」之后才会列出来。 */
		partial: "更早的成果在加载更早的内容后列出",
		/** 场景那一项：这个会话保存过的版本，几个时再给一个对比的入口。 */
		versions: "保存的版本",
		compareVersions: (a: number, b: number) => `对比 v${a} 和 v${b}`,
		openScenario: "打开场景",
		openVersion: (version: number) => `在版本历史里打开 v${version}`,
		commitTurn: (turn: number) => `第 ${turn} 轮`,
		commitStat: (files: number, additions: number, deletions: number) =>
			`${files} 个文件 +${additions} −${deletions}`,
		showDiff: "展开看差异",
		hideDiff: "收起差异",
		noDiff: "（没有差异）",
	},
	/**
	 * 会话页的待批准的操作（#496，GLOSSARY「待批准的操作」）：会话令牌越权、可以批准的写请求存成的操作。右栏最上面一块卡片（种类、原请求、
	 * 越权的原因、谁发起、什么时候、「批准」「拒绝」、处理过的结果），时间线上每次状态变化一行平台记录。种类的说法取 `APPROVABLE_KIND_LABELS`。
	 */
	operations: {
		title: "待批准的操作",
		/** 标题旁的数：还在等人处理的有几条（读屏名称）。 */
		pendingCount: (n: number) => `${n} 条待批准`,
		/** 全部处理过时右栏收成的一行（#1084）：「3 条已处理」，点开看卡片。 */
		doneCount: (n: number) => `${n} 条已处理`,
		/** 读不到项目里待批准的操作时（#1085）：侧边栏「助手」写「?」，读屏和悬停读这一句；不当成没有。 */
		pendingUnknown: "读不到待批准的操作，不知道有没有要你处理的",
		/** 助手页读不到时列表上面写这一句，后面接原因。 */
		pendingListFailed: "读不到待批准的操作，下面的列表没有标出哪个会话有操作在等人批准：",
		status: {
			pending: "待批准",
			executing: "已批准，正在执行",
			succeeded: "已批准，执行成功",
			failed: "已批准，执行失败",
			rejected: "已拒绝",
			expired: "已失效",
			void: "已作废",
		},
		/** 原请求的读屏名称（方法和路径；查询参数只写名字）。 */
		request: "原请求",
		/** 原请求下面那几行（控制面按接口算好的，改了哪些节点的哪些字段、哪个预设……，不含值）的读屏名称。 */
		summary: "这一条要做的",
		reason: "越权的原因：",
		/** 「<发起人> 发起」：名字是别人写的，拆开写。 */
		requested: " 发起",
		/** 「<处理的人> 批准」「<处理的人> 拒绝」。 */
		approvedBy: " 批准",
		rejectedBy: " 拒绝",
		/** 原请求执行的结果的状态码。 */
		resultStatus: (status: number) => `HTTP ${status}`,
		/** 失败、作废、失效的原因（控制面写的，里面可能拼着原请求的响应里的说明）。 */
		outcome: "原因：",
		openScenario: "打开场景",
		openRun: "打开运行监控",
		approve: "批准",
		reject: "拒绝",
		approving: "正在批准…",
		rejecting: "正在拒绝…",
		approveTitle: "批准：控制面以你的身份执行原请求，结果记在这条操作上",
		rejectTitle: "拒绝：不执行原请求",
		/** 当前用户没有这一种要的范围：按钮不可用，写缺什么。 */
		noScope: (labels: readonly string[]) =>
			`你没有「${labels.join("」「")}」范围，不能批准或拒绝这一条`,
		/** 不知道当前用户在会话所属项目里的范围（`ProjectScopes`）：按钮不可用，写为什么，不当作有权限。 */
		unknownScopes: {
			loading: "还不知道你在这个项目里的权限，暂时不能批准或拒绝",
			failed: "读不到你在这个项目里的权限，暂时不能批准或拒绝：刷新页面重试",
			missing: "你不在这个会话所属的项目里，不能批准或拒绝",
		},
		/** 摘要算不出来（`OperationSummary` 的 `unavailable`）：醒目写出来，按钮照常可用。 */
		summaryUnavailable: "这一条要做什么算不出来：请先看原请求和越权的原因，拿不准就拒绝或问发起人",
		approveFailed: "没有批准成：",
		rejectFailed: "没有拒绝成：",
		loadFailed: "读不到待批准的操作：",
		retry: "重试",
		/** 时间线上新建的那一行的状态（时间线是经过：这条操作之后可能已经处理过了）。 */
		recordPending: "等人批准",
		/** 新建的那一行在这条操作处理过之后（时间线上后面有它处理的结果，#1084）：不再写「等人批准」。 */
		recordSubmitted: "已提交",
		/** 时间线上的一行：「待批准的操作：改动勾选范围以外的场景」，后面是状态。 */
		record: (label: string) => `待批准的操作：${label}`,
	},
	/**
	 * 运行卡片（时间线上平台记录下面内嵌的和成果栏里的是同一个组件，#551）：场景名、运行 ID 前几位、状态（实时）、用时，失败时第一个失败的
	 * 节点和原因一行；点开进运行监控。
	 */
	runCard: {
		/** 运行的状态读不到（运行已经被清理、没有权限）。 */
		unknown: "状态未知",
		/** 失败时的一行：「<节点>：<原因>」；原因是节点（别人写的代码）报的，整句经不可信文字组件。 */
		failed: (node: string, reason: string) => (reason === "" ? node : `${node}：${reason}`),
		/** 用时的读屏名称。 */
		elapsed: "用时",
	},
	turnEnd: {
		completed: "这一轮完成",
		steps: (n: number) => `${n} 步`,
		duration: (text: string) => `用时 ${text}`,
		stopped: "已停止",
		limit: (what: string) => `到了上限：${what}`,
		modelCalls: (n: number | undefined) => (n === undefined ? "模型调用次数" : `${n} 次模型调用`),
		limitDuration: (text: string) => `用时 ${text}`,
		interrupted: (reason: string) => `中断：${reason}`,
		/**
		 * 模型不可用（#548）：原因（助手服务写的类别和状态码，如「额度不足（402）」）、这一轮做了几步、做的东西还在、怎么接着做。
		 * 一步也没做时不说「都在上面」「已经提交」（没有东西可看、没有改动）。
		 */
		modelUnavailable: (reason: string, steps: number | undefined) =>
			`模型不可用：${reason}。${
				steps === undefined
					? "稍后说一句话可以接着做。"
					: steps === 0
						? "这一轮没有做任何一步。稍后说一句话可以再试。"
						: `这一轮做了 ${steps} 步，都在上面；工作区的改动已经提交，已触发的运行不受影响。稍后说一句话可以接着做。`
			}`,
		/** 上下文超出了模型的上限（`error_class` 为 `context_overflow`，压缩之后仍然放不下才会到这一步）。 */
		contextOverflow: "这次对话太长，模型装不下了。开一个新会话，工作区还在。",
		failed: (reason: string) => `出错：${reason}`,
		/** 出了问题的几种结局（中断、出错）在原因后面写明这一轮做过的步骤还在；模型不可用的原因句里已经有了。 */
		stepsAbove: "这一轮做过的步骤都在上面",
		/**
		 * 这一轮平台的提交没有记下改动、工作区里有嵌套的 git 仓库或子模块（#786，`turn_end.nested_repos`）：路径是模型能决定的文字，
		 * 经不可信文字的组件显示。`more` 是还有没列出的。
		 */
	},
} as const;
