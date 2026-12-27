<#
.SYNOPSIS
    QDrop 一键本地开发联调启动脚本（兼容 Windows PowerShell 5.1）
.PARAMETER Mode
    启动模式：desktop（默认）、mobile、cli。
.PARAMETER Port
    cli 模式下监听端口（默认 8080，与 mobile-web Vite 代理保持一致）。
#>
[CmdletBinding()]
param(
    [ValidateSet('desktop', 'mobile', 'cli')]
    [string]$Mode = 'desktop',
    [ValidateRange(1, 65535)]
    [int]$Port = 8080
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

if (($Mode -ne 'cli') -and $PSBoundParameters.ContainsKey('Port')) {
    Write-Host ("    [提示] -Port {0} 仅在 -Mode cli 下生效，当前模式 '{1}' 将忽略该参数。" -f $Port, $Mode) -ForegroundColor Yellow
}

Push-Location $repoRoot
try {
    switch ($Mode) {
        'desktop' {
            $webIndex = Join-Path $repoRoot 'crates\qdrop-core\web-dist\index.html'
            if (-not (Test-Path -LiteralPath $webIndex)) {
                Write-Host '==> 未检测到 crates/qdrop-core/web-dist/index.html，先构建 @qdrop/mobile-web...' -ForegroundColor Yellow
                Invoke-Checked -FilePath 'pnpm' -Arguments @('--filter', '@qdrop/mobile-web', 'build')
            }
            Write-Host '==> 启动桌面端 Tauri 开发模式...' -ForegroundColor Cyan
            Invoke-Checked -FilePath 'pnpm' -Arguments @('--filter', '@qdrop/desktop', 'tauri', 'dev')
        }
        'mobile' {
            Write-Host '==> 启动手机端 H5 开发服务器 (@qdrop/mobile-web)...' -ForegroundColor Cyan
            Write-Host '    提示: 如需真实联调后端接口，请另开终端执行 .\scripts\dev.ps1 -Mode cli（默认端口 8080）' -ForegroundColor Yellow
            Invoke-Checked -FilePath 'pnpm' -Arguments @('--filter', '@qdrop/mobile-web', 'dev')
        }
        'cli' {
            Write-Host ("==> 启动 QDrop CLI 常驻服务（端口 {0}）..." -f $Port) -ForegroundColor Cyan
            Invoke-Checked -FilePath 'cargo' -Arguments @('run', '-p', 'qdrop-cli', '--', 'serve', '--port', "$Port")
        }
    }
}
finally {
    Pop-Location
}
