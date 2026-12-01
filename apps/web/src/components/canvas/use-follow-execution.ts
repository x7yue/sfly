// 跟随执行：镜头框住执行中的节点（#844 从 FlowCanvas.tsx 拆出）。
	// —— 跟随执行：镜头框住执行中的节点，只动镜头 ——
	const followRef = useRef(follow);
	followRef.current = follow;
	const areaRef = useRef(area);
	areaRef.current = area;
	/** 上一次框住的执行中节点：卡片长高后看它们还在不在可见区域里。 */
	const framedRef = useRef<readonly string[] | null>(null);
	const frameRunning = useCallback(
		(duration: number, running = followRef.current?.running) => {
			if (!running) return;
			const el = wrapper.current;
			if (!el) return;
			const viewport = followViewport({
				running,
				layout: extent.current.layout,
				size: { width: el.clientWidth, height: el.clientHeight },
				area: areaRef.current,
			});
			framedRef.current = running;
			if (viewport) void flow.setViewport(viewport, { duration });
		},
		[flow],
	);
	const [announcement, setAnnouncement] = useState("");
	/** 用户自己动镜头（拖动、缩放）或键盘选到视野外的节点：关闭跟随并告诉读屏用户怎么恢复。 */
	const stopFollowing = useCallback((cause: "manual" | "keyboard") => {
		const current = followRef.current;
		if (!current?.active) return;
		current.onPause();
		const stopped = `已停止${ACTION.followExecution}，按 ${shortcutText("canvas-follow")} 恢复`;
		setAnnouncement(cause === "manual" ? stopped : `镜头已移到选中的节点，${stopped}`);
	}, []);
	// 什么时候框见 createFrameScheduler；画布卸载时取消等待中的那一次。
	const followKey = flow.viewportInitialized && follow?.active ? follow.running.join("\n") : null;
	const [frames] = useState(createFrameScheduler);
	useEffect(
		() => frames.update(followKey, () => frameRunning(viewportDuration(VIEWPORT_MS))),
		[frames, followKey, frameRunning],
	);
	useEffect(() => frames.cancel, [frames]);
	const following = follow?.active ?? false;
	// 框好以后卡片才长高（多了「正在做」一行）、长出来的部分落到可见区域外时，马上重新框上一次框的那些节点；
	// 执行前沿的变化照旧等停留时间（上面的 frames）。
	useEffect(() => {
		const framed = framedRef.current;
		const el = wrapper.current;
		if (!following || !framed || !el) return;
		const frame = {
			running: framed,
			layout,
			size: { width: el.clientWidth, height: el.clientHeight },
			area: areaRef.current,
		};
		if (!framedInView({ ...frame, viewport: flow.getViewport() })) {
			frameRunning(viewportDuration(VIEWPORT_MS), framed);
		}
	}, [following, layout, flow, frameRunning]);
	useEffect(() => {
		if (following) setAnnouncement("");
	}, [following]);
	useEffect(() => {
		const onResize = () => (followRef.current?.active ? frameRunning(0) : fitToRef.current(0));
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, [frameRunning]);
