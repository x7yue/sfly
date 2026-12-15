# 发布

发布把节点包上传到控制面，所有 sfly Agent 都能从控制面安装它。场景锁定节点包的版本：发布新版本不会改变已有的场景，要在场景里手动升级。

## 构建与发布

在节点包目录里运行：

```sh
uv run sfly build
uv run sfly publish
```

- `sfly build` 导入节点包目录里的模块，收集 `@node`，生成 `dist/<包名>-<版本>.sflypkg`。节点声明有问题（不支持的类型注解、未声明的主指标、依赖里有 `sfly`……）时在这里报错。
- `sfly publish` 先构建再上传，成功时打印 `已发布 <包名>@<版本>`。控制面地址取自 `~/.sfly/agent.env`，`install.sh --dev` 安装的开发机不用传 `--server`。
- 发布后节点包出现在 [节点包管理](/packages) 页面，可以放进场景。Agent 第一次执行它的节点时从控制面安装，依赖从 PyPI 镜像安装。
- 两个命令都认 `--json`：标准输出只有一行 JSON，提示和进度仍写到标准错误。`build` 给生成的归档 `{"archive": …}`；`publish` 给发布到哪个项目、控制面记下的包名、版本、`sha256`、大小和发布时间（节点元信息不内联，要看用 `sfly package show`）。出错时标准输出是错误文档 `{"error": {"code": …, "message": …, "next": …}}`，`code` 是 `build_failed` 或 `publish_failed`，退出码不变。

## 版本号

版本号取 `pyproject.toml` 的 `[project].version`。已发布的 `包名@版本` 不能覆盖，控制面会拒绝；每次发布前递增版本号：

```sh
uv version --bump patch
uv run sfly publish
```

依赖写在 `[project].dependencies` 里，只写宽松的下限（例如 `requests>=2.28`）：Agent 上所有节点包共用一个 venv，钉死版本容易和别的节点包冲突。

## 需要的 SDK 版本

节点在 Agent 自带的 SDK 运行时上执行，SDK 的版本就是 Agent 的版本。节点包元信息里的 `requires_sdk` 声明它需要的 SDK 版本，取自 `pyproject.toml` 的 `[tool.sfly] requires-sdk`：

```toml
[tool.sfly]
requires-sdk = ">=0.0.4"
```

没写时 `sfly build` 用构建时 SDK 的版本作为下限。`sfly init` 生成的节点包写的是当时控制面的版本 {{SFLY_VERSION}}；用到新版 SDK 才有的接口时调高它。

Agent 的版本不满足时，控制面不在 Agent 上运行这个节点：任务以 `env_error` 失败，错误信息写明需要的 SDK 版本和 Agent 的版本。Agent 跟随控制面的版本：控制面只给与自己同版本的 Agent 派任务，版本不同的 Agent 会先自更新，所以触发前检查比较的是控制面的版本，不满足时提示升级控制面（升级后 Agent 会自更新）。没有这个字段的旧节点包不检查。

节点用到 [Agent 能力](sdk-reference.md)（`ctx.agent()`）时，再声明需要的 Agent 版本 `requires-agent`（例如 `>=0.2.0`）：它同时约束节点所在的 Agent 和节点通过「Agent」类型的参数访问的 Agent，触发前不满足时预检写明是哪台 Agent、需要哪个版本。没写时不检查。

## 在场景里使用新版本

在场景的节点上把版本换成新版本（版本选择旁有「升级到 <版本>」），保存后运行。联调时用的 `dev（开发版本）` 只在本机 Agent 上有，共享的场景要用发布的版本。

## 标准节点包 sfly-std

平台维护的标准节点包 `sfly-std`（节点里可以直接调用的辅助函数，加 Shell 命令、启动和停止后台进程三个节点）也是这样发布的：它不随控制面发布，部署者从 GitHub Release 下载 `std-vX.Y.Z` 的附件，以平台管理员的身份发布到公共项目（`POST /projects/public/packages`，或 `sfly login` 之后 `sfly publish --project public`；要平台管理员本人的个人令牌，令牌从哪里来见下面的链接），场景同样锁定它的版本。下载、校验和上传的步骤见 [标准节点](standard-nodes.md#上传-sfly-std)。发布到公共项目时，和已有版本按 PEP 440 规范化之后相同的版本（已有 `0.9.0` 再发 `0.9`）会被拒绝（409，信息写明已有的是哪个），所以包索引里同一个版本不会有两个候选。
