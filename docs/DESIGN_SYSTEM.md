# QDrop 设计系统规范（DESIGN_SYSTEM）

> **版本**：v1.0.1（与当前发版源码对齐）  
> **适用端**：桌面主窗口（`apps/desktop`）、**QDrop 悬浮舱** `#/shelf`（`apps/desktop`）、手机端零安装 H5 / PWA 房间（`packages/mobile-web`）  
> **核心气质**：轻盈玻璃质感 · 青→电光蓝能量流动 · 零噪点高对比信息层级（亮色「晨光琉璃 · 晴空瓷白」× 暗色「深海薄雾」）

---

## 1. 品牌色彩主轴

品牌色取自 QDrop 原生立体图标渐变（青绿 → 电光蓝）：

| Token | 亮色（桌面端） | 暗色（桌面端） | 用途 |
| :--- | :--- | :--- | :--- |
| `--brand-cyan` | `#00b8b0` | `#00e5d4` | 能量起点、上传活跃态、进度条高光、在线呼吸点 |
| `--brand-blue` | `#0d6eff` | `#2580ff` | 能量终点、主按钮、选中焦点环、链接与关键强调 |
| `--brand-indigo` | `#3b6eff` | `#4d72ff` | 深层光晕叠加、悬停微移渐变尾端 |
| `--brand-gradient` | `linear-gradient(135deg, #00c8be 0%, #0d6eff 100%)` | `linear-gradient(135deg, #00e5d4 0%, #0d6eff 100%)` | 主 CTA、品牌 Logo 底座、进度条填充、二维码边框光环 |
| `--brand-gradient-soft` | `linear-gradient(135deg, rgba(0, 200, 190, 0.15) 0%, rgba(13, 110, 255, 0.12) 100%)` | `linear-gradient(135deg, rgba(0, 229, 212, 0.14) 0%, rgba(13, 110, 255, 0.14) 100%)` | 拖拽激活蒙层、高亮卡片底色、徽章底衬 |

---

## 2. 语义色彩 Token（亮 / 暗双色）

桌面端 `apps/desktop/src/index.css` 以 **亮色「晨光琉璃 · 晴空瓷白」** 为 `:root` 默认值，通过 `<html data-theme="dark" | "light">` 切换；手机端 `packages/mobile-web/src/index.css` 由 `useTheme` 按用户偏好或系统 `prefers-color-scheme` 写入 `data-theme`（默认跟随系统，未匹配亮色时回落暗色）。以下核心 Token 以桌面端真实 CSS 变量为准：

```css
/* ========== 亮色主题（默认 · 晨光琉璃 · 晴空瓷白） ========== */
:root,
[data-theme="light"] {
  color-scheme: light;

  /* 表面层级 */
  --bg-canvas: #edf5fc;
  --bg-canvas-elevated: #ffffff;
  --bg-surface: rgba(255, 255, 255, 0.88);
  --bg-surface-lite: rgba(255, 255, 255, 0.92);
  --bg-surface-hover: rgba(255, 255, 255, 0.97);
  --bg-surface-active: #ffffff;
  --bg-surface-solid: #ffffff;
  --bg-inset: rgba(212, 230, 245, 0.54);
  --bg-overlay: rgba(11, 27, 46, 0.28);
  --bg-terminal: #0f1b2b;

  /* 细腻冰蓝发丝描边 */
  --border-subtle: rgba(15, 76, 129, 0.10);
  --border-default: rgba(15, 76, 129, 0.16);
  --border-strong: rgba(13, 110, 255, 0.30);
  --border-highlight: rgba(255, 255, 255, 0.96);
  --border-brand: rgba(0, 184, 176, 0.44);

  /* 利落高对比文字层级 */
  --text-primary: #0b1b2e;
  --text-secondary: #3e5672;
  --text-tertiary: #5e7692;
  --text-inverse: #ffffff;
  --text-brand: #0360e6;

  /* 品牌 & 语义（晨光天青 × 晴空电蓝） */
  --brand-cyan: #00b8b0;
  --brand-blue: #0d6eff;
  --brand-indigo: #3b6eff;
  --brand-gradient: linear-gradient(135deg, #00c8be 0%, #0d6eff 100%);
  --brand-gradient-soft: linear-gradient(135deg, rgba(0, 200, 190, 0.15) 0%, rgba(13, 110, 255, 0.12) 100%);

  --status-success: #047857;
  --status-success-bg: rgba(16, 185, 129, 0.13);
  --status-warning: #b45309;
  --status-warning-bg: rgba(245, 158, 11, 0.14);
  --status-danger: #be123c;
  --status-danger-bg: rgba(244, 63, 94, 0.11);
  --status-info: #0369a1;
  --status-info-bg: rgba(14, 165, 233, 0.13);

  /* 安装包类型语义色 */
  --pkg-apk: #047857;
  --pkg-hap: #0360e6;
  --pkg-ipa: #4f46e5;
  --pkg-other: #475569;

  /* 淡天青色偏弥散投影 + 纯白镜面顶部高光 */
  --shadow-sm: 0 2px 10px rgba(15, 76, 129, 0.06), 0 1px 2px rgba(11, 27, 46, 0.04);
  --shadow-md: 0 10px 26px rgba(15, 76, 129, 0.11), 0 2px 8px rgba(11, 27, 46, 0.05);
  --shadow-lg: 0 20px 48px rgba(15, 76, 129, 0.16), 0 4px 16px rgba(11, 27, 46, 0.07);
  --shadow-brand: 0 8px 22px rgba(13, 110, 255, 0.24), 0 2px 12px rgba(0, 200, 190, 0.20);
  --inner-glow: inset 0 1px 0 rgba(255, 255, 255, 1);

  --ambient-a: rgba(0, 204, 194, 0.17);
  --ambient-b: rgba(13, 110, 255, 0.13);
  --ambient-c: rgba(56, 189, 248, 0.22);
  --shell-grad: linear-gradient(160deg, #f0f7fd 0%, #e5f1fa 52%, #ebf5fc 100%);
}

/* ========== 暗色主题（深海薄雾 · 轻盈通透而非死黑） ========== */
[data-theme="dark"] {
  color-scheme: dark;

  --bg-canvas: #0c1524;
  --bg-canvas-elevated: #111d30;
  --bg-surface: rgba(23, 36, 56, 0.56);
  --bg-surface-lite: rgba(22, 35, 55, 0.88);
  --bg-surface-hover: rgba(31, 47, 72, 0.68);
  --bg-surface-active: rgba(39, 58, 86, 0.78);
  --bg-surface-solid: #152236;
  --bg-inset: rgba(10, 18, 30, 0.48);
  --bg-overlay: rgba(8, 15, 26, 0.56);
  --bg-terminal: #09111d;

  --border-subtle: rgba(186, 218, 255, 0.09);
  --border-default: rgba(186, 218, 255, 0.15);
  --border-strong: rgba(56, 242, 228, 0.28);
  --border-highlight: rgba(255, 255, 255, 0.12);
  --border-brand: rgba(0, 229, 212, 0.38);

  --text-primary: #eef6ff;
  --text-secondary: #9fb3c9;
  --text-tertiary: #6e859f;
  --text-inverse: #061321;
  --text-brand: #42f2e4;

  --brand-cyan: #00e5d4;
  --brand-blue: #2580ff;
  --brand-indigo: #4d72ff;
  --brand-gradient: linear-gradient(135deg, #00e5d4 0%, #0d6eff 100%);
  --brand-gradient-soft: linear-gradient(135deg, rgba(0, 229, 212, 0.14) 0%, rgba(13, 110, 255, 0.14) 100%);

  --status-success: #4ade80;
  --status-success-bg: rgba(52, 211, 153, 0.16);
  --status-warning: #fbbf24;
  --status-warning-bg: rgba(245, 158, 11, 0.13);
  --status-danger: #fb7185;
  --status-danger-bg: rgba(244, 63, 94, 0.13);
  --status-info: #38bdf8;
  --status-info-bg: rgba(56, 189, 248, 0.13);

  --pkg-apk: #34d399;
  --pkg-hap: #60a5fa;
  --pkg-ipa: #a5b4fc;
  --pkg-other: #94a3b8;

  --shadow-sm: 0 2px 10px rgba(3, 10, 22, 0.20), 0 0 1px rgba(186, 218, 255, 0.08);
  --shadow-md: 0 10px 28px rgba(3, 10, 22, 0.30), 0 0 20px rgba(0, 229, 212, 0.04);
  --shadow-lg: 0 22px 52px rgba(2, 8, 18, 0.42), 0 0 28px rgba(13, 110, 255, 0.08);
  --shadow-brand: 0 8px 24px rgba(13, 110, 255, 0.30), 0 0 16px rgba(0, 229, 212, 0.20);
  --inner-glow: inset 0 1px 0 rgba(255, 255, 255, 0.09);

  --ambient-a: rgba(0, 229, 212, 0.11);
  --ambient-b: rgba(13, 110, 255, 0.13);
  --ambient-c: rgba(56, 189, 248, 0.08);
  --shell-grad: linear-gradient(160deg, #0c1626 0%, #0e1a2d 52%, #0b1628 100%);
}
```

> **移动端 H5 微调说明**：`packages/mobile-web/src/index.css` 共用上述同一语义命名体系，并额外定义 `--bg-dock`、`--dock-shadow`、`--dock-fade`、`--flick-backdrop` 等底部 Dock 与甩传舞台专用变量；亮色画布取 `#E9F3FA`（`--bg-surface-lite: rgba(255, 255, 255, 0.94)`），暗色画布取 `#091220`（`--bg-surface-lite: rgba(18, 30, 48, 0.88)`），以强化小屏对比度与滚动流畅度。桌面端还额外提供 `--radar-*` 系列变量驱动活体星轨雷达的浅/深色渲染。

---

## 3. 玻璃拟态配方与滚动降载规范

| 层级 / 类名 | `background` | `backdrop-filter` | `border` | 典型场景 |
| :--- | :--- | :--- | :--- | :--- |
| **`.glass-card`** | `var(--bg-surface)` | 桌面 `blur(18px) saturate(165%)` / 手机 `blur(14px) saturate(155%)` | `1px solid var(--border-subtle)` | 二维码容器、顶栏工具组、静态面板 |
| **`.glass-card-lite`** | `var(--bg-surface-lite)` | **无（显式去除以保 60fps）** | `1px solid var(--border-subtle)` | 房间流条目、历史记录、画廊卡片等滚动长列表项 |
| **`.glass-elevated`** | `var(--bg-surface-hover)` | 桌面 `blur(24px) saturate(185%)` / 手机 `blur(22px) saturate(175%)` | `1px solid var(--border-default)` | 弹窗、Drawer、菜单、**QDrop 悬浮舱** `#/shelf` |
| **`.glass-pill`** | 桌面 `var(--radar-pill-bg)` / 手机 `var(--bg-surface)` | `blur(14px) saturate(155–160%)` | `var(--radar-pill-border)` / `var(--border-subtle)` | 在线设备胶囊、网卡切换器、Toast |

**长列表滚动降载硬规则**：
- 高频滚动的房间流与历史记录列表 **禁止逐卡叠加 `backdrop-filter`**，统一使用 `.glass-card-lite`（高不透明度瓷白 / 深海薄雾底色 + `--border-subtle` 发丝描边 + `--shadow-sm` + `--inner-glow`）；
- 列表项统一挂载 `.qdrop-list-item`（`content-visibility: auto; contain-intrinsic-size: auto 96px` 桌面房间 / `108px` 手机房间 / `.qdrop-history-item` `58px`），并在 `:hover`、`:focus-within`、入场飞入或光波高亮态切换回 `content-visibility: visible`，防止阴影与光晕被裁切。

---

## 4. 圆角、间距与阴影

| 维度 | Token / 规则 | 值 | 适用元素 |
| :--- | :--- | :--- | :--- |
| 圆角 | `--radius-xs` | `8px`（手机端） | 微标签、KBD 键帽 |
| 圆角 | `--radius-sm` | `12px`（手机端） | 图标按钮、小徽章、输入框 |
| 圆角 | `--radius-md` | `16px`（手机端） | 历史条目、普通卡片、菜单面板 |
| 圆角 | `--radius-lg` | `20–22px` | 桌面主窗内容卡片、移动端 Bottom Sheet、二维码框 |
| 圆角 | `--radius-full` | `9999px` | 悬浮舱灵动岛、主按钮 Pill、状态指示点 |
| 间距 | 基准网格 | `4px` | `4 / 8 / 12 / 16 / 20 / 24 / 32` |
| 阴影 | 三阶层级 | `--shadow-sm / md / lg` | 卡片静态用 `sm`，悬浮用 `md`，弹层/悬浮舱用 `lg` |

---

## 5. 字体与字阶（Typography）

- **UI 无衬线栈**：`"Inter", "SF Pro Display", "Segoe UI Variable", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", system-ui, sans-serif`
- **等宽栈（速率、哈希、代码、JSON、文件名大小）**：`"JetBrains Mono", "Cascadia Code", "SF Mono", "Fira Code", ui-monospace, monospace`
- **数值对齐**：传输速率、文件大小、进度百分比、版本号强制 `font-variant-numeric: tabular-nums`（`.tabular-nums` / `.font-mono-tabular` / `.font-mono-num`）。

| 级别 | 字号 / 行高 | 字重 | 用途 |
| :--- | :--- | :--- | :--- |
| `display` | `22px / 28px` | `700` | 空状态标题、PIN 解锁大标题 |
| `title` | `16px / 22px` | `600` | 顶栏标题、弹窗标题 |
| `body` | `14px / 20px` | `400/500` | 正文、文本消息、按钮 |
| `label` | `13px / 18px` | `500` | 卡片主标题、文件名 |
| `caption` | `12px / 16px` | `400/500` | 副信息、大小、时间、设备名 |
| `micro` | `11px / 14px` | `600` | 状态角标、安装包类型徽章（`.APK` / `.HAP` / `.HSP` / `.IPA`） |

---

## 6. 动效曲线与微交互（Motion）

| Token | 曲线 / 时长（桌面端 / 手机端） | 场景 |
| :--- | :--- | :--- |
| `--ease-spring` | `cubic-bezier(0.22, 1, 0.36, 1)` | 卡片入场、底部抽屉、**QDrop 悬浮舱** 展开 |
| `--ease-snappy` | `cubic-bezier(0.2, 0.9, 0.3, 1)` | 按钮按压回弹、Tab 指示条滑动 |
| `--ease-smooth` | `cubic-bezier(0.4, 0, 0.2, 1)` | 透明度淡入淡出、主题切换 |
| `--dur-fast` | `140ms` / `150ms` | hover / active 微反馈、按压缩放 |
| `--dur-base` | `220ms` / `230ms` | 面板展开、Toast 进出 |
| `--dur-slow` | `280ms` / `340ms` | 大状态过渡与悬浮舱模式切换 |

**标志性交互时刻**：
1. **桌面拖入**：主窗口与 **QDrop 悬浮舱** `#/shelf` 外框流淌 `--brand-gradient` 发光描边，释放后弹性回落并伴随条目飞入弹簧动效（`.animate-fly-in-bottom`）。
2. **连接极光与跨端星轨光波**：新设备上线触发青→蓝极光脉冲（`.animate-aurora-sweep`）；桌面端向手机推送光波时播放全屏光晕（`.pulse-wave-edge-frame`）与条目高亮脉冲（`.pulse-wave-item-highlight`）。
3. **液态波浪进度**：实时传输进度采用双层正反向平移动画（`.animate-wave-front` / `.animate-wave-back` / `.liquid-wave-track`），数字严格 `tabular-nums`。
4. **尊重减弱动效**：全局响应 `@media (prefers-reduced-motion: reduce)` 禁用非必要位移动画与 shimmer。

---

## 7. 窗口与布局规格

| 视图 | 尺寸 / 约束 | 备注 |
| :--- | :--- | :--- |
| 桌面主窗口 (`main`) | 默认 `680 × 800`（最小 `480 × 620`，`decorations: false`、`transparent: false`、`shadow: true`） | 启动时按主显示器工作区做小屏安全边界适配并居中；Windows 11 通过 `DwmSetWindowAttribute` 启用原生硬件圆角；底色由 `html[data-view="main"]` 实色填充避免启动白闪 |
| **QDrop 悬浮舱** (`shelf`) | 三态无边框透明置顶（`skipTaskbar: true`、`transparent: true`、`shadow: false`）：收起 `72 × 92` / 灵动岛 `308 × 86` / 展开 `340 × 440` | 路由固定为 `#/shelf`，支持左/右贴边垂直居中磁吸与 **恒定高度 3 层无限循环轮盘卡组**；灵动岛态在 Windows 下使用 `SW_SHOWNOACTIVATE` 不抢占焦点 |
| 手机端 H5 / PWA 房间 | `100dvh` 响应式，`max-width: 680px` 居中（`lg` 桌面宽屏可扩展） | 适配 iOS Safe Area（`env(safe-area-inset-*)`），底部固定快捷投送 Dock |
