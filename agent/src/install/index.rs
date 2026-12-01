//! 控制面的包索引（#556）：装依赖之前确认它直接回答了 `sfly-std`，以及 `uv pip install` 的索引参数。

use super::{InstallError, Installer};

impl Installer {
    /// 装依赖之前确认：控制面的包索引对 `sfly-std` 的项目页**直接**回答 200（不跟随重定向）**并且带标记头**
    /// [`PACKAGE_INDEX_MARKER`]（值是控制面的版本），否则不装，任务以 `env_error` 失败（#556）。
    ///
    /// 「`sfly-std` 只会来自控制面」靠的是 uv 的 `first-index`：一个名字只看第一个有回应的索引，404 才会转去下一个
    /// 索引（PyPI 镜像）。控制面自己的代码对这个名字永远有回应（还没发布时是没有版本的 200 页面），但这个地址上
    /// 回答的不一定是控制面：对外地址（`SFLY_PUBLIC_URL`）指到了别的 HTTP 服务、反向代理漏转了 `/simple/`，
    /// 404 或重定向到别处时 uv 会悄悄装上 PyPI 镜像上的同名包，安装照样成功。节点包的归档走另一个路径，
    /// 照样下载得到，别处不会先暴露问题。所以每次装依赖都先问一次（一次小请求；依赖 `sfly-std` 多半是传递依赖，
    /// 装之前看不出来，只在要求里直接写了它时才问挡不住）。
    ///
    /// 只看状态码拦不住最要紧的那种配错：对外地址指到了一个 PyPI 风格的索引（镜像），那里**有**同名包时回 200，
    /// uv 就会装上它。所以还要求控制面的标记头：别的索引服务不会带。它防的是配错，不是有意伪造（能控制这个地址的人本来
    /// 就能直接给出假包）。控制面发 `package_index_url` 的同时一定带这个头（两者在同一个 PR 里加，索引的路由总是注册），
    /// 所以不存在「有地址、没有标记」的合法组合。
    pub(super) async fn check_package_index(
        &self,
        index: &str,
        label: &str,
    ) -> Result<(), InstallError> {
        let url = std_project_url(index);
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(INDEX_CHECK_TIMEOUT)
            .build()
            .map_err(|e| InstallError::new(format!("安装节点包 {label} 失败：{e}")))?;
        let outcome = match client.get(&url).send().await {
            Ok(response) if response.status() == reqwest::StatusCode::OK => {
                if response
                    .headers()
                    .get(PACKAGE_INDEX_MARKER)
                    .is_some_and(|value| !value.as_bytes().is_empty())
                {
                    return Ok(());
                }
                IndexAnswer::NoMarker
            }
            Ok(response) if response.status().is_redirection() => IndexAnswer::Redirect {
                status: response.status(),
                location: response
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string),
            },
            Ok(response) => IndexAnswer::Status(response.status()),
            Err(error) => IndexAnswer::Unreachable(error.to_string()),
        };
        Err(InstallError::new(index_check_failure(
            label, &url, &outcome,
        )))
    }
}

/// 控制面的包索引里 `sfly-std` 的项目页地址；`index` 是 Welcome 里的 `package_index_url`（`<对外地址>/simple/`）。
fn std_project_url(index: &str) -> String {
    format!("{}/sfly-std/", index.trim_end_matches('/'))
}

/// 控制面的包索引在每个成功的响应上带的标记头（值是控制面的版本，`apps/server/src/http/sdk-routes.ts` 的
/// `PACKAGE_INDEX_HEADER`）。
const PACKAGE_INDEX_MARKER: &str = "x-sfly-package-index";

/// 问包索引时等多久（秒）。
const INDEX_CHECK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// 控制面的包索引对 `sfly-std` 的项目页没有直接回答 200、或者回答的不是控制面。
#[derive(Debug)]
enum IndexAnswer {
    /// 回了 200，但没有控制面的标记头：这个地址上不是 sfly 控制面的包索引。
    NoMarker,
    Status(reqwest::StatusCode),
    Redirect {
        status: reqwest::StatusCode,
        location: Option<String>,
    },
    Unreachable(String),
}

/// 检查没通过时给任务详情看的说明：请求的地址、得到了什么（状态码，或重定向到了哪）、该查什么。
fn index_check_failure(label: &str, url: &str, answer: &IndexAnswer) -> String {
    let got = match answer {
        IndexAnswer::NoMarker => format!(
            "返回 200，但响应里没有 {PACKAGE_INDEX_MARKER} 头：这个地址回了 200 但不是 sfly 控制面的包索引，或者中间的反向代理去掉了这个响应头"
        ),
        IndexAnswer::Status(status) => format!("返回 {status}"),
        IndexAnswer::Redirect {
            status,
            location: Some(location),
        } => format!("返回 {status}，重定向到 {location}"),
        IndexAnswer::Redirect {
            status,
            location: None,
        } => format!("返回 {status}（重定向，没有写明去哪）"),
        IndexAnswer::Unreachable(error) => format!("请求失败：{error}"),
    };
    format!(
        "安装节点包 {label} 失败：控制面的包索引没有直接回答 sfly-std：GET {url} {got}\
         （需要直接返回 200，并带 {PACKAGE_INDEX_MARKER} 头）。\n\n\
         平台自己的包 sfly-std 只能来自控制面的包索引：这个地址回答的不是控制面时（404、重定向，或者别的索引服务回了 200），\n\
         uv 会转去 PyPI 镜像或装上别处的同名包，所以没有安装。请检查控制面的对外地址（SFLY_PUBLIC_URL）是否指向这个控制面，\n\
         反向代理有没有把 /simple/ 转发给控制面（地址、路径前缀、状态码和响应头都要对得上）。"
    )
}

/// `uv pip install` 的索引参数（#556）。节点包可以依赖平台自己的包（标准节点包 `sfly-std`，它不在 PyPI 上）：
///
/// - `--index <控制面的包索引>`：排在默认索引（PyPI 镜像）前面；
/// - `--default-index <PyPI 镜像>`：配置了镜像时用它，其余依赖（psutil 等）从这里取；
/// - `--index-strategy first-index`：同一个名字只看第一个有它的索引，所以 `sfly-std` 只来自控制面的索引，PyPI 镜像上
///   有人放了同名的更高版本也不会被装上。这是 uv 的默认策略，仍然写在命令行上：环境变量 `UV_INDEX_STRATEGY` 或
///   用户级的 uv 配置换成别的策略（例如「在所有索引里选最高版本」）时，命令行的值优先，防线不会被悄悄拆掉。
///   「有它」指索引对这个名字有回应：控制面的索引对 `sfly-std` 总有回应（还没发布时是一个没有版本的页面），不会
///   因为 404 而转去 PyPI；这个地址上回答的是不是控制面，由装之前的检查确认（[`Installer::check_package_index`]）。
///
/// 控制面没有下发包索引（旧版本控制面）时不加 `--index`：依赖只来自 PyPI 镜像，和以前一样。
pub(super) fn index_args(pypi: Option<&str>, package_index: Option<&str>) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(index) = package_index {
        args.extend(["--index".to_string(), index.to_string()]);
    }
    if let Some(mirror) = pypi {
        args.extend(["--default-index".to_string(), mirror.to_string()]);
    }
    args.extend(["--index-strategy".to_string(), "first-index".to_string()]);
    args
}

#[cfg(test)]
mod tests {
    use super::{IndexAnswer, index_args, index_check_failure, std_project_url};

    fn args(pypi: Option<&str>, package_index: Option<&str>) -> Vec<String> {
        index_args(pypi, package_index)
    }

    #[test]
    fn the_control_plane_index_comes_before_the_pypi_mirror_and_the_strategy_is_always_spelled_out()
    {
        assert_eq!(
            args(Some("https://mirror/simple"), Some("http://plane/simple/")),
            [
                "--index",
                "http://plane/simple/",
                "--default-index",
                "https://mirror/simple",
                "--index-strategy",
                "first-index",
            ]
        );
    }

    #[test]
    fn without_a_package_index_only_the_pypi_mirror_is_used() {
        assert_eq!(
            args(Some("https://mirror/simple"), None),
            [
                "--default-index",
                "https://mirror/simple",
                "--index-strategy",
                "first-index"
            ]
        );
    }

    #[test]
    fn without_a_mirror_pypi_stays_the_default_index() {
        assert_eq!(
            args(None, Some("http://plane/simple/")),
            [
                "--index",
                "http://plane/simple/",
                "--index-strategy",
                "first-index"
            ]
        );
        assert_eq!(args(None, None), ["--index-strategy", "first-index"]);
    }

    #[test]
    fn the_std_project_page_is_under_the_package_index() {
        assert_eq!(
            std_project_url("http://plane:8080/prefix/simple/"),
            "http://plane:8080/prefix/simple/sfly-std/"
        );
        // 没有末尾的 `/` 也一样。
        assert_eq!(
            std_project_url("http://plane/simple"),
            "http://plane/simple/sfly-std/"
        );
    }

    #[test]
    fn the_failure_names_the_address_what_came_back_and_what_to_check() {
        let url = "http://plane/simple/sfly-std/";
        let not_found = index_check_failure(
            "sfly-demo@1.0.0",
            url,
            &IndexAnswer::Status(reqwest::StatusCode::NOT_FOUND),
        );
        assert!(not_found.contains("sfly-demo@1.0.0"), "{not_found}");
        assert!(
            not_found.contains("GET http://plane/simple/sfly-std/ 返回 404 Not Found"),
            "{not_found}"
        );
        assert!(
            not_found.contains("SFLY_PUBLIC_URL") && not_found.contains("/simple/"),
            "{not_found}"
        );

        let moved = index_check_failure(
            "sfly-demo@1.0.0",
            url,
            &IndexAnswer::Redirect {
                status: reqwest::StatusCode::FOUND,
                location: Some("https://pypi.example/simple/sfly-std/".into()),
            },
        );
        assert!(
            moved.contains("返回 302 Found，重定向到 https://pypi.example/simple/sfly-std/"),
            "{moved}"
        );

        let imposter = index_check_failure("sfly-demo@1.0.0", url, &IndexAnswer::NoMarker);
        assert!(
            imposter.contains(
                "GET http://plane/simple/sfly-std/ 返回 200，但响应里没有 x-sfly-package-index 头"
            ),
            "{imposter}"
        );
        assert!(
            imposter.contains("这个地址回了 200 但不是 sfly 控制面的包索引"),
            "{imposter}"
        );
        // 反向代理去掉了响应头时回答的其实是控制面：第一句也要把这种可能写上。
        assert!(
            imposter.contains("或者中间的反向代理去掉了这个响应头"),
            "{imposter}"
        );
        assert!(imposter.contains("SFLY_PUBLIC_URL"), "{imposter}");

        let down = index_check_failure(
            "sfly-demo@1.0.0",
            url,
            &IndexAnswer::Unreachable("connection refused".into()),
        );
        assert!(down.contains("请求失败：connection refused"), "{down}");
    }
}
