<#
.SYNOPSIS
    QDrop 开始菜单与桌面快捷方式管理脚本（兼容 Windows PowerShell 5.1）
.PARAMETER ExePath
    指定目标 qdrop-desktop.exe 文件路径；默认按 release -> 用户安装 -> 全机安装顺序探测。
.PARAMETER Desktop
    同步创建/更新（或在 -Uninstall 时同步删除）桌面快捷方式。
.PARAMETER Uninstall
    移除已创建的 QDrop 开始菜单快捷方式；如需同时移除桌面快捷方式，请显式传入 -Desktop。
#>
[CmdletBinding()]
param(
    [string]$ExePath = '',
    [switch]$Desktop,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$startMenuDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
$startMenuLnk = Join-Path $startMenuDir 'QDrop.lnk'
$desktopDir = [Environment]::GetFolderPath('Desktop')
$desktopLnk = Join-Path $desktopDir 'QDrop.lnk'
$iconIco = Join-Path $repoRoot 'apps\desktop\src-tauri\icons\icon.ico'

function Update-ShellIconCache {
    $ie4uinit = Join-Path $env:WINDIR 'System32\ie4uinit.exe'
    if (Test-Path -LiteralPath $ie4uinit -PathType Leaf) {
        try {
            & $ie4uinit -show | Out-Null
            Write-Host '[OK] 已通知 Explorer 刷新图标缓存 (ie4uinit.exe -show)' -ForegroundColor DarkGray
        }
        catch {
            # 图标缓存刷新失败不阻断主流程
        }
    }
}

if ($Uninstall) {
    $removedAny = $false
    $targets = @($startMenuLnk)
    if ($Desktop) {
        $targets += $desktopLnk
    }
    foreach ($lnk in $targets) {
        if (Test-Path -LiteralPath $lnk -PathType Leaf) {
            Remove-Item -LiteralPath $lnk -Force
            Write-Host ("[OK] 已删除快捷方式: {0}" -f $lnk) -ForegroundColor Green
            $removedAny = $true
        } else {
            Write-Host ("[跳过] 未找到快捷方式: {0}" -f $lnk) -ForegroundColor DarkGray
        }
    }
    if ((-not $Desktop) -and (Test-Path -LiteralPath $desktopLnk -PathType Leaf)) {
        Write-Host ("[提示] 保留桌面快捷方式（如需一并卸载请附加 -Desktop）: {0}" -f $desktopLnk) -ForegroundColor Yellow
    }
    if (-not $removedAny) {
        Write-Host '当前没有可移除的 QDrop 快捷方式。' -ForegroundColor Yellow
    }
    Update-ShellIconCache
    exit 0
}

# 自动定位可执行文件
$resolvedExe = $ExePath
if ([string]::IsNullOrWhiteSpace($resolvedExe)) {
    $defaultReleaseExe = Join-Path $repoRoot 'target\release\qdrop-desktop.exe'
    $userInstalledExe = Join-Path $env:LOCALAPPDATA 'QDrop\qdrop-desktop.exe'
    $programFilesDir = if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) { $env:ProgramFiles } else { 'C:\Program Files' }
    $machineInstalledExe = Join-Path $programFilesDir 'QDrop\qdrop-desktop.exe'
    $probeList = @($defaultReleaseExe, $userInstalledExe, $machineInstalledExe)

    foreach ($cand in $probeList) {
        if (Test-Path -LiteralPath $cand -PathType Leaf) {
            $resolvedExe = $cand
            break
        }
    }
    if ([string]::IsNullOrWhiteSpace($resolvedExe)) {
        throw ("未找到 qdrop-desktop.exe（已检查: {0}），请先构建或通过 -ExePath 指定。" -f ($probeList -join ' ; '))
    }
} else {
    if (-not (Test-Path -LiteralPath $resolvedExe -PathType Leaf)) {
        throw ("指定的 ExePath 不存在或不是文件: {0}" -f $resolvedExe)
    }
    $resolvedExe = (Resolve-Path -LiteralPath $resolvedExe).Path
}

$workDir = Split-Path -Parent $resolvedExe
# 优先使用 exe 自身内嵌图标，避免移动或删除仓库后快捷方式图标失联
$iconLocation = if (Test-Path -LiteralPath $resolvedExe -PathType Leaf) {
    "$resolvedExe,0"
} elseif (Test-Path -LiteralPath $iconIco -PathType Leaf) {
    "$iconIco,0"
} else {
    "$resolvedExe,0"
}

$ws = New-Object -ComObject WScript.Shell
try {
    function Set-QDropShortcut {
        param([string]$ShortcutPath)
        $parent = Split-Path -Parent $ShortcutPath
        if (-not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        $sc = $ws.CreateShortcut($ShortcutPath)
        try {
            $sc.TargetPath = $resolvedExe
            $sc.WorkingDirectory = $workDir
            $sc.Description = 'QDrop 局域网极速快传'
            $sc.IconLocation = $iconLocation
            $sc.Save()
        }
        finally {
            [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($sc)
        }
        Write-Host ("[OK] 已更新快捷方式: {0}" -f $ShortcutPath) -ForegroundColor Green
        Write-Host ("     目标: {0}" -f $resolvedExe) -ForegroundColor DarkGray
        Write-Host ("     图标: {0}" -f $iconLocation) -ForegroundColor DarkGray
    }

    Set-QDropShortcut -ShortcutPath $startMenuLnk
    if ($Desktop) {
        Set-QDropShortcut -ShortcutPath $desktopLnk
    }
}
finally {
    [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ws)
}

Update-ShellIconCache
