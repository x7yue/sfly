//! 测试进程共享的 venv（装好 SDK 运行时和桩节点包）、仓库根目录与约定版本的 Python。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// 仓库根目录。
pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

/// 装好 SDK 运行时和桩节点包（testdata/stub-package，sfly-stub@0.1.0）的共享 venv；
/// 每个测试进程准备一次（scripts/stub-venv.sh）。
pub fn stub_venv() -> &'static Path {
    static VENV: OnceLock<PathBuf> = OnceLock::new();
    VENV.get_or_init(|| {
        let base = Path::new(env!("CARGO_TARGET_TMPDIR"));
        remove_stale_venvs(base);
        let venv = base.join(format!("stub-venv-{}", std::process::id()));
        let status = std::process::Command::new(repo_root().join("scripts/stub-venv.sh"))
            .arg(&venv)
            .status()
            .expect("run scripts/stub-venv.sh");
        assert!(status.success(), "scripts/stub-venv.sh failed");
        venv
    })
}

/// 删除早先测试进程留下的 venv（进程已不存在）。
fn remove_stale_venvs(base: &Path) {
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(pid) = name.strip_prefix("stub-venv-") else {
            continue;
        };
        if !Path::new("/proc").join(pid).exists() {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// 仓库约定的 Python 版本（`.python-version`）。
pub fn python_version() -> String {
    std::fs::read_to_string(repo_root().join(".python-version"))
        .unwrap()
        .trim()
        .to_string()
}

/// 仓库约定版本的 Python 解释器的绝对路径（`uv python find`）：改了 HOME 的测试里 uv 找不到自己管理的 Python。
pub fn python_interpreter() -> String {
    let output = std::process::Command::new("uv")
        .args(["python", "find", "--no-project"])
        .arg(python_version())
        .output()
        .expect("run uv python find");
    assert!(output.status.success(), "uv python find failed");
    String::from_utf8(output.stdout).unwrap().trim().to_string()
}

/// 记录环境里 `SFLY_TOKEN` 的 uv：每次调用把「`SFLY_TOKEN` 的值（没有时写 unset） 参数」写进 `log` 一行，然后转给
/// 测试机的 uv。
pub fn credential_logging_uv(dir: &Path, log: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt as _;
    let host = std::process::Command::new("sh")
        .args(["-c", "command -v uv"])
        .output()
        .unwrap();
    let host = String::from_utf8(host.stdout).unwrap();
    let path = dir.join("credential-logging-uv");
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\necho \"${{SFLY_TOKEN-unset}} $*\" >> '{}'\nexec '{}' \"$@\"\n",
            log.display(),
            host.trim()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}
