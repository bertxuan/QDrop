<div align="center">

<img src="packages/mobile-web/public/icons/icon-192.png" alt="QDrop Logo" width="96" height="96" />

# QDrop

**基于 Rust + Tauri v2 的极致轻盈局域网跨设备快传与实时协作桌面工具**

扫码即连 · 零安装 H5 房间 · 悬浮舱灵感暂存 · 流式打包 ZIP · 零 OpenSSL 纯 Rust 内核

<p>
  <img src="https://img.shields.io/badge/Rust-1.80%2B-CE422B?style=flat-square&logo=rust&logoColor=white" alt="Rust" />
  <img src="https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square&logo=tauri&logoColor=white" alt="Tauri v2" />
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=0B1220" alt="React 19" />
  <img src="https://img.shields.io/badge/Tailwind_CSS-v4-38BDF8?style=flat-square&logo=tailwindcss&logoColor=white" alt="Tailwind CSS v4" />
  <img src="https://img.shields.io/badge/License-MIT-0D6EFF?style=flat-square" alt="MIT License" />
</p>

</div>

---

QDrop 面向日常跨端传图、文件互传与剪贴板接力场景而设计。电脑端仅需一个轻盈桌面应用（或单文件 CLI），手机与平板无需安装任何 App，打开系统相机扫码即可进入统一的局域网实时房间，完成文件、原图、文本与协同笔记的双向流转。

> [!NOTE]
> 当前版本为 **v1.0.4**。底层核心协议与服务引擎 `qdrop-core` 坚持 **纯 Rust、零 OpenSSL / `native-tls`** 架构，为后续扩展多端与移动端动态库（如 HarmonyOS `.so`）保留干净边界。

### 平台支持与分支规范

- **Windows 10/11 (x64)**：深度适配与实机验证，提供 `.msi` / `-setup.exe` 安装包、便携版 `qdrop-desktop.exe` 与 `qdrop.exe` CLI。
- **macOS 13.3+ (Apple Silicon & Intel)**：通过 GitHub Actions 自动构建 `aarch64` / `x64` 的 `.dmg` 安装包与 CLI 归档（已启用 ad-hoc 全包签名并适配 AppKit 原生硬件圆角与主题同步、菜单栏镂空模板图标、无焦点灵动岛、程序坞重开、触控板手感与 Apple 字体/快捷键规范；未进行 Apple 公证签名，首次打开只需 3 步零终端操作：① 双击 **QDrop** → ② 弹窗点击「**完成**」→ ③ 打开「**系统设置 → 隐私与安全性**」点击「**仍要打开**」；极少数情况下若仍提示已损坏，可执行备用命令 `xattr -dr com.apple.quarantine /Applications/QDrop.app`）。
- **全平台 H5 扫码端**：iOS / Android / HarmonyOS / macOS / Linux 浏览器零安装即用。
- **分支规范**：`main` 为稳定发布分支，`dev` 为日常开发分支。

---

## 亮 / 暗双主题视觉展示

QDrop 提供 **「晨光琉璃」浅色** 与 **「深海薄雾」暗色** 双主题，桌面主窗、悬浮舱与手机端 H5 共享同一套青→电光蓝玻璃拟态设计语言。

### 桌面端主窗口

| 白天 · 「晨光琉璃」房间流（含打包 ZIP / 发剪贴板） | 暗色 · 「深海薄雾」房间流 |
| :---: | :---: |
| <img src="docs/images/desktop-light-room.png" alt="QDrop 桌面端浅色房间流" width="380" /> | <img src="docs/images/desktop-dark-room.png" alt="QDrop 桌面端暗色房间流" width="380" /> |

### 活体星轨雷达 & QDrop 悬浮舱

| 白天 · 「晴空星仪」活体星轨雷达 | 暗色 · 「QDrop 悬浮舱」无限循环 3 层卡组 |
| :---: | :---: |
| <img src="docs/images/desktop-light-radar.png" alt="QDrop 桌面端浅色雷达视图" width="380" /> | <img src="docs/images/desktop-dark-shelf.png" alt="QDrop 悬浮舱暗色 3 层轮盘卡组" width="340" /> |

### 手机端零安装 H5 房间（390 × 844）

| 白天 · 「晨光琉璃」房间流与画廊 | 暗色 · 「深海薄雾」房间流与画廊 |
| :---: | :---: |
| <img src="docs/images/h5-light-room.png" alt="QDrop 手机端 H5 浅色房间流" width="280" /> | <img src="docs/images/h5-dark-room.png" alt="QDrop 手机端 H5 暗色房间流" width="280" /> |

---

## 核心特性

- **零安装扫码 H5 房间（手机 / 平板横屏自适应）**：手机端静态资源通过 `rust-embed` 直接内嵌进 Rust 可执行文件（`crates/qdrop-core/web-dist/`），扫码即开，通过 WebSocket 实时同步文件流、图片画廊、在线设备与双向协同文档；平板横屏与桌面浏览器自动按触控/键鼠精简侧边投送栏，并在 `房间流` ↔ `实时协作` 切换时锁定视口宽高零跳变。
- **主被动网络切换刷新**：桌面端顶栏支持手动一键刷新与下拉静默刷新，后台每 5 秒自动检测局域网网卡/IP 变更并串行化无闪烁更新；在 macOS 上结合系统硬件端口精准识别 Wi-Fi、有线网口、移动热点与虚拟桥接网卡。
- **QDrop 悬浮舱（贴边拖动 + 预加载零卡顿 + 灵动岛 + 无限循环 3 层卡组）**：独立透明置顶窗口，后台预加载展开面板实现首击丝滑贴边展开与收起；支持沿停靠侧屏幕左/右缘上下拖动调节高度并自动记忆，支持收发灵动岛（Windows/macOS 均无焦点静默弹出）、拖入本地文件自动展舱、**恒定高度 3 层无限循环轮盘卡组**（适配鼠标滚轮与 macOS 触控板惯性防误翻）以及全局快捷键唤出（Windows `Alt+Shift+Q` / `Alt+Shift+V`，macOS `⌥⇧Q` / `⌥⇧V`）。
- **活体星轨雷达、桌面 ↔ 桌面双向直传与矢量声呐**：基于 `mdns-sd` 自动发现局域网内其他 QDrop 电脑节点与在线 H5 客户端，支持同一局域网下**两台电脑免配对直发消息、直传本地文件与互发跨端光波**（接收端同步触发主窗极光波纹、卡片高亮与悬浮舱灵动岛通知）；单 HiDPI `<canvas>` 矢量引擎支持**全程不暂停动画**的并发多光球实时追踪、三回声探测声呐波与高密度自动分页/检索；待甩托盘支持滚轮横滑、翻页按钮、甩后平滑收起与复位，并可直接拖放到星轨气泡或下方设备卡片完成投送。
- **实时协作与极简导出**：桌面端与手机 H5 双向 `200ms` 自动防抖实时同步；极简命名导出框支持 `.md` / `.txt` 后缀切换与标题联动（桌面端直接原子落盘至接收目录并一键定位）。
- **手机端高清预览、全黑看图器与原生长按存相册**：房间列表与画廊支持中小型图片原图直出与高清缩略图（超宽文字截图完整清晰展示）；全屏纯黑无边看图器支持双指捏合、双击锚点缩放、放大拖动、左右滑页切图与下滑退出，并原生释放长按存相册（HTTPS 下自动解锁系统分享一键存相册）。
- **纯 Rust 流式打包 ZIP**：桌面端 **「打包 ZIP」** 与 HTTP `GET /api/bundle.zip` 均采用 `streaming_zip.rs` 实现的异步流式 ZIP32/ZIP64（Store 模式 + Data Descriptor + UTF-8 文件名），复用 256 KB 缓冲边读边算 CRC-32，不产生整包临时文件、不把大文件读入内存。
- **细粒度安全锁**：
  - 默认生成 **96-bit（12 字节）CSPRNG 动态访问令牌**（`?t=...` / `Authorization: Bearer` / `HttpOnly` Cookie），支持可选固定令牌（`persistToken`）；
  - 可选 **4–6 位 PIN 码** 保护，连续失败 5 次自动锁定 60 秒防爆破，未验证前 `/api/session` 仅返回脱敏状态；
  - 支持 **只读模式**（`readOnly`）、**条目 TTL 过期** 与 **单次下载阅后即焚**（`singleUse`）；
  - 内置文件名清洗、Windows 保留名防护与常量时间比较。
- **轻量、零 OpenSSL 纯 Rust 架构**：HTTP/WS 采用 `axum 0.8` + `tokio`，TLS 使用 `rustls-tls`，本地历史与状态持久化采用 `rusqlite`（`bundled`），图片缩略图与解码采用纯 Rust `image` crate，内置 `Cargo.lock` 审计门禁杜绝 `openssl` / `openssl-sys` / `openssl-src` / `native-tls` / `boring-sys` 混入。

---

## 项目架构（Monorepo）

```text
QDrop-Next/
├── crates/
│   ├── qdrop-core/          # 纯 Rust 核心引擎（零 OpenSSL）：HTTP/WS、mDNS、流式 ZIP、SQLite 与内嵌 H5 资源
│   │   └── web-dist/        # mobile-web 构建产物（gitignore，编译时由 rust-embed 内嵌）
│   └── qdrop-cli/           # 命令行工具 `qdrop`（send / clip / serve + 终端二维码）
├── apps/
│   └── desktop/             # Tauri v2 + React 19 + Tailwind CSS v4 桌面端（主窗 + QDrop 悬浮舱）
│       └── src-tauri/       # Tauri 原生壳：双窗口管理、系统托盘、剪贴板、全局热键与 IPC 命令
├── packages/
│   ├── mobile-web/          # React 19 + Tailwind CSS v4 零安装扫码 H5 / PWA 房间
│   └── shared-types/        # 前后端共享 TypeScript 类型与 Tauri IPC 契约定义
├── scripts/                 # PowerShell 5.1 兼容的自动化开发、质检、图标生成、快捷方式与打包脚本
├── CHANGELOG.md             # 版本变更日志（Keep a Changelog）
└── docs/
    └── images/              # README 展示截图
```

> [!TIP]
> 完整版本变更记录请查阅 [CHANGELOG.md](CHANGELOG.md)。

---

## 本地开发与一键构建指南

### 环境依赖

- **Rust 工具链**：`rustup` / `cargo`（Edition 2021，Windows 需安装 MSVC Build Tools）
- **Node.js**：`20+`
- **pnpm**：推荐与 `package.json` 一致（`pnpm@12.15.0` 或兼容版本）
- **WebView2 Runtime**：Windows 11 默认自带，Windows 10 需确保已安装

### 常用命令

```powershell
# 1. 安装工作区前端依赖
pnpm install

# 2. 启动桌面端 Tauri 开发联调（若缺失 web-dist 会自动先构建 mobile-web）
.\scripts\dev.ps1 -Mode desktop

# 3. 启动 CLI 服务联调手机端 H5（默认端口 8080，与 mobile-web Vite 代理对齐）
.\scripts\dev.ps1 -Mode cli

# 4. 全链路质检 + 零 OpenSSL/native-tls 审计 + 真进程 E2E 冒烟
.\scripts\verify.ps1 -E2E

# 5. 一键构建 Release 产物并生成 SHA256SUMS.txt
.\scripts\build-release.ps1

# 6. 安装 / 更新开始菜单与桌面快捷方式
.\scripts\install-shortcut.ps1 -Desktop

# 7. 安全清理前端缓存（追加 -All 可同时清理 Cargo target，内置快捷方式防误删保护）
.\scripts\clean.ps1
```

> [!TIP]
> 根 `package.json` 也提供了对应的 `pnpm` 快捷入口：`pnpm build`、`pnpm typecheck`、`pnpm dev:desktop`、`pnpm dev:cli`、`pnpm verify:e2e`、`pnpm release`、`pnpm shortcut`、`pnpm clean:debug`、`pnpm bump`、`pnpm check:privacy` 等。

### CLI 快速体验

编译 `qdrop-cli` 后可直接在终端发起局域网快传，终端会自动输出可扫码二维码：

```powershell
# 启动常驻统一投送房间（默认端口 8080）
.\target\release\qdrop.exe serve --port 8080

# 分享本地文件或目录，启用 4-6 位 PIN 与单次下载阅后即焚
.\target\release\qdrop.exe send .\demo.zip --pin 2048 --single-use

# 发送文本或标准输入到房间
.\target\release\qdrop.exe clip "Hello from QDrop"
```

---

## 安全与隐私说明

- **纯局域网直连**：文件、图片、文本与协同文档仅在你选择的本地局域网接口上传输，不经过任何第三方云端中转服务器。
- **动态令牌默认开启**：房间默认生成 96-bit CSPRNG 随机令牌，也可按需开启 4–6 位 PIN 码（5 次失败锁定 60 秒）与只读访问模式。
- **最小化本地落盘**：流式打包 ZIP 不产生整包临时文件；本地配置、数据库与接收文件默认隔离保存在用户本地目录，且 `.gitignore` 已默认排除 `*.db`、`security.json`、`settings.json`、`*.pem`、`*.key`、`.env*` 等敏感与运行时文件。
- **开源演示截图声明**：本仓库 `docs/images/*.png` 均通过 mock 演示数据与隔离临时房间中的程序生成渐变测试图拍摄，不包含任何真实个人文件、私密路径或密钥。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。

Copyright © 2026 Bertxuan.
