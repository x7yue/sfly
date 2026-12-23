---
name: sfly
description: 内网测试编排平台的桌面工具界面：五套 Iris 主题（默认极简白 zinc）、状态语法严格、执行中只用 running 色。
colors:
  bg: "#09090B"
  surface: "#111113"
  raised: "#18181B"
  raised-2: "#1E1E22"
  sunk: "#050506"
  border: "#27272A"
  border-strong: "#3F3F46"
  border-field: "#71717A"
  fg-1: "#FAFAFA"
  fg-2: "#D4D4D8"
  fg-3: "#A1A1AA"
  accent: "#FAFAFA"
  accent-hover: "#E4E4E7"
  accent-fg: "#09090B"
  selection: "#27272A"
  focus: "#FAFAFA"
  ok: "#3ED68A"
  ok-bg: "#0E2619"
  warn: "#FFDF3A"
  warn-bg: "#2B2410"
  danger: "#FF453A"
  danger-bg: "#2E1211"
  running: "#0A84FF"
  running-bg: "#0B1D33"
  queued: "#A1A1AA"
  queued-bg: "#1C1C1F"
  skipped: "#8B8B94"
  skipped-bg: "#151517"
  wire: "#71717A"
  glass-72: "#18181B"
  glass-60: "#18181B"
  glass-border: "#FFFFFF"
  hairline: "#FFFFFF"
  glow: "#FAFAFA"
  scrim: "#050506"
  focus-halo: "#FAFAFA"
  disabled-bg: "#1C1C1F"
  disabled-fg: "#8B8B94"
  disabled-border: "#2E2E33"
typography:
  hero:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "28px"
    fontWeight: 600
    lineHeight: "34px"
  title:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "24px"
    fontWeight: 600
    lineHeight: "32px"
  section:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "20px"
    fontWeight: 600
    lineHeight: "28px"
  lead:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "16px"
    fontWeight: 500
    lineHeight: "24px"
  body:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: "22px"
  body-strong:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "14px"
    fontWeight: 500
    lineHeight: "22px"
  meta:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: "18px"
  caption:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: "16px"
  mono:
    fontFamily: "Geist Mono, Noto Sans SC, monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: "21px"
  mono-sm:
    fontFamily: "Geist Mono, Noto Sans SC, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: "16px"
rounded:
  xs: "6px"
  sm: "8px"
  md: "10px"
  lg: "12px"
  xl: "14px"
  2xl: "16px"
  3xl: "18px"
  pill: "999px"
spacing:
  control-sm: "30px"
  control-md: "36px"
  control-lg: "40px"
  topbar: "60px"
  sidebar: "248px"
  sidebar-rail: "68px"
components:
  button-default:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.fg-1}"
    rounded: "{rounded.md}"
    height: "36px"
  button-default-hover:
    backgroundColor: "{colors.raised-2}"
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.accent-fg}"
    rounded: "{rounded.md}"
    height: "36px"
  button-ghost:
    textColor: "{colors.fg-2}"
    rounded: "{rounded.md}"
    height: "36px"
  button-danger-solid:
    backgroundColor: "{colors.danger}"
    textColor: "{colors.accent-fg}"
    rounded: "{rounded.md}"
    height: "36px"
  input:
    backgroundColor: "{colors.sunk}"
    textColor: "{colors.fg-1}"
    borderColor: "{colors.border-field}"
    rounded: "{rounded.md}"
    height: "36px"
  panel:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.xl}"
  node-card:
    backgroundColor: "{colors.raised-2}"
    textColor: "{colors.fg-1}"
    rounded: "{rounded.lg}"
  badge:
    backgroundColor: "{colors.raised-2}"
    textColor: "{colors.fg-2}"
    typography: "{typography.caption}"
    rounded: "{rounded.pill}"
---

# Design System: sfly

> 设计规范本体只写在 [`docs/DESIGN-SYSTEM.md`](docs/DESIGN-SYSTEM.md)：规则与理由、Iris 主题与 token、CSS layer、组件 API、快捷键、HTTP 契约。本文件不重述规则；冲突时以 [`docs/design/iris/M4-spec/SPEC.md`](docs/design/iris/M4-spec/SPEC.md)（冻结规格）和冻结主题包 [`docs/design/iris/M3-palettes/themes/iris-themes.json`](docs/design/iris/M3-palettes/themes/iris-themes.json) 为准。

上面的 front matter 是 Impeccable 设计插件读的 token：颜色、字体、圆角、间距、组件片段，取默认主题极简白（zinc）。改主题色的顺序是先改冻结主题包（经评审解冻），再同步 `apps/web/src/styles/iris-themes.css` 和这里的 front matter；旧三层 token 与旧字体（IBM Plex Sans、JetBrains Mono）已在 #1415 退役。

插件要的补全数据（色阶、阴影、动效、组件片段，给它的设计面板渲染）由 `impeccable document` 在本机生成到 `.impeccable/design.json`；那是生成物，不提交。
