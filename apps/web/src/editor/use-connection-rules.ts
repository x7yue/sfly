// 编排画布的连线规则（#844 从 ScenarioEditor.tsx 拆出）。
	// —— 连线：只允许单入单出，规则与控制面共用（@sfly/orchestration） ——
	const connectionProblem = useCallback((c: Connection | Edge): TextPart[] | null => {
		if ((c.sourceHandle ?? "chain") !== (c.targetHandle ?? "chain")) {
			return [fixed`链端口只能连链端口，调度端口只能连调度端口`];
		}
		const edge = { from: c.source, to: c.target, kind: edgeKindOf(c) };
		// 拒绝原因里的节点名（「显示名称（ID）」）各自是一段（#714）。
		const problem = checkConnectionParts(docRef.current, edge);
		return problem === null ? null : shownParts(problem);
	}, []);
	const isValidConnection = useCallback(
		(c: Connection | Edge) => connectionProblem(c) === null,
		[connectionProblem],
	);
	const onConnect = useCallback(
		(c: Connection) => {
			const problem = connectionProblem(c);
			if (problem) {
				notify.warning(problem);
				return;
			}
			history.checkpoint();
			setEdges((es) => [...es, toFlowEdge({ from: c.source, to: c.target, kind: edgeKindOf(c) })]);
		},
		[connectionProblem, setEdges, history.checkpoint],
	);
	/** 拖线松开在某个端口上但连线被拒绝时，提示原因；松开在空白处什么也不做（不再从这里加节点，#816）。 */
	const onConnectEnd: OnConnectEnd = useCallback(
		(_event, state) => {
			if (!state.fromNode || !state.toNode) return;
			if (state.isValid !== false) return;
			const fromSource = state.fromHandle?.type !== "target";
			const [source, target] = fromSource
				? [state.fromNode, state.toNode]
				: [state.toNode, state.fromNode];
			const [sourceHandle, targetHandle] = fromSource
				? [state.fromHandle?.id, state.toHandle?.id]
				: [state.toHandle?.id, state.fromHandle?.id];
			const problem = connectionProblem({
				source: source.id,
				target: target.id,
				sourceHandle: sourceHandle ?? null,
				targetHandle: targetHandle ?? null,
			});
			if (problem) notify.warning(problem);
		},
		[connectionProblem],
	);
