<#
.SYNOPSIS
    QDrop 一键发布打包脚本（兼容 Windows PowerShell 5.1）
.DESCRIPTION
    完成工具链检查、停进程释锁、类型检查、前端构建、工作区单测、
    Cargo.lock 零 OpenSSL/native-tls 审计、CLI 与桌面端 Release 打包，并输出产物清单与 SHA-256。
.PARAMETER SkipTests
    跳过 cargo test --workspace（快速打包场景）。
.PARAMETER PortableOnly
    仅编译便携版 qdrop-desktop.exe，跳过 MSI/NSIS 安装包构建。
.PARAMETER KeepRunning
    打包前不自动结束正在运行的 qdrop-desktop 进程。
.PARAMETER OutDir
    可选归集目录（如 release-out），自动清理旧版产物、复制最终产物并生成 LF 换行的 SHA256SUMS.txt。
#>
[CmdletBinding()]
param(
    [switch]$SkipTests,
    [switch]$PortableOnly,
    [switch]$KeepRunning,
    [string]$OutDir = ''
)

$ErrorActionPreference = 'Stop'

# 补充 Cargo 工具链到当前进程 PATH（兼容未重启的旧终端，归一化末尾反斜杠去重）
$cargoBin = (Join-Path $env:USERPROFILE '.cargo\bin').TrimEnd('\')
if (Test-Path -LiteralPath $cargoBin) {
    $pathEntries = $env:Path -split ';' | ForEach-Object { $_.TrimEnd('\') }
    if ($pathEntries -notcontains $cargoBin) {
        $env:Path = "$cargoBin;$env:Path"
    }
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$totalWatch = [System.Diagnostics.Stopwatch]::StartNew()

function Write-Step {
    param([string]$Message)
    Write-Host ''
    Write-Host ("==> {0}" -f $Message) -ForegroundColor Cyan
}

function Invoke-Checked {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [string]$Display = ''
    )
    if ([string]::IsNullOrWhiteSpace($Display)) {
        $Display = "$FilePath $($Arguments -join ' ')"
    }
    Write-Host ("    $ {0}" -f $Display) -ForegroundColor DarkGray
    $prevErrorAction = $ErrorActionPreference
    $global:LASTEXITCODE = 0
    try {
        # PS 5.1 下外层若重定向 stderr，ErrorActionPreference='Stop' 会把正常进度输出误判为 NativeCommandError
        $ErrorActionPreference = 'Continue'
        & $FilePath @Arguments
        $exitCode = $global:LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prevErrorAction
    }
    if (($null -eq $exitCode) -or ($exitCode -ne 0)) {
        throw ("命令执行失败（退出码 {0}）: {1}" -f $exitCode, $Display)
    }
}

function Test-NoOpenSsl {
    param([string]$LockPath)
    if (-not (Test-Path -LiteralPath $LockPath)) {
        throw ("未找到 Cargo.lock: {0}" -f $LockPath)
    }
    $hits = Select-String -Path $LockPath -Pattern '^name = "(openssl|openssl-sys|openssl-src|native-tls|boring-sys)"$'
    if ($hits) {
        $details = ($hits | ForEach-Object { "第 $($_.LineNumber) 行: $($_.Line)" }) -join "`n"
        throw ("Cargo.lock 安全审计失败，检测到 OpenSSL/native-tls 相关依赖:`n{0}" -f $details)
    }
    Write-Host '    [OK] Cargo.lock 零 OpenSSL/native-tls 依赖（HarmonyOS .so 路线安全）' -ForegroundColor Green
}

function Get-AppVersion {
    param([string]$ConfigPath)
    if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
        throw ("未找到 Tauri 配置文件: {0}" -f $ConfigPath)
    }
    $raw = [System.IO.File]::ReadAllText($ConfigPath, [System.Text.Encoding]::UTF8)
    $conf = $raw | ConvertFrom-Json
    $ver = [string]$conf.version
    if ([string]::IsNullOrWhiteSpace($ver)) {
        throw ("无法从 {0} 读取有效的 version 字段。" -f $ConfigPath)
    }
    return $ver.Trim()
}

Push-Location $repoRoot
try {
    $tauriConfPath = Join-Path $repoRoot 'apps\desktop\src-tauri\tauri.conf.json'
    $appVersion = Get-AppVersion -ConfigPath $tauriConfPath

    Write-Host '=================================================' -ForegroundColor DarkCyan
    Write-Host ("  QDrop Release 发布打包流水线 (v{0})" -f $appVersion) -ForegroundColor White
    Write-Host '=================================================' -ForegroundColor DarkCyan

    # 1. 检查工具链
    Write-Step '1/9 检查构建工具链'
    foreach ($tool in @('cargo', 'rustc', 'node', 'pnpm')) {
        $cmd = Get-Command $tool -ErrorAction SilentlyContinue
        if (-not $cmd) {
            throw ("缺少必需工具: {0}，请先安装并加入 PATH。" -f $tool)
        }
        Write-Host ("    [OK] {0} -> {1}" -f $tool, $cmd.Source) -ForegroundColor Green
    }

    # 2. 释放运行中的 qdrop-desktop 文件锁
    if (-not $KeepRunning) {
        Write-Step '2/9 检查并停止运行中的 qdrop-desktop'
        $procs = Get-Process -Name 'qdrop-desktop' -ErrorAction SilentlyContinue
        if ($procs) {
            Write-Host ("    发现 {0} 个运行中的 qdrop-desktop 进程，正在停止..." -f $procs.Count) -ForegroundColor Yellow
            $procs | Stop-Process -Force -ErrorAction SilentlyContinue
            try {
                $procs | Wait-Process -Timeout 5 -ErrorAction SilentlyContinue
            }
            catch {
                # 由下方轮询复查统一判定（规避句柄提前失效或内核摘除延迟）
            }
            $waitDeadline = (Get-Date).AddSeconds(5)
            $survivors = Get-Process -Name 'qdrop-desktop' -ErrorAction SilentlyContinue
            while ($survivors -and ((Get-Date) -lt $waitDeadline)) {
                Start-Sleep -Milliseconds 200
                $survivors = Get-Process -Name 'qdrop-desktop' -ErrorAction SilentlyContinue
            }
            if ($survivors) {
                $pids = ($survivors | ForEach-Object { $_.Id }) -join ', '
                throw ("无法终止运行中的 qdrop-desktop 进程（PID: {0}），可能为高权限进程或被安全软件占用。请手动退出后重试。" -f $pids)
            }
            Write-Host '    [OK] 已释放可执行文件锁' -ForegroundColor Green
        } else {
            Write-Host '    [OK] 无运行中的 qdrop-desktop 进程' -ForegroundColor Green
        }
    } else {
        Write-Step '2/9 已指定 -KeepRunning，跳过停止进程'
    }

    # 3. 全仓类型检查
    Write-Step '3/9 执行全仓 TypeScript 类型检查'
    Invoke-Checked -FilePath 'pnpm' -Arguments @('typecheck')

    # 4. 构建 mobile-web（输出到 crates/qdrop-core/web-dist）
    Write-Step '4/9 构建手机端 H5 (@qdrop/mobile-web)'
    Invoke-Checked -FilePath 'pnpm' -Arguments @('--filter', '@qdrop/mobile-web', 'build')

    # 5. 构建 desktop 前端（非 PortableOnly 时交由 tauri build 的 beforeBuildCommand 统一执行，避免重复构建）
    if ($PortableOnly) {
        Write-Step '5/9 构建桌面端前端 (@qdrop/desktop)'
        Invoke-Checked -FilePath 'pnpm' -Arguments @('--filter', '@qdrop/desktop', 'build')
    } else {
        Write-Step '5/9 跳过独立 desktop 前端构建（将在 tauri build 中通过 beforeBuildCommand 构建一次）'
    }

    # 6. 工作区单元测试
    if (-not $SkipTests) {
        Write-Step '6/9 运行 Rust 工作区测试 (cargo test --workspace)'
        Invoke-Checked -FilePath 'cargo' -Arguments @('test', '--workspace')
    } else {
        Write-Step '6/9 已指定 -SkipTests，跳过 Rust 工作区测试'
    }

    # 7. OpenSSL / native-tls 审计
    Write-Step '7/9 审计 Cargo.lock 零 OpenSSL/native-tls 依赖'
    Test-NoOpenSsl -LockPath (Join-Path $repoRoot 'Cargo.lock')

    # 8. 构建 CLI Release
    Write-Step '8/9 构建 qdrop-cli Release 二进制'
    Invoke-Checked -FilePath 'cargo' -Arguments @('build', '--release', '-p', 'qdrop-cli')

    # 9. 构建桌面端 Release / 安装包
    $bundleDir = Join-Path $repoRoot 'target\release\bundle'
    if ($PortableOnly) {
        Write-Step '9/9 构建便携版 qdrop-desktop.exe (-PortableOnly)'
        Invoke-Checked -FilePath 'cargo' -Arguments @('build', '--release', '-p', 'qdrop-desktop')
    } else {
        Write-Step '9/9 构建桌面端 Release 与 MSI/NSIS 安装包 (tauri build)'
        if (Test-Path -LiteralPath $bundleDir) {
            Write-Host ("    清理历史 bundle 目录: {0}" -f $bundleDir) -ForegroundColor DarkGray
            Remove-Item -LiteralPath $bundleDir -Recurse -Force
        }
        Invoke-Checked -FilePath 'pnpm' -Arguments @('--filter', '@qdrop/desktop', 'tauri', 'build')
    }

    # 收集并严格校验当前版本全部必需产物
    $candidatePaths = New-Object System.Collections.Generic.List[string]
    $cliExe = Join-Path $repoRoot 'target\release\qdrop.exe'
    $desktopExe = Join-Path $repoRoot 'target\release\qdrop-desktop.exe'

    if (-not (Test-Path -LiteralPath $cliExe -PathType Leaf)) {
        throw ("缺少必需发布产物: {0}" -f $cliExe)
    }
    if (-not (Test-Path -LiteralPath $desktopExe -PathType Leaf)) {
        throw ("缺少必需发布产物: {0}" -f $desktopExe)
    }
    $candidatePaths.Add($cliExe)
    $candidatePaths.Add($desktopExe)

    if (-not $PortableOnly) {
        if (-not (Test-Path -LiteralPath $bundleDir -PathType Container)) {
            throw ("未找到安装包输出目录: {0}" -f $bundleDir)
        }
        $msiPattern = "*_${appVersion}_*.msi"
        $nsisPattern = "*_${appVersion}_*-setup.exe"
        $msiFiles = @(Get-ChildItem -Path $bundleDir -Recurse -File -Filter $msiPattern | Sort-Object FullName)
        $nsisFiles = @(Get-ChildItem -Path $bundleDir -Recurse -File -Filter $nsisPattern | Sort-Object FullName)

        if ($msiFiles.Count -eq 0) {
            throw ("未找到版本 {0} 的 MSI 安装包（匹配模式: {1}）。" -f $appVersion, $msiPattern)
        }
        if ($nsisFiles.Count -eq 0) {
            throw ("未找到版本 {0} 的 NSIS 安装包（匹配模式: {1}）。" -f $appVersion, $nsisPattern)
        }
        foreach ($bf in $msiFiles) {
            $candidatePaths.Add($bf.FullName)
        }
        foreach ($bf in $nsisFiles) {
            $candidatePaths.Add($bf.FullName)
        }
    }

    $artifacts = New-Object System.Collections.Generic.List[object]
    foreach ($p in $candidatePaths) {
        $item = Get-Item -LiteralPath $p
        $hashObj = Get-FileHash -LiteralPath $p -Algorithm SHA256
        $relPath = $p
        if ($p.StartsWith($repoRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
            $relPath = $p.Substring($repoRoot.Length).TrimStart('\', '/')
        }
        $artifacts.Add([PSCustomObject]@{
            FileName = $item.Name
            Path     = $relPath
            FullPath = $item.FullName
            SizeMB   = ('{0:N2} MB' -f ($item.Length / 1MB))
            SHA256   = $hashObj.Hash.ToLowerInvariant()
        })
    }

    Write-Step '发布产物清单'
    $artifacts | Select-Object @{Name = '产物路径'; Expression = { $_.Path } },
                               @{Name = '体积'; Expression = { $_.SizeMB } },
                               @{Name = 'SHA-256'; Expression = { $_.SHA256 } } |
        Format-Table -AutoSize -Wrap

    # 可选归集复制到 OutDir 并生成 LF 换行、UTF-8 无 BOM 的 SHA256SUMS.txt
    if (-not [string]::IsNullOrWhiteSpace($OutDir)) {
        $resolvedOut = $OutDir
        if (-not [System.IO.Path]::IsPathRooted($resolvedOut)) {
            $resolvedOut = Join-Path $repoRoot $resolvedOut
        }
        if (Test-Path -LiteralPath $resolvedOut -PathType Leaf) {
            throw ("-OutDir 指向了已有文件，请指定目录路径: {0}" -f $resolvedOut)
        }
        if (Test-Path -LiteralPath $resolvedOut -PathType Container) {
            # 清理历史版本归集文件，避免 SHA256SUMS.txt 与旧安装包混杂
            Get-ChildItem -LiteralPath $resolvedOut -File | Where-Object {
                ($_.Extension -eq '.msi') -or
                ($_.Name -like '*-setup.exe') -or
                ($_.Name -eq 'qdrop.exe') -or
                ($_.Name -eq 'qdrop-desktop.exe') -or
                ($_.Name -eq 'SHA256SUMS.txt')
            } | Remove-Item -Force
        } else {
            New-Item -ItemType Directory -Path $resolvedOut -Force | Out-Null
        }

        $sumLines = New-Object System.Collections.Generic.List[string]
        foreach ($art in $artifacts) {
            $dest = Join-Path $resolvedOut $art.FileName
            Copy-Item -LiteralPath $art.FullPath -Destination $dest -Force
            $sumLines.Add(("{0}  {1}" -f $art.SHA256, $art.FileName))
        }
        $sumFile = Join-Path $resolvedOut 'SHA256SUMS.txt'
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        $lfContent = ($sumLines -join "`n") + "`n"
        [System.IO.File]::WriteAllText($sumFile, $lfContent, $utf8NoBom)
        Write-Host ("    [OK] 已归集 {0} 个产物及 SHA256SUMS.txt（UTF-8 无 BOM + LF）到: {1}" -f $artifacts.Count, $resolvedOut) -ForegroundColor Green
    }

    $totalWatch.Stop()
    Write-Host ''
    Write-Host ("全部完成！总耗时: {0:mm\:ss\.fff}" -f $totalWatch.Elapsed) -ForegroundColor Green
}
finally {
    Pop-Location
}
