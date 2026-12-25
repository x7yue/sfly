---
name: sfly
description: 内网测试编排平台的桌面工具界面：单一极致深色主题（shadcn/ui 原生 token）、状态语法严格（形状 + 颜色 + 中文三重编码）、4px 间距与同心圆角。
colors:
  background: "#08090B"
  foreground: "#F4F5F7"
  card: "#0E1116"
  popover: "#1A1C21"
  primary: "#7C8CFF"
  primary-foreground: "#08090B"
  secondary: "#14171D"
  muted: "#1F2126"
  muted-foreground: "#8F949E"
  accent: "#1F2126"
  accent-foreground: "#F4F5F7"
  destructive: "#FF7A78"
  destructive-foreground: "#08090B"
  border: "#26282E"
  input: "#6B6F7A"
  ring: "#9AA7FF"
  surface-inset: "#0A0C10"
  surface-raised: "#14171D"
  surface-raised-2: "#1F2126"
  selection: "#24263A"
  border-strong: "#3A3D45"
  ink-subtle: "#C2C6CE"
  disabled-bg: "#14171D"
  disabled-fg: "#8B909B"
  ok: "#4ED9A4"
  ok-bg: "#0E2620"
  warn: "#F5BC5A"
  warn-bg: "#2E2410"
  danger: "#FF7A78"
  danger-bg: "#331417"
  running: "#7FA8FF"
  running-bg: "#14213C"
  queued: "#8F949E"
  queued-bg: "#1B1D22"
  skipped: "#B4B8C0"
  skipped-bg: "#15171B"
  chart-1: "#7C8CFF"
  chart-2: "#4ED9A4"
  chart-3: "#F5BC5A"
  focus-halo: "rgb(154 167 255 / 22%)"
  scrim: "rgb(4 5 7 / 64%)"
typography:
  hero:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "32px"
    fontWeight: 600
    lineHeight: "40px"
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
    lineHeight: "20px"
  body-strong:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "14px"
    fontWeight: 500
    lineHeight: "20px"
  meta:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: "20px"
  caption:
    fontFamily: "Geist, Noto Sans SC, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: "16px"
  mono:
    fontFamily: "Geist Mono, Noto Sans SC, monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: "20px"
  mono-sm:
    fontFamily: "Geist Mono, Noto Sans SC, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: "16px"
rounded:
  sm: "4px"
  md: "8px"
  lg: "16px"
  xl: "20px"
  2xl: "24px"
  full: "9999px"
spacing:
  control-xs: "24px"
  control-sm: "32px"
  control-md: "36px"
  control-lg: "40px"
  control-xl: "48px"
  topbar: "56px"
  sidebar: "240px"
  sidebar-rail: "64px"
  shell-inset: "8px"
  inspector: "400px"
  drawer: "480px"
  detail: "520px"
  dialog: "560px"
  command: "640px"
components:
  button-default:
    backgroundColor: "{colors.secondary}"
    textColor: "{colors.foreground}"
    borderColor: "{colors.border-strong}"
    rounded: "{rounded.md}"
    height: "36px"
  button-default-hover:
    backgroundColor: "{colors.muted}"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.md}"
    height: "36px"
  button-ghost:
    textColor: "{colors.ink-subtle}"
    rounded: "{rounded.md}"
    height: "36px"
  button-danger:
    textColor: "{colors.danger}"
    borderColor: "{colors.danger}"
    rounded: "{rounded.md}"
    height: "36px"
  input:
    backgroundColor: "{colors.secondary}"
    textColor: "{colors.foreground}"
    borderColor: "{colors.input}"
    rounded: "{rounded.md}"
    height: "36px"
  panel:
    backgroundColor: "{colors.card}"
    borderColor: "{colors.border}"
    rounded: "{rounded.lg}"
  popover:
    backgroundColor: "{colors.popover}"
    borderColor: "{colors.border}"
    rounded: "{rounded.lg}"
  dialog:
    backgroundColor: "{colors.popover}"
    borderColor: "{colors.border}"
    rounded: "{rounded.xl}"
  node-card:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.lg}"
  badge:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.ink-subtle}"
    typography: "{typography.caption}"
    rounded: "{rounded.sm}"
    height: "24px"
---

# Design System: sfly

> 设计规范本体只写在 [`docs/DESIGN-SYSTEM.md`](docs/DESIGN-SYSTEM.md)：规则与理由、shadcn/ui 原生 token 与领域增量、4px 间距与同心圆角、CSS layer、组件 API、快捷键、HTTP 契约。本文件不重述规则；token 的唯一真源是 [`apps/web/src/styles/tokens.css`](apps/web/src/styles/tokens.css)，对比度由 `apps/web/src/styles/design-rules-themes.test.ts` 实测守住。旧版冻结真源 `docs/design/iris/` 只作历史参考。

上面的 front matter 是 Impeccable 设计插件读的 token：颜色、字体、圆角、间距、组件片段，取自唯一的深色主题（`tokens.css`）。改 token 只改 `apps/web/src/styles/tokens.css` 与 `app.css` 的 `@theme inline`，再同步这里的 front matter；没有主题切换，也没有毛玻璃。

插件要的补全数据（色阶、阴影、动效、组件片段，给它的设计面板渲染）由 `impeccable document` 在本机生成到 `.impeccable/design.json`；那是生成物，不提交。
