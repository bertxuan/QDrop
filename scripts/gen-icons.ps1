<#
.SYNOPSIS
    QDrop 一键品牌图标透明圆角抠图与全套生成脚本（兼容 Windows PowerShell 5.1）
.PARAMETER Source
    源图标文件路径（支持 PNG/JPG/WEBP 等 Pillow 可读格式）。
.PARAMETER SkipBuild
    跳过自动重编 mobile-web 与 desktop 同步新图标。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Source,
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$pyScript = Join-Path $PSScriptRoot 'gen_icons.py'

if (-not (Test-Path -LiteralPath $pyScript -PathType Leaf)) {
    throw ("未找到配套脚本: {0}" -f $pyScript)
}
if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) {
    throw ("源图标文件不存在: {0}" -f $Source)
}
$resolvedSource = (Resolve-Path -LiteralPath $Source).Path

function Add-PythonCandidate {
    param(
        [System.Collections.Generic.List[object]]$List,
        [System.Collections.Generic.HashSet[string]]$Seen,
        [string]$Exe,
        [string[]]$PrefixArgs = @()
    )
    if ([string]::IsNullOrWhiteSpace($Exe)) { return }
    $key = ("{0}|{1}" -f $Exe.ToLowerInvariant(), ($PrefixArgs -join ' '))
    if ($Seen.Add($key)) {
        $List.Add([PSCustomObject]@{
            Exe        = $Exe
            PrefixArgs = $PrefixArgs
        })
    }
}

function Find-PillowPython {
    $candidates = New-Object System.Collections.Generic.List[object]
    $seen = New-Object System.Collections.Generic.HashSet[string]

    # 1. 当前激活的虚拟环境
    if (-not [string]::IsNullOrWhiteSpace($env:VIRTUAL_ENV)) {
        Add-PythonCandidate -List $candidates -Seen $seen -Exe (Join-Path $env:VIRTUAL_ENV 'Scripts\python.exe')
        Add-PythonCandidate -List $candidates -Seen $seen -Exe (Join-Path $env:VIRTUAL_ENV 'bin\python')
    }

    # 2. 仓库内 .venv / venv
    Add-PythonCandidate -List $candidates -Seen $seen -Exe (Join-Path $repoRoot '.venv\Scripts\python.exe')
    Add-PythonCandidate -List $candidates -Seen $seen -Exe (Join-Path $repoRoot 'venv\Scripts\python.exe')

    # 3. 仓库同级周边目录中的虚拟环境（不硬编码个人绝对路径）
    $parentDir = Split-Path -Parent $repoRoot
    if ((-not [string]::IsNullOrWhiteSpace($parentDir)) -and (Test-Path -LiteralPath $parentDir -PathType Container)) {
        $siblingVenvs = Get-ChildItem -LiteralPath $parentDir -Directory -ErrorAction SilentlyContinue
        foreach ($dir in $siblingVenvs) {
            Add-PythonCandidate -List $candidates -Seen $seen -Exe (Join-Path $dir.FullName '.venv\Scripts\python.exe')
            Add-PythonCandidate -List $candidates -Seen $seen -Exe (Join-Path $dir.FullName 'venv\Scripts\python.exe')
        }
    }

    # 4. 系统启动器 py -3 与 python
    Add-PythonCandidate -List $candidates -Seen $seen -Exe 'py' -PrefixArgs @('-3')
    Add-PythonCandidate -List $candidates -Seen $seen -Exe 'python'

    foreach ($cand in $candidates) {
        $exe = [string]$cand.Exe
        $prefix = @($cand.PrefixArgs)
        if ($exe -match '[\\/]') {
            if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { continue }
        } else {
            $cmd = Get-Command $exe -ErrorAction SilentlyContinue
            if (-not $cmd) { continue }
        }

        $prevErrorAction = $ErrorActionPreference
        $global:LASTEXITCODE = 0
        $probeOutput = $null
        try {
            # PS 5.1 下即使 2>$null，Python 输出 DeprecationWarning/UserWarning 到 stderr 也会在 Stop 模式下触发 NativeCommandError
            $ErrorActionPreference = 'Continue'
            $probeArgs = @()
            $probeArgs += $prefix
            $probeArgs += @('-c', 'import PIL, sys; print(sys.executable)')
            $probeOutput = & $exe @probeArgs 2>$null
            $exitCode = $global:LASTEXITCODE
        }
        catch {
            continue
        }
        finally {
            $ErrorActionPreference = $prevErrorAction
        }

        $probeText = ($probeOutput | Out-String).Trim()
        if (($null -ne $exitCode) -and ($exitCode -eq 0) -and (-not [string]::IsNullOrWhiteSpace($probeText))) {
            return $cand
        }
    }
    return $null
}

function Invoke-Checked {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    Write-Host ("    $ {0} {1}" -f $FilePath, ($Arguments -join ' ')) -ForegroundColor DarkGray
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
        throw ("命令执行失败（退出码 {0}）: {1} {2}" -f $exitCode, $FilePath, ($Arguments -join ' '))
    }
}

Push-Location $repoRoot
try {
    Write-Host '==> 探测安装 Pillow 的 Python 环境...' -ForegroundColor Cyan
    $pythonCand = Find-PillowPython
    if (-not $pythonCand) {
        throw '未找到安装 Pillow (PIL) 的 Python 环境，请先执行: python -m pip install pillow'
    }
    $pyDisplay = if (@($pythonCand.PrefixArgs).Count -gt 0) {
        "{0} {1}" -f $pythonCand.Exe, ($pythonCand.PrefixArgs -join ' ')
    } else {
        $pythonCand.Exe
    }
    Write-Host ("    [OK] 使用 Python: {0}" -f $pyDisplay) -ForegroundColor Green

    # 规避磁盘根目录（如 F:\）尾随反斜杠触发 PS 5.1 / MSVCRT 引号转义问题
    $safeRepoRoot = if ($repoRoot -match '^[A-Za-z]:\\$') {
        "$repoRoot."
    } else {
        $repoRoot.TrimEnd('\', '/')
    }

    Write-Host '==> 正在执行透明圆角抠图与多尺寸图标生成...' -ForegroundColor Cyan
    $pyArgs = @()
    $pyArgs += @($pythonCand.PrefixArgs)
    $pyArgs += @($pyScript, '--source', $resolvedSource, '--repo-root', $safeRepoRoot)
    Invoke-Checked -FilePath $pythonCand.Exe -Arguments $pyArgs

    if (-not $SkipBuild) {
        Write-Host ''
        Write-Host '==> 正在重编 @qdrop/mobile-web 与 @qdrop/desktop 同步新图标...' -ForegroundColor Cyan
        Invoke-Checked -FilePath 'pnpm' -Arguments @('--filter', '@qdrop/mobile-web', 'build')
        Invoke-Checked -FilePath 'pnpm' -Arguments @('--filter', '@qdrop/desktop', 'build')
    } else {
        Write-Host ''
        Write-Host '==> 已指定 -SkipBuild，跳过前端重编。' -ForegroundColor Yellow
    }

    Write-Host ''
    Write-Host '图标生成流程完成！' -ForegroundColor Green
}
finally {
    Pop-Location
}
