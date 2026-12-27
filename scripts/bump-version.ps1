<#
.SYNOPSIS
    QDrop 一键全仓同步版本号脚本（兼容 Windows PowerShell 5.1）
.DESCRIPTION
    基于 Cargo.toml [workspace.package] 的当前版本，精准同步全仓所有版本声明文件，
    保留原文件编码（含 BOM 状态）与换行风格（CRLF / LF）。
    默认在落盘后执行 cargo metadata --format-version 1 轻量刷新 Cargo.lock，
    绝不触发 cargo check 或产生 target\debug 缓存。
.PARAMETER Version
    目标 SemVer 版本号（必传，如 1.0.2 或 1.1.0-beta.1）。
.PARAMETER DryRun
    仅预览将变更的文件与行内容，不修改任何文件，也不刷新 Cargo.lock。
.PARAMETER NoLockSync
    跳过 cargo metadata 刷新 Cargo.lock 步骤。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$')]
    [string]$Version,

    [switch]$DryRun,

    [switch]$NoLockSync
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
if ((Test-Path -LiteralPath $cargoBin) -and ($env:Path -notlike "*$cargoBin*")) {
    $env:Path = "$cargoBin;$env:Path"
}

function Read-FilePreserveFormat {
    param([string]$FilePath)
    $bytes = [System.IO.File]::ReadAllBytes($FilePath)
    $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    if ($hasBom) {
        $text = $utf8NoBom.GetString($bytes, 3, $bytes.Length - 3)
    } else {
        $text = $utf8NoBom.GetString($bytes)
    }
    return [PSCustomObject]@{
        Text   = $text
        HasBom = $hasBom
    }
}

function Write-FilePreserveFormat {
    param(
        [string]$FilePath,
        [string]$Text,
        [bool]$HasBom
    )
    $encoding = New-Object System.Text.UTF8Encoding($HasBom)
    [System.IO.File]::WriteAllText($FilePath, $Text, $encoding)
}

function Get-LineNumber {
    param(
        [string]$Text,
        [int]$Index
    )
    $lineNum = 1
    for ($i = 0; $i -lt $Index; $i++) {
        if ($Text[$i] -eq [char]10) {
            $lineNum++
        }
    }
    return $lineNum
}

function Get-FullLine {
    param(
        [string]$Text,
        [int]$Index
    )
    $start = $Index
    while ($start -gt 0 -and $Text[$start - 1] -ne [char]10) {
        $start--
    }
    $end = $Index
    while ($end -lt $Text.Length -and $Text[$end] -ne [char]10 -and $Text[$end] -ne [char]13) {
        $end++
    }
    return $Text.Substring($start, $end - $start)
}

function Apply-RuleMatches {
    param(
        [string]$Text,
        [string]$Pattern,
        [string]$NewVersion,
        [int]$MaxMatches = 0
    )
    $regex = New-Object System.Text.RegularExpressions.Regex($Pattern)
    $matches = $regex.Matches($Text)
    $diffs = New-Object System.Collections.Generic.List[object]

    if ($matches.Count -eq 0) {
        return [PSCustomObject]@{
            Text         = $Text
            MatchedCount = 0
            ChangedCount = 0
            Diffs        = $diffs
        }
    }

    $sb = New-Object System.Text.StringBuilder
    $cursor = 0
    $matchedCount = 0
    $changedCount = 0

    foreach ($m in $matches) {
        if ($MaxMatches -gt 0 -and $matchedCount -ge $MaxMatches) {
            break
        }
        $matchedCount++
        $prefix = $m.Groups[1].Value
        $oldVer = $m.Groups[2].Value
        $suffix = $m.Groups[3].Value

        $null = $sb.Append($Text.Substring($cursor, $m.Index - $cursor))
        if ($oldVer -ne $NewVersion) {
            $replacement = $prefix + $NewVersion + $suffix
            $null = $sb.Append($replacement)
            $changedCount++

            $verPos = $m.Groups[2].Index
            $lineNo = Get-LineNumber -Text $Text -Index $verPos
            $beforeLine = Get-FullLine -Text $Text -Index $verPos
            $lineStart = $Text.LastIndexOf([char]10, $verPos) + 1
            $localVerPos = $verPos - $lineStart
            $afterLine = $beforeLine.Substring(0, $localVerPos) + $NewVersion + $beforeLine.Substring($localVerPos + $oldVer.Length)

            $diffs.Add([PSCustomObject]@{
                Line   = $lineNo
                Before = $beforeLine
                After  = $afterLine
            })
        } else {
            $null = $sb.Append($m.Value)
        }
        $cursor = $m.Index + $m.Length
    }

    $null = $sb.Append($Text.Substring($cursor))

    return [PSCustomObject]@{
        Text         = $sb.ToString()
        MatchedCount = $matchedCount
        ChangedCount = $changedCount
        Diffs        = $diffs
    }
}

# 从 Cargo.toml 读取当前工作区版本作为基准
$cargoTomlPath = Join-Path $repoRoot 'Cargo.toml'
if (-not (Test-Path -LiteralPath $cargoTomlPath -PathType Leaf)) {
    Write-Host ("[错误] 未找到根 Cargo.toml: {0}" -f $cargoTomlPath) -ForegroundColor Red
    exit 1
}

$cargoData = Read-FilePreserveFormat -FilePath $cargoTomlPath
$wsRegex = New-Object System.Text.RegularExpressions.Regex('(?ms)(\[workspace\.package\][^\[]*?^\s*version\s*=\s*")([^"]+)(")')
$wsMatch = $wsRegex.Match($cargoData.Text)
if (-not $wsMatch.Success) {
    Write-Host '[错误] 未在 Cargo.toml 的 [workspace.package] 中定位到 version 字段。' -ForegroundColor Red
    exit 1
}

$currentVersion = $wsMatch.Groups[2].Value
$escapedCurrent = [System.Text.RegularExpressions.Regex]::Escape($currentVersion)
$semVerCore = '\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?'

if ($DryRun) {
    Write-Host ("[DryRun] 预览版本同步: {0} -> {1}" -f $currentVersion, $Version) -ForegroundColor Cyan
} else {
    Write-Host ("开始同步版本: {0} -> {1}" -f $currentVersion, $Version) -ForegroundColor Cyan
}
Write-Host ''

$targets = @(
    @{
        RelPath  = 'Cargo.toml'
        Optional = $false
        Rules    = @(
            @{
                Name       = 'workspace.package version'
                Pattern    = '(?ms)(\[workspace\.package\][^\[]*?^\s*version\s*=\s*")([^"]+)(")'
                MaxMatches = 1
            }
        )
    },
    @{
        RelPath  = 'package.json'
        Optional = $false
        Rules    = @(
            @{
                Name       = 'root package version'
                Pattern    = '(?m)^(\s{2}"version"\s*:\s*")([^"]+)(")'
                MaxMatches = 1
            }
        )
    },
    @{
        RelPath  = 'apps/desktop/package.json'
        Optional = $false
        Rules    = @(
            @{
                Name       = 'desktop package version'
                Pattern    = '(?m)^(\s{2}"version"\s*:\s*")([^"]+)(")'
                MaxMatches = 1
            }
        )
    },
    @{
        RelPath  = 'packages/mobile-web/package.json'
        Optional = $false
        Rules    = @(
            @{
                Name       = 'mobile-web package version'
                Pattern    = '(?m)^(\s{2}"version"\s*:\s*")([^"]+)(")'
                MaxMatches = 1
            }
        )
    },
    @{
        RelPath  = 'packages/shared-types/package.json'
        Optional = $false
        Rules    = @(
            @{
                Name       = 'shared-types package version'
                Pattern    = '(?m)^(\s{2}"version"\s*:\s*")([^"]+)(")'
                MaxMatches = 1
            }
        )
    },
    @{
        RelPath  = 'apps/desktop/src-tauri/tauri.conf.json'
        Optional = $false
        Rules    = @(
            @{
                Name       = 'tauri config version'
                Pattern    = '(?m)^(\s{2}"version"\s*:\s*")([^"]+)(")'
                MaxMatches = 1
            }
        )
    },
    @{
        RelPath  = 'crates/qdrop-core/src/discovery.rs'
        Optional = $false
        Rules    = @(
            @{
                Name       = 'mDNS fallback version'
                Pattern    = '(\.get_property_val_str\("version"\)\s*\.unwrap_or\(")([^"]+)("\))'
                MaxMatches = 1
            }
        )
    },
    @{
        RelPath  = 'apps/desktop/src/api/mockData.ts'
        Optional = $false
        Rules    = @(
            @{
                Name       = 'mockData version fields'
                Pattern    = "(?m)^(\s*version\s*:\s*')($semVerCore)(')"
                MaxMatches = 0
            }
        )
    },
    @{
        RelPath  = 'README.md'
        Optional = $true
        Rules    = @(
            @{
                Name       = 'README current version badge/note'
                Pattern    = "(当前版本为\s*\*\*v)($semVerCore)(\*\*)"
                MaxMatches = 0
            }
        )
    },
    @{
        RelPath  = 'docs/PROTOCOL.md'
        Optional = $true
        Rules    = @(
            @{
                Name       = 'PROTOCOL header version'
                Pattern    = "(?m)^(\s*>\s*\*\*版本\*\*[：:]\s*v)($semVerCore)()"
                MaxMatches = 0
            },
            @{
                Name       = 'PROTOCOL health response version'
                Pattern    = "(?m)^(\s*`"version`"\s*:\s*`")($semVerCore)(`")"
                MaxMatches = 0
            }
        )
    },
    @{
        RelPath  = 'docs/DESIGN_SYSTEM.md'
        Optional = $true
        SkipNote = ("未匹配当前应用版本 v{0}（若为独立设计规范版本则保持不变）" -f $currentVersion)
        Rules    = @(
            @{
                Name       = 'DESIGN_SYSTEM header version (only if matching app version)'
                Pattern    = "(?m)^(\s*>\s*\*\*版本\*\*[：:]\s*v)($escapedCurrent)()"
                MaxMatches = 0
            }
        )
    }
)

$totalFilesChanged = 0
$totalReplacements = 0
$hasError = $false

foreach ($target in $targets) {
    $relPath = $target.RelPath
    $fullPath = Join-Path $repoRoot ($relPath.Replace('/', '\'))

    if (-not (Test-Path -LiteralPath $fullPath -PathType Leaf)) {
        if ($target.Optional) {
            Write-Host ("[跳过] 可选文件不存在: {0}" -f $relPath) -ForegroundColor DarkGray
            continue
        }
        Write-Host ("[错误] 必需文件不存在: {0}" -f $relPath) -ForegroundColor Red
        $hasError = $true
        continue
    }

    $fileData = Read-FilePreserveFormat -FilePath $fullPath
    $workingText = $fileData.Text
    $fileMatched = 0
    $fileChanged = 0
    $fileDiffs = New-Object System.Collections.Generic.List[object]

    foreach ($rule in $target.Rules) {
        $res = Apply-RuleMatches -Text $workingText -Pattern $rule.Pattern -NewVersion $Version -MaxMatches $rule.MaxMatches
        $workingText = $res.Text
        $fileMatched += $res.MatchedCount
        $fileChanged += $res.ChangedCount
        foreach ($d in $res.Diffs) {
            $fileDiffs.Add($d)
        }
    }

    if ($fileMatched -eq 0) {
        if ($target.Optional) {
            $note = if ($target.ContainsKey('SkipNote')) { $target.SkipNote } else { '未发现匹配的版本标注' }
            Write-Host ("[跳过] {0}: {1}" -f $relPath, $note) -ForegroundColor DarkGray
        } else {
            Write-Host ("[错误] {0}: 未匹配到预期版本字段，请检查文件结构。" -f $relPath) -ForegroundColor Red
            $hasError = $true
        }
        continue
    }

    if ($fileChanged -eq 0) {
        Write-Host ("[无变更] {0}（已为 {1}）" -f $relPath, $Version) -ForegroundColor DarkGray
        continue
    }

    $totalFilesChanged++
    $totalReplacements += $fileChanged

    if ($DryRun) {
        Write-Host ("[将修改] {0}（{1} 处）" -f $relPath, $fileChanged) -ForegroundColor Yellow
    } else {
        Write-FilePreserveFormat -FilePath $fullPath -Text $workingText -HasBom $fileData.HasBom
        Write-Host ("[已更新] {0}（{1} 处）" -f $relPath, $fileChanged) -ForegroundColor Green
    }

    foreach ($d in $fileDiffs) {
        Write-Host ("  L{0} - {1}" -f $d.Line, $d.Before) -ForegroundColor DarkRed
        Write-Host ("  L{0} + {1}" -f $d.Line, $d.After) -ForegroundColor DarkGreen
    }
}

if ($hasError) {
    Write-Host ''
    Write-Host '[失败] 存在缺失文件或未匹配规则，请人工检查。' -ForegroundColor Red
    exit 1
}

Write-Host ''
if ($DryRun) {
    Write-Host ("[DryRun 完成] 预计修改 {0} 个文件，共 {1} 处（未写入任何文件，已跳过 Cargo.lock 刷新）。" -f $totalFilesChanged, $totalReplacements) -ForegroundColor Cyan
    exit 0
}

Write-Host ("版本文件同步完成：共更新 {0} 个文件，{1} 处。" -f $totalFilesChanged, $totalReplacements) -ForegroundColor Green

if ($NoLockSync) {
    Write-Host '[跳过] 已指定 -NoLockSync，未刷新 Cargo.lock。' -ForegroundColor DarkGray
    exit 0
}

$cargoCmd = Get-Command cargo -ErrorAction SilentlyContinue
if ($null -eq $cargoCmd) {
    Write-Host '[警告] 未在 PATH 中找到 cargo，无法自动刷新 Cargo.lock。' -ForegroundColor Yellow
    exit 0
}

Write-Host '正在通过 cargo metadata --format-version 1 轻量刷新 Cargo.lock ...' -ForegroundColor Cyan
$prevLocation = Get-Location
$prevPref = $ErrorActionPreference
try {
    Set-Location -LiteralPath $repoRoot
    $ErrorActionPreference = 'Continue'
    cargo metadata --format-version 1 > $null
    $metaExit = $LASTEXITCODE
}
finally {
    $ErrorActionPreference = $prevPref
    Set-Location -LiteralPath $prevLocation
}

if ($metaExit -ne 0) {
    Write-Host ("[错误] cargo metadata 刷新 Cargo.lock 失败（退出码 {0}）。" -f $metaExit) -ForegroundColor Red
    exit 1
}

Write-Host '[OK] Cargo.lock 已轻量刷新（未触发 cargo check / 未生成 target\debug）。' -ForegroundColor Green
exit 0
