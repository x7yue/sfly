// 新节点放在哪（#844 从 ScenarioEditor.tsx 拆出）。
		const id = uniqueNodeId(
			idStem(item),
			nodes.map((n) => n.id),
		);
		// 子流程入口只能由调度连线触发，不接在链上。
		const after = item.kind === "subflow_entry" ? undefined : request.after;
		let next: { nodes: SfNode[]; edges: SfEdge[] };
		if (after !== undefined) {
			// 接在 after 后面；它不是链尾时插在它和下一个节点之间，后面的节点让出位置。
			const fresh = newDocNode(item, id) as StoredNode;
			const edit = request.before
				? insertOnEdge(doc, { from: after, to: request.before }, fresh)
				: insertAfter(doc, after, fresh);
			if (!edit.ok) {
				notify.warning(messageParts(edit));
				return;
			}
			next = applyDocument(nodes, edges, edit.doc);
		} else {
			// 不连线：放在视口中心，压住已有节点时错开。
			const position = freeCardSpot(
				viewportCenter(),
				nodes.map((n) => n.position),
				regionBoxes,
			);
			next = { nodes: [...nodes, toFlowNode(newDocNode(item, id), position)], edges };
		}
		const position = next.nodes.find((n) => n.id === id)?.position ?? { x: 0, y: 0 };
		if (item.kind === "async" && item.subflow !== undefined) {
			// 勾选了「同时新建子流程」（#187）：子流程入口和调度连线一起加，同一步撤销。
			const others = next.nodes.filter((n) => n.id !== id);
			const subflow = companionSubflow({ id, position }, item.subflow, others);
			next = {
				nodes: [...next.nodes, subflow.node],
				edges: [...next.edges, toFlowEdge(subflow.edge)],
			};
		}
