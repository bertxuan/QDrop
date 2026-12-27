# QDrop 自动化工程脚本

本目录包含一套严格兼容 **Windows PowerShell 5.1**（全 `.ps1` 文件采用 **UTF-8 with BOM** 编码）的本地开发、质检、图标生成与发布打包脚本。

## 脚本速查表

| 脚本 | 用途 | 常用参数 |
| :--- | :--- | :--- |
| `scripts/dev.ps1` | 一键本地开发联调 | `-Mode desktop\|mobile\|cli`、`-Port 8080` |
| `scripts/verify.ps1` | 全链路质检 + OpenSSL/native-tls 审计 + E2E 门禁 | `-Clippy`、`-E2E`、`-ForceCargoRun`、`-SkipBuild` |
| `scripts/build-release.ps1` | 一键 Release 打包与 SHA-256 归集 | `-SkipTests`、`-PortableOnly`、`-KeepRunning`、`-OutDir release-out` |
| `scripts/gen-icons.ps1` | 品牌图标透明圆角抠图与全套生成（调用 `gen_icons.py`） | `-Source <path>`、`-SkipBuild` |
| `scripts/install-shortcut.ps1` | 安装/更新/卸载开始菜单与桌面快捷方式 | `-ExePath <path>`、`-Desktop`、`-Uninstall` |
| `scripts/clean.ps1` | 安全清理前端与 Cargo 缓存（含快捷方式保护） | `-DebugOnly`、`-Cargo`、`-All`、`-Force`、`-WhatIf` |
| `scripts/bump-version.ps1` | 一键全仓同步版本号并轻量刷新 `Cargo.lock` | `-Version <SemVer>`、`-DryRun`、`-NoLockSync` |
| `scripts/privacy-check.ps1` | 开源发版前安全与隐私快检（脱敏报告） | 无参数 |

## 常用示例

```powershell
# 1. 启动桌面端 Tauri 联调（若缺失 web-dist 会自动先构建 mobile-web）
.\scripts\dev.ps1 -Mode desktop

# 2. 启动 CLI 服务联调 H5（默认端口 8080，与 mobile-web Vite 代理对齐）
.\scripts\dev.ps1 -Mode cli

# 3. 快速质检 + 零 OpenSSL/native-tls 审计 + 真进程 E2E 冒烟
.\scripts\verify.ps1 -SkipBuild -E2E

# 4. 强制从当前源码启动 E2E（忽略已有 target\release\qdrop.exe）
.\scripts\verify.ps1 -E2E -ForceCargoRun

# 5. 完整打包并归集产物与 SHA256SUMS.txt（UTF-8 无 BOM + LF）
.\scripts\build-release.ps1 -OutDir release-out

# 6. 仅快速重编便携版 qdrop-desktop.exe
.\scripts\build-release.ps1 -SkipTests -PortableOnly

# 7. 生成全套透明圆角图标（PNG + 多尺寸 ICO）
.\scripts\gen-icons.ps1 -Source .\path\to\logo.png

# 8. 更新开始菜单与桌面快捷方式（卸载桌面快捷方式时也需显式传 -Desktop）
.\scripts\install-shortcut.ps1 -Desktop

# 9. 清理前端缓存 / 仅预览清理 target\debug / 预览清理 Cargo 缓存
.\scripts\clean.ps1
.\scripts\clean.ps1 -DebugOnly -WhatIf
.\scripts\clean.ps1 -Cargo -WhatIf

# 10. 预览全仓版本号同步（不落盘、不刷新 Cargo.lock）
.\scripts\bump-version.ps1 -Version 1.0.2 -DryRun

# 11. 发版前执行隐私与安全快检
.\scripts\privacy-check.ps1
```

## 根 `package.json` 快捷入口

| 命令 | 对应动作 |
| :--- | :--- |
| `pnpm build:mobile` | 构建手机端 H5 到 `crates/qdrop-core/web-dist` |
| `pnpm build:desktop` | 构建桌面端前端到 `apps/desktop/dist` |
| `pnpm build` | 依次执行 `build:mobile` 与 `build:desktop` |
| `pnpm typecheck` | 全仓 TypeScript 类型检查（`pnpm -r typecheck`） |
| `pnpm dev:desktop` | `scripts/dev.ps1 -Mode desktop` |
| `pnpm dev:desktop:web` | 仅启动桌面端 Vite dev server |
| `pnpm dev:mobile` | 启动手机端 H5 dev server（代理目标 `127.0.0.1:8080`） |
| `pnpm dev:cli` | `scripts/dev.ps1 -Mode cli`（默认端口 `8080`） |
| `pnpm verify` | `scripts/verify.ps1` |
| `pnpm verify:e2e` | `scripts/verify.ps1 -E2E` |
| `pnpm verify:clippy` | `scripts/verify.ps1 -Clippy` |
| `pnpm release` | `scripts/build-release.ps1` |
| `pnpm release:fast` | `scripts/build-release.ps1 -SkipTests` |
| `pnpm release:portable` | `scripts/build-release.ps1 -SkipTests -PortableOnly` |
| `pnpm shortcut` | `scripts/install-shortcut.ps1` |
| `pnpm clean:web` | `scripts/clean.ps1` |
| `pnpm clean:debug` | `scripts/clean.ps1 -DebugOnly`（仅释放 `target\debug`） |
| `pnpm clean:all` | `scripts/clean.ps1 -All` |
| `pnpm check:privacy` | `scripts/privacy-check.ps1`（开源发版前隐私与安全快检） |
| `pnpm bump` | `scripts/bump-version.ps1`（需传参，如 `pnpm bump -- -Version 1.0.2 -DryRun`） |

## 兼容性说明

- 所有 `.ps1` 脚本均自动将 `$env:USERPROFILE\.cargo\bin` 补充到当前进程 `PATH`，并在调用原生命令时临时降级 `$ErrorActionPreference` 为 `'Continue'`、严格以 `$LASTEXITCODE` 判成败，避免在 stderr 重定向场景下误报 `NativeCommandError`。
- `dev.ps1 -Mode cli` 默认端口为 `8080`（可通过 `-Port` 指定 `1~65535`），与 `packages/mobile-web/vite.config.ts` 的代理目标及 `qdrop-cli` 默认值保持一致。
- `verify.ps1` 与 `build-release.ps1` 均内置 `Cargo.lock` 零 OpenSSL/native-tls 审计（覆盖 `openssl`、`openssl-sys`、`openssl-src`、`native-tls`、`boring-sys`），防止意外引入 C 依赖影响后续 HarmonyOS `.so` 交叉编译。
- `clean.ps1 -DebugOnly` 仅删除 `target\debug\` 并统计释放空间（MB/GB），不触碰 `target\release\`，因此不触发快捷方式指向保护；`clean.ps1 -Cargo` / `-All` 会在删除 `target\` 前检测开始菜单、桌面与任务栏固定目录中的 `QDrop.lnk` 是否指向 `target\`，防止误删导致快捷方式失灵；清空 `web-dist` 后需执行 `pnpm build:mobile` 重新生成内嵌前端。
- `bump-version.ps1` 保留各目标文件原有编码（含 BOM 状态）与换行风格（CRLF/LF），且通过 `cargo metadata --format-version 1` 轻量刷新 `Cargo.lock`，不会触发 `cargo check` 产生 `target\debug` 缓存；使用 `pnpm bump` 时请在 `--` 后传入参数（如 `pnpm bump -- -Version 1.0.2 -DryRun`）。
- `privacy-check.ps1` 优先使用 `git ls-files --cached --others --exclude-standard` 扫描会被纳入 Git 的文件（无 `.git` 时降级为安全目录遍历），动态读取 `$env:USERNAME` 检测本机用户路径泄露，命中时仅打印文件名、行号与脱敏摘要并返回退出码 `1`。
