/** pi 的会话目录：有没有会话文件、恢复不了时挪开（会话管理 sessions.ts 用）。 */

	/** `pi-session/` 里有没有东西（这个会话以前存过会话文件）。目录不存在是没有；读不了、不是目录都算有。 */
	#hasPiSessionFiles(session: Session): boolean {
		try {
			return readdirSync(join(session.dir, "pi-session")).length > 0;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code !== "ENOENT";
		}
	}

	/**
	 * 把 pi 的会话目录挪到 `pi-session.broken/`（排查用，只留最近一份，挪的时候上一份删掉）：pi 起来时在里面找不到这个会话
	 * （读不了、坏了、工作目录对不上），之后它再起也是新的；挪开之后新的会话文件在干净的目录里。目录本来就不在：什么也不做。
	 */
	#quarantine(session: Session): void {
		const dir = join(session.dir, "pi-session");
		const aside = join(session.dir, "pi-session.broken");
		// 没有东西可挪（目录不在）时不动上一份：上一份是排查用的，不能被一次什么也没挪的「换会话」删掉。
		try {
			lstatSync(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		rmSync(aside, { recursive: true, force: true });
		renameSync(dir, aside);
	}
