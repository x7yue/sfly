//! 节点包安装（docs/ARCHITECTURE.md §4.4、ADR 0002）：从控制面下载 `.sflypkg` 归档、校验 sha256，
//! 取出其中的 wheel，用 `uv pip install` 装进共享 venv（同名的其他版本被就地替换），
//! 依赖从配置的 PyPI 镜像安装；平台自己的包（标准节点包 `sfly-std`）只从控制面的包索引取（[`index_args`]），
//! 装之前先确认控制面的包索引直接回答了 `sfly-std`（[`Installer::check_package_index`]）。
//!
//! 归档来自节点包的发布者：下载、解压、检查 wheel 读出的字节都有上限（[`Limits`]），数的是实际读出的字节，超过就停；
//! 归档边收边写进临时目录，不整个读进内存。
//!
//! 共享 venv 里其他节点包声明的依赖（Requires-Dist）会和新 wheel 一起交给 uv 解析：
//! 新包的依赖与它们冲突时 uv 解析失败、venv 保持原样，任务以 `env_error` 失败并带上完整的 uv 输出。
//! 安装与启动新任务的互斥由调用方（`Runtime`）负责。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use crate::proto::AssignTask;
use crate::secret::{Secret, mask_userinfo};
use crate::venv::SharedVenv;

mod conflict;
mod download;
mod index;
mod limits;
mod requirements;
mod test_support;
mod wheel;

use conflict::conflict_note;
use download::{SaveError, save};
use index::index_args;
pub use limits::Limits;
use limits::human_bytes;
use requirements::same_name;
use wheel::{check_wheel, extract_wheel, wheel_requires, wheel_version};

/// 安装失败；`message` 是给任务详情看的完整说明（包含 uv 输出），`output` 是 uv 输出本身。
#[derive(Debug)]
pub struct InstallError {
    pub message: String,
    pub output: String,
}

impl InstallError {
    /// 说明里的地址（索引、下载地址、reqwest 报错里括号里的地址）可以带用户名和密码，经 [`mask_userinfo`] 换成掩码（#733）：
    /// 说明会写进任务详情、项目里看得到日志的人都读得到。
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: mask_userinfo(&message.into()).into_owned(),
            output: String::new(),
        }
    }
}

pub struct Installer {
    pub venv: SharedVenv,
    /// 下载、解包用的临时目录的父目录。
    pub scratch: PathBuf,
    /// 生效的 PyPI 镜像：本地 `--index-url`，否则控制面在 Welcome 里下发的镜像（每次连上控制面时更新）。
    pub index_url: std::sync::Mutex<Option<String>>,
    /// 控制面的包索引（Welcome 的 `package_index_url`，每次连上控制面时更新）；旧版本控制面不下发，为 None。
    pub package_index: std::sync::Mutex<Option<String>>,
    pub uv: PathBuf,
    pub http: reqwest::Client,
    /// Agent 凭据：下载节点包归档时放进 `Authorization: Bearer`（控制面按它检查归档属于这台 Agent 的项目或公共项目）。
    /// 只对控制面下发的 `package_url` 带；重定向到别的主机时 reqwest 会去掉它（`tests/install.rs` 钉着）。
    pub token: Option<Secret>,
}

impl Installer {
    /// 安装任务需要的节点包版本；`others` 是共享 venv 中其他节点包的依赖（包名 → Requires-Dist）。
    /// 成功时返回 uv 输出。
    pub async fn install(
        &self,
        task: &AssignTask,
        others: &BTreeMap<String, Vec<String>>,
    ) -> Result<String, InstallError> {
        let label = format!("{}@{}", task.package, task.package_version);
        if task.package_url.is_empty() {
            return Err(InstallError::new(format!(
                "节点包 {label} 没有安装在共享 venv 中，控制面也没有提供下载地址"
            )));
        }
        let dir = self.scratch.join(format!(
            "{}-{}-{}",
            task.package,
            task.package_version,
            std::process::id()
        ));
        let result = self.install_archive(&dir, task, &label, others).await;
        let _ = tokio::fs::remove_dir_all(&dir).await;
        result
    }

    /// 把任务要的归档下载到 `dir` 里，校验 sha256；返回归档的路径。
    async fn download(
        &self,
        dir: &Path,
        task: &AssignTask,
        label: &str,
    ) -> Result<PathBuf, InstallError> {
        let fail = |e: String| InstallError::new(format!("下载节点包 {label} 失败：{e}"));
        let mut request = self.http.get(&task.package_url);
        if let Some(token) = &self.token {
            request = request.bearer_auth(token.expose());
        }
        let response = request
            .send()
            .await
            .map_err(|e| fail(format!("{} ({e})", task.package_url)))?;
        if !response.status().is_success() {
            return Err(fail(format!(
                "{} 返回 {}",
                task.package_url,
                response.status()
            )));
        }
        let path = dir.join("package.sflypkg");
        let actual = save(response, &path, Limits::STANDARD.archive_bytes)
            .await
            .map_err(|e| match e {
                SaveError::TooLarge => fail(format!(
                    "归档超过 {}",
                    human_bytes(Limits::STANDARD.archive_bytes)
                )),
                SaveError::Read(e) => fail(e),
                SaveError::Write(e) => {
                    InstallError::new(format!("写入 {} 失败：{e}", path.display()))
                }
            })?;
        if !actual.eq_ignore_ascii_case(&task.package_sha256) {
            return Err(InstallError::new(format!(
                "节点包 {label} 的 sha256 校验失败：期望 {}，实际 {actual}",
                task.package_sha256
            )));
        }
        Ok(path)
    }

    async fn install_archive(
        &self,
        dir: &Path,
        task: &AssignTask,
        label: &str,
        others: &BTreeMap<String, Vec<String>>,
    ) -> Result<String, InstallError> {
        let _ = tokio::fs::remove_dir_all(dir).await;
        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|e| InstallError::new(format!("创建目录 {} 失败：{e}", dir.display())))?;
        let archive = self.download(dir, task, label).await?;
        let unpack_dir = dir.to_path_buf();
        let wheel_path = tokio::task::spawn_blocking(move || {
            let wheel = extract_wheel(&archive, &unpack_dir, &Limits::STANDARD)?;
            let _ = std::fs::remove_file(&archive);
            check_wheel(&wheel, &Limits::STANDARD)?;
            Ok::<_, String>(wheel)
        })
        .await
        .unwrap_or_else(|e| Err(e.to_string()))
        .map_err(|e| InstallError::new(format!("节点包 {label} 的归档无效：{e}")))?;
        self.uv_install(dir, label, &task.package, &wheel_path, others, false)
            .await
    }

    /// 安装 `sfly dev` 构建的可编辑 wheel（开发版本 `包名@dev`）。即使 venv 里已经是同一个 wheel，
    /// 也强制重新安装，让重新运行 `sfly dev` 时元信息和依赖得到更新。成功时返回 uv 输出。
    pub async fn install_dev(
        &self,
        package: &str,
        wheel: &Path,
        others: &BTreeMap<String, Vec<String>>,
    ) -> Result<String, InstallError> {
        let label = format!("{package}@{}", crate::dev::DEV_VERSION);
        let dir = self
            .scratch
            .join(format!("{package}-dev-{}", std::process::id()));
        let _ = tokio::fs::remove_dir_all(&dir).await;
        let result = match tokio::fs::create_dir_all(&dir).await {
            Ok(()) => {
                self.uv_install(&dir, &label, package, wheel, others, true)
                    .await
            }
            Err(e) => Err(InstallError::new(format!(
                "创建目录 {} 失败：{e}",
                dir.display()
            ))),
        };
        let _ = tokio::fs::remove_dir_all(&dir).await;
        result
    }

    /// 用 uv 把 wheel 装进共享 venv；共享 venv 中其他节点包的依赖一起交给 uv 解析。
    async fn uv_install(
        &self,
        dir: &Path,
        label: &str,
        package: &str,
        wheel_path: &Path,
        others: &BTreeMap<String, Vec<String>>,
        reinstall: bool,
    ) -> Result<String, InstallError> {
        let mut requirements = vec![wheel_path.to_string_lossy().into_owned()];
        for (name, requires) in others {
            if !same_name(name, package) {
                requirements.extend(requires.iter().cloned());
            }
        }
        let requirements_path = dir.join("requirements.txt");
        tokio::fs::write(&requirements_path, requirements.join("\n") + "\n")
            .await
            .map_err(|e| InstallError::new(format!("写入 {} 失败：{e}", dir.display())))?;

        let pypi = self.index_url.lock().unwrap().clone();
        let package_index = self.package_index.lock().unwrap().clone();
        if let Some(index) = &package_index {
            self.check_package_index(index, label).await?;
        }
        let mut command = crate::subprocess::command(&self.uv);
        command
            .args(["pip", "install", "--no-progress", "--color", "never"])
            .arg("--python")
            .arg(self.venv.python());
        command.args(index_args(pypi.as_deref(), package_index.as_deref()));
        if reinstall {
            command
                .args(["--reinstall-package", package])
                .args(["--refresh-package", package]);
        }
        command
            .arg("-r")
            .arg(&requirements_path)
            .env_remove("VIRTUAL_ENV")
            .stdin(Stdio::null());
        let line = format!("$ {:?}", command.as_std());
        let output = command.output().await.map_err(|e| {
            InstallError::new(format!(
                "安装节点包 {label} 失败：无法运行 uv（{}）：{e}",
                self.uv.display()
            ))
        })?;
        let mut text = format!("{line}\n");
        text.push_str(&String::from_utf8_lossy(&output.stdout));
        text.push_str(&String::from_utf8_lossy(&output.stderr));
        // 命令行里有索引地址（`--default-index`、`--index`），uv 的输出也可能回显它：地址里的用户名和密码换成掩码，
        // 主机和路径留着。之后的一切（安装状态里的输出、失败原因、冲突说明）都从这份文字来（#733）。
        let text = mask_userinfo(&text).into_owned();
        if output.status.success() {
            Ok(text)
        } else {
            // uv 的报错只说「你要求 sfly-std<0.4」，不说是哪个包要求的：另外写明是哪几个包、各要什么版本（#556）。
            let note = conflict_note(
                label,
                &wheel_requires(wheel_path),
                package,
                wheel_version(wheel_path).as_deref(),
                others,
                &text,
            )
            .map(|note| format!("\n\n{note}"))
            .unwrap_or_default();
            Err(InstallError {
                message: format!(
                    "安装节点包 {label} 失败（uv {}）\n\n{}{note}",
                    output.status,
                    text.trim_end()
                ),
                output: text,
            })
        }
    }
}
