import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { LucideProvider } from "lucide-react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { alignPulses } from "#/components/status";
import { getIdentity, refreshIdentity, setSessionExpiredHandler } from "#/lib/identity";
import { initMotionPause } from "#/lib/motion-pause";
import { initTheme, initThemeSync } from "#/lib/theme";
import { initThemeAccountSync } from "#/lib/theme-account";
import { createRouter } from "./router";
import "./styles/app.css";

// 纯 SPA（ADR 0006）：构建产物由控制面托管，API 与 SSE 走同源的 /api。
const router = createRouter();
const root = document.getElementById("app");
if (!root) throw new Error("missing #app");
alignPulses(document);
initMotionPause();
initTheme();
initThemeSync();
// 登录用户的主题偏好存在账号上（#1424，D-02）：挂上后再问身份，首次 refreshIdentity() 变成 user 时就会拉一次账号偏好，
// 并接管之后 setTheme 的写回；未登录只走 localStorage。
initThemeAccountSync();
// #494 删掉了浏览器昵称：以前存的 `sfly.nickname` 没有人再读，顺手清掉，不迁移（写操作的身份是登录的用户）。
// 留着也无害；这一行可以在大家都打开过新版控制台之后删掉。
try {
	window.localStorage.removeItem("sfly.nickname");
} catch {
	// localStorage 被禁用时忽略：旧键清不掉不影响启动。
}
// 登录失效（空闲期限到了、被注销、被停用）：请求或事件流重连拿到 401 时，本来登录着的人回到登录页，
// 登录之后再回到现在这个页面；缓存里是登录期间的数据，一起清掉。
setSessionExpiredHandler(() => {
	const here = `${window.location.pathname}${window.location.search}${window.location.hash}`;
	router.options.context.queryClient.clear();
	void router.navigate({ to: "/login", search: { redirect: here, expired: true }, replace: true });
});
// 问控制面现在是不是登录着（登录 Cookie 页面脚本读不到）：顶栏的账号菜单要用。没有登录就去登录页（#494 起不带凭据的请求一律 401），
// 登录之后回到现在这个页面；登录页、初始化页本身不跳。
void refreshIdentity().then(() => {
	if (getIdentity().status !== "anonymous") return;
	const { pathname } = window.location;
	if (pathname === "/login" || pathname === "/setup") return;
	const here = `${pathname}${window.location.search}${window.location.hash}`;
	void router.navigate({ to: "/login", search: { redirect: here }, replace: true });
});

createRoot(root).render(
	<StrictMode>
		<LucideProvider strokeWidth={1.5} nonScalingStroke>
			<QueryClientProvider client={router.options.context.queryClient}>
				<RouterProvider router={router} />
			</QueryClientProvider>
		</LucideProvider>
	</StrictMode>,
);
