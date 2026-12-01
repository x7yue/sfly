# 发版性能报告

每个平台版本发版前跑的性能测试报告（docs/ARCHITECTURE.md §7.6），随发版 PR 提交，之后的 `pnpm perf` 拿最近一个版本的报告作为「发版基线」对比。

- `<版本>/report.json`、`<版本>/report.md`：`pnpm perf --release` 的报告；
- `<版本>/soak.json`、`<版本>/soak.md`：维护者要求跑长时负载测试时，`pnpm perf:soak --release` 的报告。

**JSON 只留最近一个版本的**（#440）：对比只读最近一个版本的 `report.json`（`apps/server/perf/baseline.ts` 的 `pickReleaseBaseline`，不往更早的版本找），更早的版本只留给人看的 `report.md`。新版本的报告提交时，把上一个版本的 `report.json` 删掉。

**没有 0.4.0**：发版 0.4.0（#387）时维护者决定这一版不跑 `pnpm perf --release`，所以没有 `0.4.0/`；那一版改到的关键路径在 #378 里做过专项测量。

这些文件只由 `--release` 写入：它只收完整运行、没有被中断、结论通过、运行时没有未提交改动的结果，不要手动修改或从别处复制进来。
发版步骤见 `docs/agents/branching-and-release.md`「发版」。平时运行的结果在本机结果目录（默认 `~/.local/share/sfly/perf/`），不放这里。
