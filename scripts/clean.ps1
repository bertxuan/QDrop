<#
.SYNOPSIS
    QDrop 安全清理构建缓存脚本（兼容 Windows PowerShell 5.1）
.DESCRIPTION
    默认仅清理前端 dist 与 web-dist（保留 web-dist 目录及说明占位文件）。
    传入 -DebugOnly 时仅清理 target\debug\ 释放编译缓存（不动 target\release\，
    因此不触发快捷方式指向保护，并输出 MB/GB 空间统计）。
    传入 -Cargo 或 -All 准备清理 target/ 前，会检测开始菜单/桌面/任务栏固定 QDrop.lnk
    是否指向 target\release\ 下的二进制文件，防止误删导致快捷方式失效。
.PARAMETER DebugOnly
    仅清理 Cargo debug 编译缓存目录 target\debug\，不动 target\release\ 与前端产物。
.PARAMETER Cargo
    同时清理 Cargo 构建目录 target\。
.PARAMETER All
    清理前端产物、target\ 以及默认归集目录 release-out\。
.PARAMETER Force
    跳过快捷方式指向保护，强制清理 target\。
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch]$DebugOnly,
    [switch]$All,
    [switch]$Cargo,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$cleanCargo = $Cargo -or $All
$desktopDist = Join-Path $repoRoot 'apps\desktop\dist'
$webDist = Join-Path $repoRoot 'crates\qdrop-core\web-dist'
$targetDir = Join-Path $repoRoot 'target'
$targetDebugDir = Join-Path $targetDir 'debug'
$releaseOutDir = Join-Path $repoRoot 'release-out'

function Format-ByteSize {
    param([long]$Bytes)
    if ($Bytes -ge 1GB) {
        return ('{0:N2} GB' -f ($Bytes / 1GB))
    }
    return ('{0:N2} MB' -f ($Bytes / 1MB))
}

function Get-DirectoryStats {
    param([string]$DirPath)
    if (-not (Test-Path -LiteralPath $DirPath -PathType Container)) {
        return [PSCustomObject]@{
            Bytes = [long]0
            Files = 0
        }
    }
    [long]$totalBytes = 0
    [int]$fileCount = 0
    Get-ChildItem -LiteralPath $DirPath -Recurse -Force -File -ErrorAction SilentlyContinue | ForEach-Object {
        $totalBytes += [long]$_.Length
        $fileCount++
    }
    return [PSCustomObject]@{
        Bytes = $totalBytes
        Files = $fileCount
    }
}

if ($DebugOnly) {
    if ($Cargo -or $All) {
        Write-Host '[错误] -DebugOnly 不能与 -Cargo 或 -All 同时使用，请单独执行。' -ForegroundColor Red
        exit 1
    }

    if (-not (Test-Path -LiteralPath $targetDebugDir -PathType Container)) {
        Write-Host ("[跳过] 不存在: {0}" -f $targetDebugDir) -ForegroundColor DarkGray
        Write-Host '释放空间统计: 0.00 MB（0 个文件）' -ForegroundColor Cyan
        Write-Host ''
        Write-Host '清理流程完成。' -ForegroundColor Green
        exit 0
    }

    $stats = Get-DirectoryStats -DirPath $targetDebugDir
    $sizeText = Format-ByteSize -Bytes $stats.Bytes

    if ($PSCmdlet.ShouldProcess($targetDebugDir, ("删除 Cargo debug 编译缓存（预计释放 {0}，共 {1} 个文件）" -f $sizeText, $stats.Files))) {
        Remove-Item -LiteralPath $targetDebugDir -Recurse -Force
        Write-Host ("[OK] 已清理: {0}" -f $targetDebugDir) -ForegroundColor Green
        Write-Host ("实际释放空间: {0}（{1} 个文件）" -f $sizeText, $stats.Files) -ForegroundColor Cyan
    } else {
        Write-Host ("[预览] 将清理: {0}" -f $targetDebugDir) -ForegroundColor Yellow
        Write-Host ("预计可释放空间: {0}（{1} 个文件）" -f $sizeText, $stats.Files) -ForegroundColor Cyan
    }

    Write-Host ''
    Write-Host '清理流程完成。' -ForegroundColor Green
    exit 0
}

function Get-ShortcutInfo {
    param([string]$ShortcutPath)
    if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) {
        return [PSCustomObject]@{
            Exists = $false
            Ok     = $false
            Target = ''
            Error  = ''
        }
    }
    $ws = $null
    $sc = $null
    try {
        $ws = New-Object -ComObject WScript.Shell
        $sc = $ws.CreateShortcut($ShortcutPath)
        return [PSCustomObject]@{
            Exists = $true
            Ok     = $true
            Target = [string]$sc.TargetPath
            Error  = ''
        }
    }
    catch {
        return [PSCustomObject]@{
            Exists = $true
            Ok     = $false
            Target = ''
            Error  = $_.Exception.Message
        }
    }
    finally {
        if ($null -ne $sc) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($sc) }
        if ($null -ne $ws) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ws) }
    }
}

# 快捷方式保护检测（涵盖开始菜单、桌面、任务栏固定目录）
if ($cleanCargo -and (Test-Path -LiteralPath $targetDir) -and (-not $Force)) {
    $startMenuLnk = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\QDrop.lnk'
    $desktopLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'QDrop.lnk'
    $taskbarLnk = Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\QDrop.lnk'
    $targetPrefix = [System.IO.Path]::GetFullPath($targetDir).TrimEnd('\') + '\'
    $hitShortcuts = New-Object System.Collections.Generic.List[string]
    $brokenShortcuts = New-Object System.Collections.Generic.List[string]

    foreach ($lnk in @($startMenuLnk, $desktopLnk, $taskbarLnk)) {
        $info = Get-ShortcutInfo -ShortcutPath $lnk
        if (-not $info.Exists) { continue }
        if (-not $info.Ok) {
            $brokenShortcuts.Add(("{0} (解析失败: {1})" -f $lnk, $info.Error))
            continue
        }
        if (-not [string]::IsNullOrWhiteSpace($info.Target)) {
            $normalizedTarget = ''
            try {
                $normalizedTarget = [System.IO.Path]::GetFullPath($info.Target)
            }
            catch {
                $brokenShortcuts.Add(("{0} (目标路径无效: {1})" -f $lnk, $info.Target))
                continue
            }
            if ($normalizedTarget.StartsWith($targetPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                $hitShortcuts.Add(("{0} -> {1}" -f $lnk, $normalizedTarget))
            }
        }
    }

    if ($brokenShortcuts.Count -gt 0) {
        Write-Host ''
        Write-Host '[警告] 检测到无法解析的 QDrop 快捷方式（请人工确认其指向）：' -ForegroundColor Yellow
        foreach ($broken in $brokenShortcuts) {
            Write-Host ("  - {0}" -f $broken) -ForegroundColor Yellow
        }
    }

    if ($hitShortcuts.Count -gt 0) {
        Write-Host ''
        Write-Host '[警告] 已中止清理 target\，检测到快捷方式正指向该目录下的二进制文件：' -ForegroundColor Yellow
        foreach ($hit in $hitShortcuts) {
            Write-Host ("  - {0}" -f $hit) -ForegroundColor Yellow
        }
        Write-Host '直接删除会导致固定在开始菜单/桌面/任务栏的 QDrop 快捷方式失灵。' -ForegroundColor Yellow
        Write-Host '建议：先安装 MSI/NSIS 安装包并更新快捷方式，或确认无误后附加 -Force 执行。' -ForegroundColor Cyan
        exit 1
    }
}

# 清理桌面端 dist
if (Test-Path -LiteralPath $desktopDist) {
    if ($PSCmdlet.ShouldProcess($desktopDist, '删除桌面端构建产物')) {
        Remove-Item -LiteralPath $desktopDist -Recurse -Force
        Write-Host ("[OK] 已清理: {0}" -f $desktopDist) -ForegroundColor Green
    }
} else {
    Write-Host ("[跳过] 不存在: {0}" -f $desktopDist) -ForegroundColor DarkGray
}

# 清理 web-dist 并保留目录与说明占位
if (Test-Path -LiteralPath $webDist) {
    if ($PSCmdlet.ShouldProcess($webDist, '清空 web-dist 并保留占位说明')) {
        Get-ChildItem -LiteralPath $webDist -Force | ForEach-Object {
            Remove-Item -LiteralPath $_.FullName -Recurse -Force
        }
        $placeholder = Join-Path $webDist 'README.txt'
        $note = '此目录为 @qdrop/mobile-web 构建输出目录，请执行 pnpm build:mobile 重新生成。'
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($placeholder, $note, $utf8NoBom)
        Write-Host ("[OK] 已清空 web-dist 并写入占位说明: {0}" -f $placeholder) -ForegroundColor Green
        Write-Host '[提示] web-dist 已清空；后续编译桌面端或运行 verify.ps1 -SkipBuild 前，请先执行 pnpm build:mobile 重新生成内嵌前端。' -ForegroundColor Yellow
    }
} else {
    if ($PSCmdlet.ShouldProcess($webDist, '创建 web-dist 目录及占位说明')) {
        New-Item -ItemType Directory -Path $webDist -Force | Out-Null
        $placeholder = Join-Path $webDist 'README.txt'
        $note = '此目录为 @qdrop/mobile-web 构建输出目录，请执行 pnpm build:mobile 重新生成。'
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($placeholder, $note, $utf8NoBom)
        Write-Host ("[OK] 已创建 web-dist 占位说明: {0}" -f $placeholder) -ForegroundColor Green
    }
}

# 清理 Cargo target/
if ($cleanCargo) {
    if (Test-Path -LiteralPath $targetDir) {
        if ($PSCmdlet.ShouldProcess($targetDir, '删除 Cargo 构建缓存目录 target/')) {
            Remove-Item -LiteralPath $targetDir -Recurse -Force
            Write-Host ("[OK] 已清理: {0}" -f $targetDir) -ForegroundColor Green
        }
    } else {
        Write-Host ("[跳过] 不存在: {0}" -f $targetDir) -ForegroundColor DarkGray
    }
}

# -All 额外清理默认归集目录 release-out/
if ($All) {
    if (Test-Path -LiteralPath $releaseOutDir) {
        if ($PSCmdlet.ShouldProcess($releaseOutDir, '删除归集输出目录 release-out/')) {
            Remove-Item -LiteralPath $releaseOutDir -Recurse -Force
            Write-Host ("[OK] 已清理: {0}" -f $releaseOutDir) -ForegroundColor Green
        }
    } else {
        Write-Host ("[跳过] 不存在: {0}" -f $releaseOutDir) -ForegroundColor DarkGray
    }
}

Write-Host ''
Write-Host '清理流程完成。' -ForegroundColor Green
