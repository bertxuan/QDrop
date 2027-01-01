# 变更日志（CHANGELOG）

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本号遵循 [语义化版本（SemVer）](https://semver.org/lang/zh-CN/)。

## [1.0.5] - 2027-01-01

### 修复与打磨（Fixed）
- **禁用悬浮舱与主窗非编辑区浏览器右键菜单**：在 `window` 捕获阶段屏蔽悬浮舱 / 灵动岛窗口（`#/shelf`）全区域右键与中键点击，杜绝弹出浏览器「打印 / 另存为 HTML / 刷新」菜单；主窗口非输入区域同步屏蔽浏览器默认菜单（`<input>` / `<textarea>` / `[contenteditable]` 内保留原生复制粘贴菜单），并拦截 Tauri 窗口 `F5`、`Ctrl/⌘ + R / P / S` 浏览器快捷键与 macOS `Ctrl+Click` 误触展开。

## [1.0.4] - 2027-01-01

### 新增与体验升级（Added & Changed）
- **局域网电脑 ↔ 电脑双向直传互动（免配对增强）**：
  - 在活体星轨雷达外轨电脑节点支持 **「发个光波」**、**直发消息**（按目标节点独立保留草稿与发送状态，补齐中文输入法防误发）与 **直选本地文件发送**（采用无 300s 硬超时直传客户端，遍历目录上限 5000，仅写入发送历史而不污染本机房间）；
  - 核心服务新增 `POST /api/peer/pulse`（复用局域网安全边界与上限 1024 IP 限流器），并完善 mDNS 重启保留已发现电脑节点与 `ServiceRemoved` 实时摘除；
  - 电脑端收到来自另一台电脑的光波（`targetClientId === 'host'`）后，主窗口触发 1.3s 边缘极光波纹、2s 冷却音效、顶部提醒与卡片高亮，悬浮舱同步弹出无焦点灵动岛通知。
- **主动 + 被动网络切换刷新与 macOS 硬件端口识别**：
  - 桌面端连接栏新增主动 **「刷新」** 按钮并在展开网卡下拉框时静默刷新，后台每 5 秒自动检测局域网接口/IP 变更并串行化更新（`network_control_lock` 避免切网、刷新与启停竞态）；
  - 新增 macOS `networksetup` 硬件端口解析缓存与虚拟/热点网卡分类优先级（精准区分 Wi-Fi / 有线网口与 `bridge0` / `bridge100` / `awdl` / `llw` / `anpi` / `utun`）。
- **平板横屏左侧栏精简与移动端 Tab 尺寸锁定**：
  - H5 桌面/平板侧边栏采用 `(pointer: coarse)` 与 `(pointer: fine)` 双指针判断：触控平板仅保留紧凑「选择文件 / 选择图片」双按钮，键鼠桌面仅保留单一拖拽/点击区，彻底移除重复控件及旧版 `自动 / 文本 / 链接 / 代码` 4 个类型胶囊；
  - 引入 `html { scrollbar-gutter: stable; }`、空闲预加载 `CollabEditor` 与完整 flex 高度链（`flex-1 min-h-0`），短横屏协作态自动隐藏底部栏并对齐安全区，彻底消除 `房间流` ↔ `实时协作` 切换时的宽高跳动与底部遮挡。
- **macOS 免终端 Gatekeeper 信任**：
  - 在 `tauri.conf.json` 的 `bundle.macOS` 启用免费 ad-hoc 全包签名（`"signingIdentity": "-"`），避免 Apple Silicon 上报「已损坏」而缺失「仍要打开」按钮，用户可在「系统设置 → 隐私与安全性」三步零终端永久信任 QDrop。

## [1.0.3] - 2026-12-30

### 新增与体验升级（Added & Changed）
- **macOS 全量外观与 UI 基线适配（以 Windows 版为基线，Windows 零回归）**：
  - **主窗口原生圆角与主题联动**：在 macOS 上通过 AppKit 为无边框主窗口启用 `Titled | FullSizeContentView` 原生硬件圆角与柔和投影、隐藏系统三颗交通灯与分割线（声明 `bundle.macOS.minimumSystemVersion: "13.3"`）；切换浅/暗色主题时同步调用 `window.set_theme(...)`，保持窗口边缘高光与原生弹窗外观一致；新增 `RunEvent::Reopen` 支持隐藏后点程序坞（Dock）图标即刻唤起。
  - **菜单栏模板图标与悬浮舱原生行为**：新增 44×44 `@2x` 镂空抗锯齿 `tray-template.png` 并通过 `.icon_templated(...)` 自动适配 macOS 浅/深/壁纸毛玻璃菜单栏；悬浮舱启用 `CanJoinAllSpaces | FullScreenAuxiliary` 跨桌面/全屏置顶，灵动岛使用 `orderFrontRegardless()` 实现无焦点静默弹出。
  - **WKWebView 前端视觉与交互细节对齐**：macOS 主壳与全窗拖拽遮罩使用 `rounded-none` 交由系统连续圆角硬件裁切；切换 Apple 原生字体栈（`-apple-system` / `SF Pro` / `PingFang SC` / `SF Mono`），补齐 `-webkit-user-select`、`-webkit-user-drag: none` 与 `overscroll-behavior: none`；全端自动按平台显示 `⌘V` / `⌘C` / `⌥⇧Q · ⌥⇧V`、`在访达中显示`、`顶部菜单栏`，新增 `⌘W`（先清浮层再隐藏）与 `⌘M` 快捷键，图片灯箱双端支持 `Escape` 关闭。
- **活体星轨雷达全面重构（零暂停 · 多光球追踪 · 高密度 · 矢量声呐）**：
  - 彻底移除点击暂停机制，重写为单 HiDPI `<canvas>` + 单按需 `rAF` 引擎（静止 0% CPU），支持极速连点多设备并发发射动态追踪光球与命中双环涟漪；
  - 将原 CSS `scale(7.4)` 声呐圆环迁移至高 DPI Canvas 矢量绘制，根治 macOS WKWebView 放大尺寸失控与锯齿发糊，并新增专属三回声声呐探测音效（`playSonarPing`，与三圈波纹 `0ms / 210ms / 420ms` 精确同步）；
  - 待甩托盘支持鼠标滚轮横滑 + 触控板横向顺滑滚动 + 按需 `< / >` 翻页箭头、甩送后平滑淡出并按需浮现「复位」按钮，并支持直接拖放到**上方星轨气泡**或**下方任意设备卡片**（含高密度跨页设备）一键甩传；
  - 高密度防重叠：日常内外轨各 `<= 8` 台保持零额外控件，超过 8 台按每环 8 台自动分页，总在线设备 `> 6` 台列表自动切换紧凑双列网格与按需搜索过滤。
- **公共内容摘要统一与悬浮舱精简**：抽离 `getItemDisplayLabel(item, maxLen?)`，统一主房间、悬浮舱 3 层轮盘卡组/灵动岛/撤回条与雷达待甩托盘的内容展示（文本/剪贴板展示真实正文首行摘要而非重复「剪贴板投送」）；移除悬浮舱顶栏重复二维码图标，仅保留底栏带文字入口。
- **实时协作导出后缀下拉框、200ms 极速同步与界面减法**：
  - 桌面端与手机端 H5 导出命名框右侧新增自绘 `.md` / `.txt` 下拉框，弹窗标题动态联动「导出 Markdown / 导出 TXT」；桌面端新增原生原子落盘命令 `export_collab_file`（彻底规避 macOS WKWebView `<a download>` 静默失效，导出后 Toast 一键定位文件）；
  - 双端实时协作自动防抖缩短至 `200ms`，移除桌面端冗余的常驻「同步」按钮（异常时按需显示「重试」），未编辑时「最后编辑」完全留空不展示虚假默认时间。

### 性能优化与缺陷修复（Performance & Fixed）
- **Tab 栏空闲预加载保活与雷达零首击卡顿**：首屏绘完后空闲预加载全部 Tab 分片，采用 `visibility` + `inert` 四层保活避免 `display: none` 切回重置雷达旋转角度；通过 Web Animations API 锁死父星环与反旋子节点动画时间轴，杜绝后连入设备节点歪斜；提前预热 WebAudio 引擎与雷达 Canvas GPU 管线消除首击掉帧。
- **悬浮舱预加载、贴边上下拖动与透明窗投影零裁切**：将内联 `<style>` 迁入常驻 `index.css` 并在空闲期以最终尺寸预挂载展开面板、先扩尺再触发纯 GPU 弹簧过渡，彻底根治首次点击卡顿与闪一下终态再播动画；收起态把柄与展开态顶栏均支持**严格贴边上下拖动**（左停靠仅沿左缘、右停靠仅沿右缘，自动钳位在工作区内，三态共享并持久化垂直锚点 `shelfYPermille`）；扩大展开态（`368×468`）与灵动岛（`332×112`）透明安全留白并收敛投影消除矩形硬切边；轮盘卡组补齐 `deltaY` 累计阈值 + 冷却防 macOS 触控板一次连翻多张。
- **顶部轻胶囊合并 Toast 与细节修补**：主窗 Toast 上移至标题栏下方 `top-[54px]` 且相同提示原地合并显示 `×N`，不再遮挡雷达待甩栏和设备卡片；修复开关背景与滑块过渡不同步（渐变层 `opacity` 与滑块位移 `200ms` 同步）、编辑框粘贴空行/缩进被误劫持、WebKit `inline-flex + truncate` 省略号失效与顶栏品牌图标拖拽死区。

## [1.0.2] - 2026-12-30

### 优化与新增（Changed & Added）
- **QDrop 悬浮舱点击常驻与四周柔和光晕**：取消收起态悬停误展与展开态移出自动收回，改为纯点击展开常驻（保留拖入文件自动展舱）；顶栏新增亮/暗双主题高辨识度「收起」胶囊按钮；收起态透明窗口扩至 `108×144` 并收敛柔和四周呼吸光晕，彻底消除光晕矩形切边。
- **双端高清预览图与长列表零截断**：后端缩略图分档升至 `1440`，中小型原图截图（`w >= 720` 时 ≤ 4 MB、≤ 2560×4096）零损原样透传，超大图采用 `FilterType::CatmullRom` 高质量缩放、透明 PNG 白底合成与 `JPEG quality=88`（缓存版本号 `v2`）；手机端常规房间列表直接直出原图，双端对超宽截图改用 `object-contain` 完整呈现，并移除导致长列表滚动上半截截断与图片不加载的 `content-visibility: auto` 与列表 `loading="lazy"`。
- **移动端 H5 诚实交互与极致减法（「少即是多」）**：
  - 全屏大图预览改用 `createPortal` + 动态纯黑 `#theme-color-meta`/`html`/`body` 背景消除顶部露色断层，延迟 `setPointerCapture` 释放 iOS/Android 原生长按高清存相册（含僵尸指针清理与 `< 450ms` 点击时长防误触）；
  - 统一局域网 HTTP 下 Android/iOS 图片保存交互为原生 `<a download>` 下载文件 + 长按存相册引导（非重复下载与 Android 重复下载均提供延后温和提示，iOS 交由 Safari 原生弹窗不误报）；
  - 实时协作双端「导出」新增极简毛玻璃命名框（默认 14 位本地时间戳 + 跨平台文件名正则校验 + 交由系统原生处理重名）；
  - 彻底精简「发文字」抽屉（移除冗余类型/标题/TTL/假粘贴按钮与卡蒙层甩传动画），并下掉功能重叠的「隔空甩传」入口。

### 修复与安全加固（Fixed & Security）
- **修复 Android Chrome 垂直滚动死锁**：将 `html`/`body`/`#root` 及外层容器的嵌套 `overflow-x: hidden` 改为 `html` 单层 `overflow-x: clip` + `overscroll-behavior-y: contain`，彻底解除 Chromium 滚动链阻断。
- **修复 Android Chrome 图片下载失效与二次下载无反应**：预生成带唯一 `_dl` 的原生 `<a href>` 并消除 `onClick` 同步重渲染/子元素卸载冲突；后端 `?download=1` 强制跳过 `304` 并下发 `Cache-Control: no-store`（非阅后即焚保留 `ETag` 兼容 `If-Range`）。
- **修复 iOS 长按图片微拖误触上传**：移动端屏蔽网页级拖放浮层，桌面端屏蔽页面内自拖拽，失败上传队列按文件去重并封顶 5 条。
- **后端核心链路全面安全加固（新增 14 项集成测试，共 44 项全绿）**：
  - 封堵 `?view=1` 非白名单与 `+xml`/`xsl`/`mathml` 等同源 XSS；
  - 开启 PIN 保护时拒绝免鉴权 `/api/peer/drop`；mDNS 节点仅接受私网 LAN/Tailscale IP 并禁用 HTTP 重定向防 SSRF；
  - 阅后即焚（`singleUse`）新增原子认领防并发双读（409）、禁止 `HEAD`/末字节 `Range` 误烧、缩略图禁透传与 1 年缓存、落盘托管区确保自毁真删磁盘文件；
  - 缩略图增设 64MP 像素面积限制与 `image::Limits`、multipart 未知字段流式丢弃防 OOM；上传临时文件改专属短前缀 `.qdrop-*.part` 杜绝误删第三方 `.part`；
  - WebSocket 增加连接代际 `conn_id` 防重连误踢、75s 空闲心跳断开与 `Lagged` 快照补发；桌面剪贴板截图改为原子 `.part + rename` 落盘、热键防重入与 `OpenClipboard` 3 次短重试；修复 `build-release.ps1 -PortableOnly` 漏走 `tauri build --no-bundle` 的构建缺陷。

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
