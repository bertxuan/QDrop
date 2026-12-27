# QDrop 2.0 设计系统规范（DESIGN_SYSTEM）

> **版本**：v2.0.0（冻结契约）  
> **适用端**：桌面主窗口（`apps/desktop`）、桌面悬浮胶囊 `#/shelf`（`apps/desktop`）、手机端零安装 PWA 房间（`packages/mobile-web`）  
> **核心气质**：轻盈玻璃质感 · 青→电光蓝能量流动 · 零噪点高对比信息层级（对标 Raycast / Dropover / Arc 的精致手感）

---

## 1. 品牌色彩主轴

品牌色取自 QDrop 原生立体图标渐变（青绿 `#00E5D4` → 电光蓝 `#0D6EFF`）：

| Token | 色值 | 用途 |
| :--- | :--- | :--- |
| `--brand-cyan` | `#00E5D4` | 能量起点、上传活跃态、进度条高光、在线呼吸点 |
| `--brand-blue` | `#0D6EFF` | 能量终点、主按钮、选中焦点环、链接与关键强调 |
| `--brand-indigo` | `#3B5BFF` | 深层光晕叠加、悬停微移渐变尾端 |
| `--brand-gradient` | `linear-gradient(135deg, #00E5D4 0%, #0D6EFF 100%)` | 主 CTA、品牌 Logo 底座、进度条填充、二维码边框光环 |
| `--brand-gradient-soft` | `linear-gradient(135deg, rgba(0, 229, 212, 0.16) 0%, rgba(13, 110, 255, 0.16) 100%)` | 拖拽激活蒙层、高亮卡片底色、徽章底衬 |

---

## 2. 语义色彩 Token（亮 / 暗双色）

推荐桌面端与移动端默认跟随系统主题（`prefers-color-scheme`），并支持通过 `<html data-theme="dark" | "light">` 手动切换覆盖。

```css
/* ========== 暗色主题（默认值 · 高级毛玻璃质感） ========== */
:root,
[data-theme="dark"] {
  color-scheme: dark;

  /* 表面层级 */
  --bg-canvas: #070B12;
  --bg-canvas-elevated: #0C121D;
  --bg-surface: rgba(18, 25, 38, 0.72);
  --bg-surface-hover: rgba(26, 36, 54, 0.82);
  --bg-surface-active: rgba(34, 48, 72, 0.88);
  --bg-surface-solid: #121926;
  --bg-inset: rgba(5, 8, 14, 0.56);
  --bg-overlay: rgba(4, 7, 12, 0.68);

  /* 边框与高光 */
  --border-subtle: rgba(148, 163, 184, 0.12);
  --border-default: rgba(148, 163, 184, 0.20);
  --border-strong: rgba(148, 163, 184, 0.34);
  --border-highlight: rgba(255, 255, 255, 0.14);
  --border-brand: rgba(0, 229, 212, 0.45);

  /* 文字层级 */
  --text-primary: #F1F5F9;
  --text-secondary: #94A3B8;
  --text-tertiary: #64748B;
  --text-inverse: #06101B;
  --text-brand: #38F2E4;

  /* 品牌 & 语义 */
  --brand-cyan: #00E5D4;
  --brand-blue: #0D6EFF;
  --brand-gradient: linear-gradient(135deg, #00E5D4 0%, #0D6EFF 100%);
  --brand-gradient-soft: linear-gradient(135deg, rgba(0, 229, 212, 0.16) 0%, rgba(13, 110, 255, 0.16) 100%);

  --status-success: #10B981;
  --status-success-bg: rgba(16, 185, 129, 0.14);
  --status-warning: #F59E0B;
  --status-warning-bg: rgba(245, 158, 11, 0.14);
  --status-danger: #F43F5E;
  --status-danger-bg: rgba(244, 63, 94, 0.14);
  --status-info: #38BDF8;
  --status-info-bg: rgba(56, 189, 248, 0.14);

  /* 开发者安装包语义色 */
  --pkg-apk: #10B981;
  --pkg-hap: #0A59F7;
  --pkg-ipa: #818CF8;
  --pkg-other: #94A3B8;

  /* 阴影与光晕 */
  --shadow-sm: 0 2px 8px rgba(0, 0, 0, 0.28);
  --shadow-md: 0 8px 24px rgba(0, 0, 0, 0.40);
  --shadow-lg: 0 20px 48px rgba(0, 0, 0, 0.56);
  --shadow-brand: 0 10px 28px rgba(13, 110, 255, 0.34), 0 0 18px rgba(0, 229, 212, 0.22);
  --inner-glow: inset 0 1px 0 rgba(255, 255, 255, 0.10);
}

/* ========== 亮色主题（通透冰雾质感） ========== */
[data-theme="light"] {
  color-scheme: light;

  --bg-canvas: #F2F6FB;
  --bg-canvas-elevated: #FFFFFF;
  --bg-surface: rgba(255, 255, 255, 0.78);
  --bg-surface-hover: rgba(255, 255, 255, 0.94);
  --bg-surface-active: #FFFFFF;
  --bg-surface-solid: #FFFFFF;
  --bg-inset: rgba(226, 232, 240, 0.55);
  --bg-overlay: rgba(15, 23, 42, 0.36);

  --border-subtle: rgba(15, 23, 42, 0.07);
  --border-default: rgba(15, 23, 42, 0.12);
  --border-strong: rgba(15, 23, 42, 0.22);
  --border-highlight: rgba(255, 255, 255, 0.85);
  --border-brand: rgba(13, 110, 255, 0.36);

  --text-primary: #0F172A;
  --text-secondary: #475569;
  --text-tertiary: #64748B;
  --text-inverse: #FFFFFF;
  --text-brand: #0561E8;

  --brand-cyan: #00C9BA;
  --brand-blue: #0D6EFF;
  --brand-gradient: linear-gradient(135deg, #00D8C8 0%, #0D6EFF 100%);
  --brand-gradient-soft: linear-gradient(135deg, rgba(0, 216, 200, 0.14) 0%, rgba(13, 110, 255, 0.12) 100%);

  --status-success: #059669;
  --status-success-bg: rgba(5, 150, 105, 0.10);
  --status-warning: #D97706;
  --status-warning-bg: rgba(217, 119, 6, 0.10);
  --status-danger: #E11D48;
  --status-danger-bg: rgba(225, 29, 72, 0.10);
  --status-info: #0284C7;
  --status-info-bg: rgba(2, 132, 199, 0.10);

  --pkg-apk: #059669;
  --pkg-hap: #0A59F7;
  --pkg-ipa: #6366F1;
  --pkg-other: #64748B;

  --shadow-sm: 0 2px 8px rgba(15, 23, 42, 0.06);
  --shadow-md: 0 8px 24px rgba(15, 23, 42, 0.09);
  --shadow-lg: 0 20px 48px rgba(15, 23, 42, 0.14);
  --shadow-brand: 0 10px 24px rgba(13, 110, 255, 0.24), 0 0 14px rgba(0, 201, 186, 0.18);
  --inner-glow: inset 0 1px 0 rgba(255, 255, 255, 0.90);
}
```

---

## 3. 玻璃拟态配方（Glassmorphism）

| 层级 | `background` | `backdrop-filter` | `border` | 典型场景 |
| :--- | :--- | :--- | :--- | :--- |
| **Glass Card** | `var(--bg-surface)` | `blur(18px) saturate(160%)` | `1px solid var(--border-subtle)` | 条目卡片、二维码容器、工具栏 |
| **Glass Elevated** | `var(--bg-surface-hover)` | `blur(24px) saturate(180%)` | `1px solid var(--border-default)` | 弹窗、Drawer、菜单、悬浮胶囊 `#/shelf` |
| **Glass Pill** | `var(--bg-surface)` | `blur(14px) saturate(150%)` | `1px solid var(--border-highlight)` | 在线设备胶囊、网卡切换器、Toast |

> **性能与兼容注意**：移动端 WebView 内避免大面积多层嵌套 `blur(32px)`；同一视口建议最多 2 层毛玻璃叠加，列表滚动容器内卡片尽量使用 `blur(12px)` 或纯半透明背景。

---

## 4. 圆角、间距与阴影

| 维度 | Token | 值 | 适用元素 |
| :--- | :--- | :--- | :--- |
| 圆角 | `--radius-xs` | `6px` | KBD 键帽、微标签 |
| 圆角 | `--radius-sm` | `10px` | 图标按钮、小徽章、输入框 |
| 圆角 | `--radius-md` | `14px` | 普通卡片、列表项、菜单面板 |
| 圆角 | `--radius-lg` | `20px` | 桌面主窗内容卡片、移动端 Bottom Sheet、二维码框 |
| 圆角 | `--radius-xl` | `24px` | 桌面无边框主窗口外壳 |
| 圆角 | `--radius-full` | `9999px` | 悬浮胶囊、主按钮 Pill、状态指示点 |
| 间距 | 基准网格 | `4px` | `4 / 8 / 12 / 16 / 20 / 24 / 32` |
| 阴影 | 三阶层级 | `--shadow-sm / md / lg` | 卡片静态用 `sm`，悬浮用 `md`，弹层/胶囊用 `lg` |

---

## 5. 字体与字阶（Typography）

- **UI 无衬线栈**：`"Inter", "SF Pro Display", "Segoe UI Variable", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", system-ui, sans-serif`
- **等宽栈（速率、哈希、代码、JSON、文件名大小）**：`"JetBrains Mono", "Cascadia Code", "SF Mono", "Fira Code", ui-monospace, monospace`
- **数值对齐**：传输速率、文件大小、进度百分比、版本号强制 `font-variant-numeric: tabular-nums`。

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

| Token | 曲线 / 时长 | 场景 |
| :--- | :--- | :--- |
| `--ease-spring` | `cubic-bezier(0.22, 1, 0.36, 1)` | 卡片入场、底部抽屉、悬浮胶囊展开 |
| `--ease-snappy` | `cubic-bezier(0.2, 0.9, 0.3, 1)` | 按钮按压回弹、Tab 指示条滑动 |
| `--ease-smooth` | `cubic-bezier(0.4, 0, 0.2, 1)` | 透明度淡入淡出、主题切换 |
| `--dur-fast` | `140ms` | hover / active 微反馈、按压 `scale(0.97)` |
| `--dur-base` | `240ms` | 面板展开、Toast 进出 |
| `--dur-slow` | `380ms` | 悬浮胶囊 `#/shelf` 展开/收起、大状态过渡 |

**标志性交互时刻**：
1. **桌面拖入**：主窗口与悬浮胶囊 `#/shelf` 外框流淌 `--brand-gradient` 发光描边，释放后弹性回落并触发条目光斑扫过。
2. **传输进行中**：进度条使用 `--brand-gradient` 线性推进 + 细微扫光（shimmer），数字严格 `tabular-nums`。
3. **完成反馈**：按钮/条目图标平滑切换为 emerald 勾号，伴随 `140ms` 轻微弹性缩放；移动端支持 `navigator.vibrate?.(12)` 轻震动。
4. **尊重减弱动效**：全局响应 `@media (prefers-reduced-motion: reduce)` 禁用非必要位移动画。

---

## 7. 窗口与布局规格

| 视图 | 尺寸 / 约束 | 备注 |
| :--- | :--- | :--- |
| 桌面主窗口 (`main`) | `460 × 700`（无边框、圆角 `24px`、透明背景） | 最小建议 `400 × 580`，支持标题栏自定义拖拽与置顶 |
| 桌面悬浮胶囊 (`shelf`) | 收起 `72 × 72` / 展开 `340 × 440`（无边框、透明、置顶、`skipTaskbar`） | 路由固定为 `#/shelf`，贴边磁吸，支持拖入投送 |
| 手机端 PWA 房间 | `100dvh` 响应式，`max-width: 680px` 居中 | 适配 iOS Safe Area（`env(safe-area-inset-*)`），底部固定快捷投送 Dock |
