---
name: sfly
description: 内网测试编排平台的深色桌面工具界面：炭灰分层、状态语法严格、青色只给「执行中」。
colors:
  sunk: "#161616"
  bg: "#1a1a1a"
  surface: "#1f1f1f"
  raised: "#262626"
  raised-2: "#2e2e2e"
  track: "#3a3a3a"
  border: "#333333"
  border-soft: "#2b2b2b"
  border-strong: "#444444"
  border-control: "#707070"
  fg-1: "#ececec"
  fg-2: "#a8a8a8"
  fg-3: "#969696"
  primary: "#f2f2f2"
  primary-foreground: "#141414"
  signal: "#2cc4f0"
  signal-fg: "#7fdcf7"
  selected: "#d4d4d4"
  ok: "#5bd69a"
  warn: "#f0a83a"
  warn-fg: "#f3c27a"
  danger: "#ef5350"
  danger-fg: "#ff8f8c"
  pending: "#8e8e8e"
  cancelled: "#9a9a9a"
  stopped: "#a8a8a8"
  skipped: "#7a7a7a"
  subflow: "#b4a3f8"
  subflow-fg: "#dcd3fd"
  chart-1: "#d4d4d4"
  chart-2: "#8aa4c0"
  chart-3: "#7a7a7a"
  chart-4: "#456e97"
typography:
  page-title:
    fontFamily: "IBM Plex Sans, PingFang SC, Noto Sans CJK SC, Microsoft YaHei UI, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: "24px"
  section-title:
    fontFamily: "IBM Plex Sans, PingFang SC, Noto Sans CJK SC, Microsoft YaHei UI, sans-serif"
    fontSize: "14px"
    fontWeight: 600
    lineHeight: "20px"
  body:
    fontFamily: "IBM Plex Sans, PingFang SC, Noto Sans CJK SC, Microsoft YaHei UI, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: "20px"
  caption:
    fontFamily: "IBM Plex Sans, PingFang SC, Noto Sans CJK SC, Microsoft YaHei UI, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: "18px"
  label:
    fontFamily: "IBM Plex Sans, PingFang SC, Noto Sans CJK SC, Microsoft YaHei UI, sans-serif"
    fontSize: "11px"
    fontWeight: 500
    lineHeight: "16px"
  stat:
    fontFamily: "JetBrains Mono, SFMono-Regular, Consolas, PingFang SC, Noto Sans CJK SC, Microsoft YaHei UI, monospace"
    fontSize: "22px"
    fontWeight: 600
    lineHeight: "28px"
  mono:
    fontFamily: "JetBrains Mono, SFMono-Regular, Consolas, PingFang SC, Noto Sans CJK SC, Microsoft YaHei UI, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: "18px"
rounded:
  indicator: "2px"
  sm: "4px"
  md: "6px"
  lg: "8px"
  xl: "12px"
  2xl: "20px"
spacing:
  control: "30px"
  control-sm: "26px"
  topbar: "48px"
  sidebar: "208px"
  sidebar-collapsed: "56px"
components:
  button-default:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.fg-1}"
    rounded: "{rounded.md}"
    height: "30px"
    padding: "0 12px"
  button-default-hover:
    backgroundColor: "{colors.raised-2}"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.md}"
    height: "30px"
    padding: "0 12px"
  button-ghost:
    textColor: "{colors.fg-2}"
    rounded: "{rounded.md}"
    height: "30px"
  button-ghost-hover:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.fg-1}"
  button-danger-solid:
    backgroundColor: "{colors.danger}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.md}"
    height: "30px"
  button-danger-solid-hover:
    backgroundColor: "{colors.danger-fg}"
  input:
    backgroundColor: "{colors.sunk}"
    textColor: "{colors.fg-1}"
    borderColor: "{colors.border-control}"
    rounded: "{rounded.md}"
    height: "30px"
    padding: "0 9px"
  switch-on:
    backgroundColor: "{colors.selected}"
    thumbColor: "{colors.primary-foreground}"
  panel:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.lg}"
  node-card:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.fg-1}"
    rounded: "{rounded.2xl}"
    width: "256px"
    height: "60px"
  badge:
    backgroundColor: "{colors.raised-2}"
    textColor: "{colors.fg-2}"
    typography: "{typography.caption}"
    rounded: "{rounded.md}"
    height: "20px"
---

# Design System: sfly

> 设计规范本体只写在 [`docs/DESIGN-SYSTEM.md`](docs/DESIGN-SYSTEM.md)：规则与理由、三层 token、CSS layer、组件 API、快捷键、HTTP 契约。本文件不重述规则；冲突时以它和 `apps/web/src/styles/tokens.css` 为准。

上面的 front matter 是 Impeccable 设计插件读的 token：颜色、字体、圆角、间距、组件片段。改 token 的顺序是先改 `apps/web/src/styles/tokens.css`，再同步这里的 front matter（颜色一一对应）。

插件要的补全数据（色阶、阴影、动效、组件片段，给它的设计面板渲染）由 `impeccable document` 在本机生成到 `.impeccable/design.json`；那是生成物，不提交。
