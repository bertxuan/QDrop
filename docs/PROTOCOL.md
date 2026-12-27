# QDrop 2.0 通信与跨层协议契约（PROTOCOL）

> **版本**：v2.0.0（黄金冻结契约）  
> **单一事实来源（Single Source of Truth）**：  
> - Rust：`crates/qdrop-core/src/types.rs`  
> - TypeScript：`packages/shared-types/src/index.ts`  
> **命名约定**：所有 JSON 字段名（HTTP REST、WebSocket、Tauri IPC）统一使用 **`camelCase`**；Tauri Command 参数在 Rust 侧为 `snake_case`，在 JS `invoke()` 侧自动映射为 `camelCase`。

---

## 1. 通用约定与鉴权

### 1.1 基础信息
- **服务监听地址**：`http://<selected_lan_ip>:<port>`（默认端口 `8080`，冲突时自动递增探测）。
- **错误响应格式**：HTTP 4xx/5xx 统一返回 JSON：
  ```json
  {
    "code": "UNAUTHORIZED",
    "message": "需要有效的访问令牌或 PIN 码"
  }
  ```
- **标准错误码**：`UNAUTHORIZED`, `PIN_REQUIRED`, `PIN_INVALID`, `FORBIDDEN_READ_ONLY`, `NOT_FOUND`, `BAD_REQUEST`, `PAYLOAD_TOO_LARGE`, `EXPIRED`, `CONFLICT`, `INTERNAL_ERROR`。

### 1.2 Token 与 PIN 鉴权
除 `GET /api/health`、`POST /api/auth/pin` 及前端静态资源外，所有受保护路由均校验以下任一凭据（按优先级）：
1. Query 参数：`?t=<token>`（扫码打开首跳推荐，同时服务响应可 `Set-Cookie: qdrop_token=<token>; Path=/; SameSite=Lax; HttpOnly`）
2. 请求头：`Authorization: Bearer <token>` 或 `X-QDrop-Token: <token>`
3. Cookie：`qdrop_token=<token>`

- 当房间配置 `security.requirePin == true` 且客户端尚未通过 PIN 验证时：
  - `GET /api/session` 仍返回基本信息，但 `pinVerified: false`、`roomItems: []`（不泄漏敏感内容）；
  - 其余受保护 API 返回 `403 { "code": "PIN_REQUIRED", "message": "..." }`，前端据此弹出 4 位 PIN 解锁面板；
  - `POST /api/auth/pin` 验证成功后返回新签发的 `sessionToken`（同时写 `qdrop_pin_session` Cookie）。
- 当 `security.accessMode == "readOnly"` 时，写接口（上传、发文本、删条目、改协作文档）返回 `403 FORBIDDEN_READ_ONLY`。
- 当 `security.tokenEnabled == false` 时，局域网设备可直接免 Token 访问（仍受 `requirePin` 与 `accessMode` 约束）。

### 1.3 时间与 ID 规范
- 所有时间戳均为 Unix 毫秒整数（`i64` / `number`，字段后缀 `At` 或 `ts`）。
- 所有条目/设备/监听器 ID 均为字符串（UUIDv4 或短随机 Base62 ID）。

---

## 2. HTTP REST API 路由表

| 方法 | 路径 | 鉴权 | 描述 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | 公开 | 服务健康检查与版本探测 |
| `GET` | `/api/session` | Token（PIN 未验返回脱敏态） | 获取当前房间会话信息、安全状态、设备列表与自身权限 |
| `POST` | `/api/auth/pin` | Token | 提交 4-6 位 PIN 码换取已验证会话 |
| `GET` | `/api/items` | Token + PIN | 获取当前房间全部未过期条目列表（倒序，最新在前） |
| `DELETE` | `/api/items/{id}` | Token + PIN + RW | 删除指定条目（同时通知桌面与所有 WS 客户端） |
| `DELETE` | `/api/items` | Token + PIN + RW | 清空当前房间（可选 `?keepCollab=1`） |
| `POST` | `/api/items/text` | Token + PIN + RW | 发布一条文本/代码/剪贴板条目到房间 |
| `POST` | `/api/upload` | Token + PIN + RW | 流式 `multipart/form-data` 上传一个或多个文件 |
| `GET` | `/files/{id}` | Token + PIN | 下载或预览文件（支持 `?download=1`、`?view=1`、HTTP `Range` 206） |
| `GET` | `/thumbs/{id}` | Token + PIN | 获取图片/视频缩略图（可选 `?w=320`） |
| `GET` | `/api/bundle.zip` | Token + PIN | 流式打包多文件 ZIP（`?ids=id1,id2`，省略则打包全部未过期文件） |
| `GET` | `/api/collab` | Token + PIN | 获取当前协作文档内容与版本号 |
| `PUT` | `/api/collab` | Token + PIN + RW | 更新协作文档（带 `baseVersion` 乐观并发检查） |
| `GET` | `/api/history` | Token + PIN | 分页查询历史记录（`?limit=50&offset=0&q=keyword`） |
| `DELETE` | `/api/history` | Token + PIN + RW | 清空传输历史 |
| `DELETE` | `/api/history/{id}` | Token + PIN + RW | 删除单条历史记录 |
| `GET` | `/api/peers` | Token + PIN | 获取局域网 mDNS/UDP 发现的其他 QDrop 节点 |
| `POST` | `/api/peers/send` | Token + PIN + RW | 将指定房间条目转发给局域网其他 QDrop 节点 |
| `GET` | `/api/dev/devices` | Token + PIN | 探测当前主机连接的 Android (`adb`) 与 HarmonyOS (`hdc`) 设备 |
| `POST` | `/api/dev/install` | Token + PIN + RW | 向指定 `adb`/`hdc` 设备推装 `.apk` / `.hap` / `.hsp` |
| `GET` | `/api/dev/watchers` | Token + PIN | 获取 DevDrop 构建产物监听目录列表 |
| `POST` | `/api/dev/watchers` | Token + PIN + RW | 新增 DevDrop 构建产物监听目录 |
| `DELETE` | `/api/dev/watchers/{id}` | Token + PIN + RW | 移除监听目录 |
| `PATCH` | `/api/dev/watchers/{id}` | Token + PIN + RW | 启用/停用监听目录或更新过滤规则 |
| `GET` | `/ws` | Query Token | WebSocket 实时双向通道 |
| `GET` | `/*` | 公开 | 静态 PWA 资源（`crates/qdrop-core/web-dist`），未知路径回落 `index.html` |

### 2.1 关键接口详情

#### `GET /api/health`
Response `200`:
```json
{
  "ok": true,
  "name": "QDrop",
  "version": "2.0.0",
  "uptimeSecs": 128
}
```

#### `GET /api/session`
Response `200`: `SessionInfo`（见 `types.rs` / `index.ts`）。

#### `POST /api/auth/pin`
Request:
```json
{
  "pin": "1234",
  "deviceName": "iPhone 16 Pro"
}
```
Response `200`:
```json
{
  "verified": true,
  "sessionToken": "sec_abc123...",
  "accessMode": "readWrite"
}
```

#### `POST /api/items/text`
Request (`AddTextRequest`):
```json
{
  "content": "https://example.com",
  "mimeType": "text/plain",
  "deviceName": "iPhone 16 Pro",
  "title": null,
  "ttlSecs": null
}
```
Response `201`: `RoomItem`

#### `POST /api/upload`
- Content-Type: `multipart/form-data`
- 字段：
  - `file`（可重复多个，或任意文件 part）：文件二进制流
  - `clientId`（可选文本）：用于将 `transferProgress` 事件关联到发起端
  - `deviceName`（可选文本）：上传设备名
  - `ttlSecs`（可选整数）：条目过期秒数
  - `singleUse`（可选 `"true"` / `"false"`）：单次下载即毁
- 必须**真流式**边收边写磁盘（禁止整文件读入内存），并按节流频率（如每 80ms 或每 1% 进度）向 WebSocket 广播 `transferProgress` 事件。
- Response `201`: `RoomItem[]`（数组，含本次上传创建的全部条目）

#### `GET /files/{id}`
- `?download=1`：强制 `Content-Disposition: attachment; filename="..."; filename*=UTF-8''...`（适配 iOS Safari 直接下载安装包与媒体）。
- `?view=1`：优先 `Content-Disposition: inline`（图片、视频、音频、PDF、纯文本/Markdown/JSON 浏览器内预览）。
- 完整支持 HTTP `Range: bytes=start-end` → 返回 `206 Partial Content`、`Accept-Ranges: bytes`、`Content-Range`。
- **安全约束**：严禁把用户原始文件名拼接进文件系统路径；磁盘仅按内部 UUID/随机存储键落盘；下载响应必须带 `X-Content-Type-Options: nosniff`；HTML/SVG 等高风险类型在无 `?download=1` 时默认以安全 CSP 或 `attachment` 返回防 XSS。
- **安装包 MIME 覆盖**：
  - `.apk` → `application/vnd.android.package-archive`
  - `.ipa` → `application/octet-stream`
  - `.hap` → `application/vnd.harmonyos.hap`（或 `application/octet-stream` + `.hap` 后缀保留）
  - `.hsp` → `application/vnd.harmonyos.hsp`
  - `.app` → `application/octet-stream`
- 若条目 `singleUse == true` 且非 Range 续传探针、完整响应完成后异步标记移除并广播 `itemRemoved`。

#### `GET /api/bundle.zip?ids=a,b,c`
- 流式 `application/zip` 输出（`Content-Disposition: attachment; filename="qdrop-bundle-<timestamp>.zip"`），禁止在磁盘生成整包临时文件。
- ZIP 内文件名做重名去重（如 `a.png`, `a (1).png`）与路径穿越清洗。

#### `GET /api/collab` & `PUT /api/collab`
- `GET /api/collab` → `CollabDocState`
- `PUT /api/collab` Request (`CollabUpdateRequest`):
  ```json
  {
    "content": "# 共享笔记",
    "baseVersion": 12,
    "clientId": "cli_xyz",
    "deviceName": "MacBook Pro"
  }
  ```
- 若 `baseVersion < current.version`，返回 `409 Conflict` 并附带最新 `CollabDocState`；若相等则 `version + 1` 并广播 `collabUpdated`。

#### `GET /api/dev/*`
- `GET /api/dev/devices` → `AdbHdcDevice[]`
- `POST /api/dev/install` Request (`DevInstallRequest`): `{ "deviceId": "...", "itemId": null, "filePath": "F:/build/app.apk", "kind": "adb" }` → `InstallResult`
- `GET /api/dev/watchers` → `WatchedFolder[]`
- `POST /api/dev/watchers` Request (`AddWatcherRequest`): `{ "path": "...", "label": "Android Debug", "patterns": ["*.apk", "*.hap", "*.hsp"], "autoPush": true }` → `WatchedFolder`
- `PATCH /api/dev/watchers/{id}` Request (`ToggleWatcherRequest`): `{ "enabled": false }` → `WatchedFolder`
- `DELETE /api/dev/watchers/{id}` → `{ "ok": true }`

---

## 3. WebSocket 实时双向协议

### 3.1 连接 URL
```
ws://<host>:<port>/ws?t=<token>&client_id=<id>&device=<url_encoded_name>
```
- `client_id`（可选）：缺省由服务端分配；推荐前端持久化到 `sessionStorage` 以便重连识别。
- `device`（可选）：URL 编码后的设备展示名（如 `Pixel%209`）。
- 鉴权失败直接返回 HTTP `401` / `403` 拒绝升级，或建连后发 `error` 并关闭连接。

### 3.2 消息信封（Tagged Union）
Rust 侧使用：
```rust
#[serde(tag = "type", content = "payload", rename_all = "camelCase")]
```
所有线上消息统一为 `{ "type": "<variantCamelCase>", "payload": ... }`：

#### 服务端 → 客户端（`WsServerEvent`）
| `type` | `payload` 类型 | 触发时机 |
| :--- | :--- | :--- |
| `roomSnapshot` | `{ items: RoomItem[], collab: CollabDocState, clients: ConnectedClient[], security: RoomSecurityConfig, peers: PeerDevice[], serverTime: number }` | 建连成功首帧、客户端发送 `requestSnapshot` 后 |
| `itemAdded` | `RoomItem` | 新增文件/文本/粘贴板/DevDrop 自动推入条目 |
| `itemRemoved` | `{ id: string, reason: string }` | 条目被删除、过期或单次下载自毁 |
| `roomCleared` | `{ keepCollab: boolean }` | 房间被清空 |
| `transferProgress` | `TransferProgressEvent` | 流式上传/下载/推装进度更新（节流广播） |
| `collabUpdated` | `CollabDocState` | 协作文档更新成功 |
| `clientsUpdated` | `ConnectedClient[]` | 客户端上线、下线或改名 |
| `peerDiscovered` | `PeerDevice` | 局域网发现新节点或节点心跳更新 |
| `securityUpdated` | `RoomSecurityConfig` | Token、PIN、读写模式、过期策略变化 |
| `ping` | `{ ts: number }` | 服务端心跳（建议每 25s） |
| `pong` | `{ ts: number }` | 回复客户端 `ping` |
| `error` | `{ code: string, message: string }` | 业务错误提示 |

#### 客户端 → 服务端（`WsClientEvent`）
| `type` | `payload` 类型 | 说明 |
| :--- | :--- | :--- |
| `ping` | `{ ts: number }` | 心跳保活 |
| `pong` | `{ ts: number }` | 回复服务端 `ping` |
| `requestSnapshot` | `{}` | 主动请求完整房间快照 |
| `updateCollab` | `CollabUpdateRequest` | 实时协同推送文档变更 |
| `sendText` | `AddTextRequest` | 直接通过 WS 快速发送短文本/剪贴板 |
| `updateDeviceName` | `{ deviceName: string }` | 更新当前连接设备展示名 |

---

## 4. Tauri v2 Commands 与 Events（桌面端 IPC）

> 桌面端主窗口（`main`）与悬浮胶囊窗口（`shelf`，路由 `#/shelf`）共用以下 IPC 契约。  
> 所有命令返回 `Result<T, String>`（前端 `invoke()` 失败时收到可读中文错误字符串）。

### 4.1 Commands 完整清单（27 个）

| # | Command 名称 | JS `invoke` 参数（camelCase） | 返回值类型 | 说明 |
| :-: | :--- | :--- | :--- | :--- |
| 1 | `get_app_state` | `{}` | `AppStateSnapshot` | 获取桌面端完整状态快照 |
| 2 | `add_local_files` | `{ paths: string[], singleUse?: boolean, ttlSecs?: number }` | `RoomItem[]` | 将本地文件/文件夹加入当前房间 |
| 3 | `add_text_item` | `{ content: string, mimeType?: string, title?: string, ttlSecs?: number }` | `RoomItem` | 发布文本条目到当前房间 |
| 4 | `remove_item` | `{ id: string }` | `void` | 移除指定房间条目 |
| 5 | `clear_room` | `{ keepCollab?: boolean }` | `void` | 清空当前房间 |
| 6 | `update_security` | `{ config: RoomSecurityConfig }` | `RoomSecurityConfig` | 更新房间安全配置（Token/PIN/只读/TTL） |
| 7 | `switch_network` | `{ interfaceName: string }` | `AppStateSnapshot` | 切换绑定的局域网网卡并更新访问地址/二维码 |
| 8 | `update_settings` | `{ settings: AppSettings }` | `AppSettings` | 保存应用偏好设置（下载目录、主题、快捷键、Dev 模式等） |
| 9 | `push_clipboard_to_room` | `{}` | `RoomItem` | 读取系统剪贴板（文本或文件）一键推送到房间 |
| 10 | `copy_text_to_clipboard` | `{ text: string }` | `void` | 写入系统剪贴板 |
| 11 | `get_history` | `{ limit?: number, offset?: number, query?: string }` | `HistoryRecord[]` | 查询持久化传输历史 |
| 12 | `clear_history` | `{}` | `void` | 清空历史记录 |
| 13 | `open_file` | `{ path: string }` | `void` | 用系统默认程序打开本地文件 |
| 14 | `reveal_in_explorer` | `{ path: string }` | `void` | 在文件资源管理器 / Finder 中定位文件 |
| 15 | `pick_files` | `{ multiple?: boolean }` | `string[]` | 打开系统文件选择框 |
| 16 | `pick_folder` | `{}` | `string \| null` | 打开系统文件夹选择框 |
| 17 | `toggle_shelf` | `{}` | `boolean` | 显隐悬浮胶囊 `#/shelf`，返回切换后是否可见 |
| 18 | `set_shelf_expanded` | `{ expanded: boolean }` | `void` | 调整悬浮胶囊窗口尺寸与展开态 |
| 19 | `show_main_window` | `{}` | `void` | 显示并聚焦桌面主窗口 |
| 20 | `list_peers` | `{}` | `PeerDevice[]` | 获取局域网发现的 QDrop 节点列表 |
| 21 | `send_to_peer` | `{ peerId: string, itemIds: string[] }` | `TransferProgressEvent[]` | 向指定局域网节点发送条目 |
| 22 | `dev_list_devices` | `{}` | `AdbHdcDevice[]` | 探测连接的 `adb` / `hdc` 真机与模拟器 |
| 23 | `dev_install_package` | `{ deviceId: string, kind: "adb" \| "hdc", filePath: string, itemId?: string }` | `InstallResult` | 一键推装 `.apk` / `.hap` / `.hsp` |
| 24 | `dev_list_watchers` | `{}` | `WatchedFolder[]` | 获取 DevDrop 目录监听器列表 |
| 25 | `dev_add_watcher` | `{ req: AddWatcherRequest }` | `WatchedFolder` | 新增 DevDrop 构建目录监听 |
| 26 | `dev_remove_watcher` | `{ id: string }` | `void` | 移除监听目录 |
| 27 | `dev_toggle_watcher` | `{ id: string, enabled: boolean }` | `WatchedFolder` | 切换监听器启停状态 |

### 4.2 Tauri Events 清单（Rust → 主窗 / 悬浮胶囊）

| Event 名称 | Payload 类型 | 用途 |
| :--- | :--- | :--- |
| `qdrop://state-changed` | `AppStateSnapshot` | 状态快照变化（网卡/安全/设置/服务地址/房间变更后推送） |
| `qdrop://ws-event` | `WsServerEvent` | 实时透传房间增量事件，供 UI 局部丝滑刷新 |
| `qdrop://shelf-state` | `ShelfState` | 同步悬浮胶囊可见态、展开态与当前角标计数 |
| `qdrop://toast` | `ToastEvent` | 统一跨窗口轻提示（如剪贴板已推送、新设备连接、推装成功） |
| `qdrop://hotkey-triggered` | `{ action: string }` | 全局快捷键触发通知 |
