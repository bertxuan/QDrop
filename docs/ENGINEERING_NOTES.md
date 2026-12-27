# QDrop 工程踩坑与跨端架构备忘录

> 本文档基于 QDrop 仓内真实源码核实整理，聚焦 Windows / WebView2 / iOS Safari / 高并发局域网服务与 CI 发版链路上的 9 条关键工程经验，供后续维护与跨端扩展查阅。

---

## 1. Windows 11 无边框窗口双圆角冲突

- **现象**：无边框透明主窗在 Windows 11 上出现 CSS 圆角与系统 DWM 窗口圆角叠加的锯齿/漏色边角，或启动瞬间白闪。
- **根因**：`transparent: true` 在 WebView2 上叠加自定义圆角与阴影时，会与 DWM 合成层圆角/边框阴影冲突，且实色底首帧初始化前容易出现闪烁或边角残影。
- **落地解法**：主窗口改为 `transparent: false` + `decorations: false` + `shadow: true` + `visible: false`（`apps/desktop/src/index.css` 同步为 `html[data-view="main"]` 设实色底色），启动阶段通过 Win32 `DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE /* 33 */, DWMWCP_ROUND /* 2 */, ...)` 启用 Windows 11 原生硬件圆角与抗锯齿投影（Win10 或非 Windows 静默忽略）；仅透明悬浮舱 `#/shelf` 保留 `transparent: true`。
- **代码定位**：
  - [tauri.conf.json](../apps/desktop/src-tauri/tauri.conf.json)（`main` 与 `shelf` 窗口配置）
  - [window_mgr.rs](../apps/desktop/src-tauri/src/window_mgr.rs)（`apply_main_window_corners`）
  - [index.css](../apps/desktop/src/index.css)（`html[data-view="main"]` / `html[data-view="shelf"]`）

---

## 2. Tauri v2 `opener` 默认 Scope 拦截非标准盘符与用户目录

- **现象**：用户点击「打开文件」或打开接收目录时，位于非默认白名单盘符（如数据盘、移动磁盘）或自定义用户目录下的路径被拦截失败。
- **根因**：`tauri-plugin-opener` 默认施加路径 Scope 校验，而局域网快传工具的发送/接收路径由用户自由指定，无法提前静态枚举所有盘符和目录。
- **落地解法**：桌面端 IPC 命令 `open_file` 在 Windows 上通过 `open_path_with_shell` 直调 Win32 `ShellExecuteW`（操作 verb 为 `"open"`，先经 `normalize_win_shell_path` 剥离 `\\?\` / `\\?\UNC\` 扩展前缀并转 UTF-16 零结尾宽字符串）；macOS 回落 `open`，Linux 回落 `xdg-open`。调用前统一做 `path.exists()` 校验，错误码 `<= 32` 返回可读中文提示。
- **代码定位**：
  - [commands.rs](../apps/desktop/src-tauri/src/commands.rs)（`open_path_with_shell`、`open_file`、`normalize_win_shell_path`、`to_wide_null`）

---

## 3. `explorer.exe /select` 每次新弹资源管理器窗口

- **现象**：连续点击多个文件的「在文件夹中显示」，Windows 会不断新开重复的资源管理器窗口，而不是复用已经打开的同一目录窗口。
- **根因**：直接拉起子进程 `explorer.exe /select,"<path>"` 缺乏 Shell COM 窗口复用语义，高频操作体验割裂且易闪现命令行环境开销。
- **落地解法**：在独立原生线程（`std::thread::spawn`）中以 **STA 模式** 调用 `CoInitializeEx(null, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE)`（避免与 Tokio 工作线程潜在 MTA 冲突），通过 `ILCreateFromPathW` / `ILFindLastID` 构造父目录与目标条目 PIDL，调用 `SHOpenFolderAndSelectItems` 原生复用已打开窗口并高亮选中文件；利用 Rust 逆序 `Drop` 的 `ComGuard` 与 `PidlGuard` 确保先释放 PIDL 再 `CoUninitialize`（且不单独释放指向 `item_pidl` 内部的 `child_pidl`）。异常时再回落至带 `CREATE_NO_WINDOW` 的 `explorer.exe`。
- **代码定位**：
  - [commands.rs](../apps/desktop/src-tauri/src/commands.rs)（`reveal_in_explorer`、`reveal_in_explorer_shell_win`、`reveal_in_explorer_fallback_win`）

---

## 4. Tauri v2 `dragDropEnabled: true` 与 HTML5 `draggable` 冲突

- **现象**：在 Windows Tauri WebView2 窗口中，若使用 HTML5 原生 `draggable` / `dragstart` 实现应用内拖拽（如雷达甩传、可拖动 Tab、轮盘卡组），拖放会被 WebView2 的 OLE 拖放通道抢占或失灵。
- **根因**：Tauri v2 默认启用 `dragDropEnabled: true`（`tauri.conf.json` 未显式关闭，用于承接外部系统文件拖入），与 HTML5 原生拖拽事件在 WebView2 底层相互拦截。
- **落地解法**：保留外部文件拖入能力的同时，所有应用内交互拖拽统一改用 **Pointer Events**（`onPointerDown` / `onPointerMove` / `onPointerUp` / `onPointerCancel` + 拖拽阈值判定 + 延迟 `setPointerCapture` 保留普通点击直达子按钮）：雷达节点甩传、液态滑动 Tab 栏与悬浮舱 3 层轮盘卡组均基于此实现，图标元素显式设置 `draggable={false}`。
- **代码定位**：
  - [tauri.conf.json](../apps/desktop/src-tauri/tauri.conf.json)（保留默认外部拖放行为）
  - [RadarTab.tsx](../apps/desktop/src/components/RadarTab.tsx)（`handleCapsulePointerDown`）
  - [DraggableTabBar.tsx](../apps/desktop/src/components/DraggableTabBar.tsx)（`handlePointerDown`）
  - [DropShelf.tsx](../apps/desktop/src/components/DropShelf.tsx)（`handleDeckPointerDown`）

---

## 5. 单实例进程锁与前景强置顶唤起

- **现象**：主窗口隐藏至系统托盘后，用户再次双击桌面快捷方式可能启动第二个冲突实例（端口与数据库锁冲突），或被 Windows 前景焦点限制（Focus Stealing Prevention）压在其他窗口下方。
- **根因**：Windows 禁止后台进程无条件通过单纯的 `SetForegroundWindow` 抢占焦点；同时 Tauri 插件必须在其他初始化之前抢先注册单实例锁，避免后续插件/引擎先占用资源。
- **落地解法**：在 `tauri::Builder::default()` 链式调用的 **首位** 注册 `tauri_plugin_single_instance::init`，二次启动时直接回调 `window_mgr::show_main_window(app)`。唤起流程依次执行：`unminimize()` → `show()` → Win32 `ShowWindow(SW_SHOW)` → `SetWindowPos(HWND_TOPMOST)` → `SetWindowPos(HWND_NOTOPMOST)`（瞬时置顶再取消以穿透前台层级限制）→ `SetForegroundWindow()` → `set_focus()`。而灵动岛弹出则相反，使用 `SW_SHOWNOACTIVATE` + `SWP_NOACTIVATE` 绝不抢占用户当前打字焦点。
- **代码定位**：
  - [lib.rs](../apps/desktop/src-tauri/src/lib.rs)（`tauri_plugin_single_instance::init` 首置注册）
  - [window_mgr.rs](../apps/desktop/src-tauri/src/window_mgr.rs)（`show_main_window`、`show_shelf_no_activate`）

---

## 6. Chrome 117+ 局域网明文 HTTP 拦截 `.zip` 下载

- **现象**：手机浏览器在局域网 `http://<lan-ip>:<port>` 明文环境下批量下载 `.zip` 压缩包时，容易触发 Chrome 117+ 等浏览器的不安全下载警告/拦截，且用户仍需手动解压才能进相册。
- **根因**：现代移动端浏览器对纯 HTTP 源下的归档格式下载日趋严格；而在局域网内零安装场景下又不便要求用户自行安装信任根证书。
- **落地解法**：职责拆分——
  - **手机端 H5**：在房间流提供一键 **「存全部原图」**，通过动态 `<a download>` 逐张顺序触发原图落盘（单张间隔 `320ms`，超过 8 张给出提示），直存系统下载/相册链路，绕开归档拦截；
  - **电脑端 & API**：桌面端提供原生 **「打包 ZIP」**（`export_room_zip` 写入同目录 `.part` 临时文件后原子 `rename`），同时保留 HTTP `GET /api/bundle.zip`（通过 `tokio::io::duplex(256 KB)` 管道直出响应流）。两者底层共用纯 Rust 异步流式 ZIP32/ZIP64（Store 模式 + Data Descriptor + UTF-8 flag bit 11 + 256 KB 复用缓冲实时 CRC-32 + 接近 4 GB 自动切换 ZIP64），零整包临时文件且跳过阅后即焚条目。
- **代码定位**：
  - [RoomFeed.tsx](../packages/mobile-web/src/components/RoomFeed.tsx)（`handleSaveAllImages`）
  - [streaming_zip.rs](../crates/qdrop-core/src/streaming_zip.rs)（`stream_zip_to_writer`、`ZIP64_ENTRY_THRESHOLD`）
  - [engine.rs](../crates/qdrop-core/src/engine.rs)（`export_room_zip`）
  - [server.rs](../crates/qdrop-core/src/server.rs)（`api_bundle_zip`）

---

## 7. iOS Safari / WebKit 拖动 Tab 栏无声

- **现象**：手机端 H5 在 iOS Safari / WebKit 首次打开或从后台切回后，滑动 `TabSwitcher` 越格时水滴敲击声被吞掉，甚至全程静音。
- **根因**：WebKit 严格限制 Web Audio 自动播放，且存在非标准 `ctx.state === 'interrupted'` 状态；只做一次性解锁标志位或只监听 `click`，无法覆盖首次 `touchstart` / 拖动瞬间 `AudioContext` 尚未进入 `'running'` 的空白期，同时默认 `ambient` 音频会话可能受静音拨片影响。
- **落地解法**：
  1. 在 `App.tsx` 捕获阶段全局监听 `touchstart` / `touchend` / `pointerdown` / `click` 持续调用 `unlockAudioContext()`（并在 `TabSwitcher` 的 `onTouchStart` / `onTouchEnd` / `handlePointerDown` 同步触发），同时监听 `visibilitychange` 切回前台时调用 `markAudioNeedsResume()`；
  2. `unlockAudioContext()` **不依赖“只解一次”布尔锁**，只要 `ctx.state !== 'running'`（兼容 `'suspended'` 与 `'interrupted'`）就设置 iOS 17+ `navigator.audioSession.type = 'playback'`、执行 `resume()` 并播放 1 采样静默触发帧；
  3. 针对首次拖动瞬间 Web Audio 尚未 `running` 的窗口期，使用 **纯内存合成的 38 ms PCM WAV**（22050 Hz 16-bit mono，base64 Data URI 体积约 **2.3 KB**，零外部文件/网络请求）构建双实例惰性 `<audio playsinline>` 池同步兜底，若 Web Audio 已 `running` 则走零延迟振荡器合成，绝不双响、绝不静默丢音。
- **代码定位**：
  - [sound.ts](../packages/mobile-web/src/lib/sound.ts)（`buildTickWavDataUri`、`initFallbackAudio`、`unlockAudioContext`、`playTabTick`、`ensureAudioSessionPlayback`）
  - [App.tsx](../packages/mobile-web/src/App.tsx)（全局手势捕获与 `visibilitychange` 绑定）
  - [TabSwitcher.tsx](../packages/mobile-web/src/components/TabSwitcher.tsx)（`onTouchStart` / `onTouchEnd` / `handlePointerDown`）

---

## 8. 高并发大房间防雪崩与 60fps 渲染治理

- **现象**：大房间同时包含上百张高清大图与并发上传/下载时，容易触发缩略图解码 CPU 内存飙升、高频进度事件拖垮 React 整树重渲染、长列表每卡 `backdrop-filter` 掉帧，以及未来跨端移植被 OpenSSL C 依赖卡死。
- **落地解法**：从服务端、网络缓存、前端状态隔离与依赖边界 4 层协同治理：
  - **缩略图并发限流 + 单飞去重**：`thumb_semaphore` 按 `available_parallelism().clamp(2, 4)` 限流；`acquire_thumb_flight` 按 `(item_id, width, src_len, src_mtime_ms)` 去重，Leader 启动独立 `tokio::spawn`（与客户端断连解耦，避免取消导致双倍解码或误返 500）完成尺寸上限校验（`MAX_THUMB_DIMENSION = 24_000`）、写 `.tmp` 后原子 `rename` 并唤醒共享 `ThumbFlightSlot`，Follower 直接等待结果；请求宽度统一量化至 `[240, 360, 480, 720, 1024]` 五档防磁盘缓存爆炸。
  - **精细化压缩与强缓存**：`CompressionLayer::new()` 仅包裹 JSON API 与内嵌静态资源，显式绕过 `/files/`、`/thumbs/`、`/api/bundle.zip`、`/ws`（防止二次压缩与破坏 `Range` / `Content-Length`）；缩略图返回 `private, max-age=31536000, immutable` + `ETag`/`304`，带指纹 `assets/` 与 `icons/` 返回 `public, max-age=31536000, immutable` + `ETag`/`304`。
  - **高频进度重绘隔离 + 列表降载窗口化**：桌面端与手机端均通过 `transferStore`（基于 `useSyncExternalStore`）订阅进度更新，避免 80ms 级别高频进度触发房间主树重渲染；长列表卡片统一改用免 `backdrop-filter` 的 `.glass-card-lite` 与 `content-visibility: auto`，并做分批增量窗口化（桌面端房间 `BATCH_SIZE = 40`、历史 `HISTORY_BATCH_SIZE = 40`；手机端画廊 `GALLERY_PAGE_SIZE = 36`、列表 `LIST_PAGE_SIZE = 40`）。
  - **纯 Rust 零 OpenSSL 边界**：`qdrop-core` 使用 `reqwest`（`rustls-tls`）、`rusqlite`（`bundled`）、纯 Rust `image`，CI 审计 `Cargo.lock` 禁止 `openssl` / `openssl-sys` / `openssl-src` / `native-tls` / `boring` / `boring-sys`；`v1.0.1` 移除 `notify` / `plist` / `zip` 生产依赖后进一步保持二进制与未来 HarmonyOS `.so` 移植边界干净。
- **代码定位**：
  - [engine.rs](../crates/qdrop-core/src/engine.rs)（`THUMB_WIDTH_BUCKETS`、`thumb_semaphore`、`ThumbFlight` / `ThumbFlightGuard`、`acquire_thumb_flight`）
  - [server.rs](../crates/qdrop-core/src/server.rs)（`CompressionLayer` 路由划分、`api_get_thumb`、`quantize_thumb_width`、`build_static_response`）
  - [transferStore.ts](../apps/desktop/src/utils/transferStore.ts) & [transferStore.ts](../packages/mobile-web/src/lib/transferStore.ts)
  - [RoomTab.tsx](../apps/desktop/src/components/RoomTab.tsx)、[DevToolsTab.tsx](../apps/desktop/src/components/DevToolsTab.tsx)、[RoomFeed.tsx](../packages/mobile-web/src/components/RoomFeed.tsx)
  - [Cargo.toml](../crates/qdrop-core/Cargo.toml)

---

## 9. GitHub Actions 免费 macOS 机位防排队策略

- **现象**：开源仓库推送 tag 发版时，若 `build-macos` 用矩阵并行申请 2 台 `macos-latest`，且同时又触发 `ci.yml` 的 macOS 编译检查，免费并发额度下极易出现任务排队超时或被新运行取消。
- **根因**：GitHub Actions 免费账号对 macOS Runner 并发数量限制更紧，重复安装 `node_modules` 和构建前端也会拉长机位占用时长。
- **落地解法**：
  - `release.yml` 的 `build-macos` 取消 `strategy.matrix`，改为 **单台 `macos-latest` 串行构建**：一次安装 `aarch64-apple-darwin,x86_64-apple-darwin` 两个 Rust target，共享 `macos-release-all` Cargo 缓存与同一份 `node_modules` / `web-dist` / `desktop/dist`，依次产出 `QDrop_${TAG}_aarch64.dmg`、`qdrop-macos-aarch64.tar.gz`、`QDrop_${TAG}_x64.dmg`、`qdrop-macos-x64.tar.gz` 并统一上传为单个 `qdrop-macos` artifact，由 `publish-release` 的 `merge-multiple: true` 合并生成 `SHA256SUMS.txt` 发布。
  - `ci.yml` 的 `desktop-compile-macos` 添加条件 `if: github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch'`，仅在 PR 或手动触发时执行，避免日常推送 `dev` / `main` 时争抢免费 macOS 机位。
- **代码定位**：
  - [release.yml](../.github/workflows/release.yml)（`build-macos`、`publish-release`）
  - [ci.yml](../.github/workflows/ci.yml)（`desktop-compile-macos`）
