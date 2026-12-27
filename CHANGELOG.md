# 变更日志（CHANGELOG）

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本号遵循 [语义化版本（SemVer）](https://semver.org/lang/zh-CN/)。

## [1.0.1] - 2026-12-27

### 精简与移除（Removed）
- 彻底移除重叠的 **DevDrop** 模块（`devdrop.rs`、`/api/dev/*` 路由、6 个 `dev_*` IPC 命令、顶栏快捷入口、一键推装与开发者模式开关），工具箱聚焦保留 **「历史记录」** 与 **「偏好设置」** 两个子标签；
- 移除核心库生产依赖 `notify` 与 `plist`，将仅用于测试的 `zip` 移至 `[dev-dependencies]`，进一步瘦身运行时二进制与构建体积；
- 保留 `TransferDirection::Install` 枚举与 `serde` 默认忽略未知字段机制，确保历史 SQLite 记录与旧版 `settings.json` 向后兼容加载；`classify_item_kind` 扩展归类 `.msi` / `.dmg` / `.exe` 与 `.apk` / `.ipa` / `.hap` / `.hsp` / `.app` 为 `ItemKind::Package`。

### 变更（Changed）
- 全仓版本号与默认回退版本统一升级至 `1.0.1`（覆盖 Cargo workspace、各前端包、`tauri.conf.json`、`discovery.rs`、`mockData.ts` 与文档）；
- 重拍并更新全部 4 张脱敏无 DevDrop 桌面端 README 展示图（浅色/暗色房间流、浅色活体星轨雷达、暗色 QDrop 悬浮舱 3 层轮盘卡组）；
- 升级 `.github/workflows/release.yml` 的 `build-macos` 为 **单台 `macos-latest` 串行构建** Apple Silicon（`aarch64`）与 Intel（`x64`）双架构，共享同一 `node_modules` / `web-dist` / `desktop/dist` 与 Cargo 缓存，统一打包上传单个 `qdrop-macos` artifact，消除并发排队取消风险；
- 调整 `.github/workflows/ci.yml` 的 `desktop-compile-macos` 仅在 `pull_request` 或 `workflow_dispatch` 时运行，避免日常推送与发版争抢免费 macOS 机位。

## [1.0.0] - 2026-12-27

### 新增（Added）
- **纯 Rust 零 OpenSSL 核心内核（`crates/qdrop-core` + `crates/qdrop-cli`）**：
  - 基于 `axum 0.8` + `tokio` + `rustls-tls` + `rusqlite`（`bundled`）+ 纯 Rust `image` 构建，通过 `Cargo.lock` 审计门禁杜绝 `openssl` / `native-tls` / `boring-sys` 混入；
  - 提供 `qdrop` CLI（`serve` / `send` / `clip` + 终端扫码二维码），通过 `rust-embed` 将 H5 前端内嵌进单一可执行文件。
- **Tauri v2 双窗口桌面应用（`apps/desktop`）**：
  - 无边框主窗口（默认 `680×800`，Windows 11 DWM 原生硬件圆角 + 小屏工作区自动适配 + 单实例强置顶唤醒 + 系统托盘与全局热键）；
  - 独立透明置顶 **QDrop 悬浮舱**（`#/shelf`）：支持收起胶囊（`72×92`）、水平灵动岛（`308×86`，Windows `SW_SHOWNOACTIVATE` 不抢焦点）与展开态投送舱（`340×440`），内置 **恒定高度 3 层无限循环轮盘卡组**，支持滚轮、拖拽与点击循环翻阅。
- **零安装扫码 H5 房间（`packages/mobile-web`）**：
  - 扫码即入统一局域网实时房间，WebSocket 实时同步文件流、图片画廊、在线设备与双向协同笔记；
  - 原生手势看图器（双指捏合、双击锚点缩放、放大拖动、左右滑页、下滑缩小退出与邻图预加载）；
  - 房间流内置一键 **「存全部原图」** 逐张落盘，规避浏览器对局域网明文 HTTP 打包下载的拦截；
  - 移动端音频唤醒与纯内存 PCM WAV `<audio>` 兜底，保障 iOS Safari / WebKit 拖动 Tab 栏及时出声。
- **活体星轨雷达与跨端光波**：基于 `mdns-sd` 自动发现局域网 QDrop 节点与在线 H5 客户端，支持纯 Pointer Events 拖拽甩传、彗星轨迹与跨端脉冲光波（Pulse Wave）。
- **纯 Rust 流式打包 ZIP**：`streaming_zip.rs` 实现异步流式 ZIP32/ZIP64（Store 模式 + Data Descriptor + UTF-8 文件名 + 256 KB 复用缓冲 CRC-32），桌面端 **「打包 ZIP」** 与 HTTP `GET /api/bundle.zip` 均零整包临时文件落地（跳过阅后即焚条目）。
- **细粒度安全锁**：默认 96-bit CSPRNG 动态访问令牌（支持可选固定令牌）、4–6 位 PIN 码（5 次失败锁定 60 秒）、只读模式、条目 TTL 过期、单次下载阅后即焚、文件名清洗与常量时间比较。
- **亮 / 暗双主题视觉系统**：共享 **「晨光琉璃」** 浅色与 **「深海薄雾」** 暗色双套青→电光蓝玻璃拟态设计语言。

### 性能与可靠性（Performance）
- **缩略图防雪崩单飞机制**：`Semaphore`（`clamp(2, 4)`）并发限流 + 按 `(item_id, width, src_len, src_mtime_ms)` 合并重复解码请求（Leader 解耦后台任务写盘并写入共享结果槽，Follower 直接等待），宽度量化分档避免缓存爆炸。
- **静态资源与响应缓存**：`CompressionLayer` 仅对 JSON API 与内嵌静态资源启用 gzip（跳过 `/files/`、`/thumbs/`、`/api/bundle.zip`、`/ws` 避免二次压缩与破坏 Range）；缩略图与带指纹静态资源输出 `max-age=31536000, immutable` 与 `ETag`/`304`。
- **60fps 渲染治理与重绘隔离**：桌面端与手机端均通过 `transferStore`（`useSyncExternalStore`）隔离高频传输进度更新；长列表采用 `.glass-card-lite` + `content-visibility: auto` 与分批增量窗口化（桌面房间 `40` / 历史 `40`，手机画廊 `36` / 列表 `40`）。
