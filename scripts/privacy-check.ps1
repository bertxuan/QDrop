<#
.SYNOPSIS
    QDrop 开源发版前安全与隐私快检脚本（兼容 Windows PowerShell 5.1）
.DESCRIPTION
    优先通过 git ls-files --cached --others --exclude-standard 枚举会被纳入 Git 的文件；
    若当前目录无 .git 或 git 不可用，则优雅降级为安全目录遍历（跳过常见构建缓存目录）。
    检测内容包括：高危密钥特征、本机用户名路径泄露（动态读取 $env:USERNAME）、
    敏感文件名误入追踪，以及超过 2 MB 的非预期超大文件预警。
    命中任何高危内容或敏感文件时仅打印文件名、行号与脱敏摘要，并返回退出码 1。
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$maxWarnBytes = [long](2 * 1024 * 1024)
$selfRelPath = 'scripts/privacy-check.ps1'

$sensitiveExactNames = @(
    'security.json',
    'settings.json',
    'watchers.json',
    '.env'
)

$sensitiveNamePattern = '(?i)^(\.env\..+|.+\.(db|db-wal|pem|key|p12|pfx))$'

$binaryExtensions = @(
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.icns',
    '.zip', '.tar', '.gz', '.7z', '.rar',
    '.exe', '.dll', '.so', '.dylib', '.lib', '.a', '.pdb', '.msi', '.dmg', '.apk', '.hap', '.ipa',
    '.pdf', '.wasm', '.ttf', '.otf', '.woff', '.woff2',
    '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.wav', '.flac'
)

$secretRules = @(
    @{
        Name    = '私钥块头'
        Pattern = 'BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY'
    },
    @{
        Name    = 'GitHub Personal Token (ghp_)'
        Pattern = 'ghp_[A-Za-z0-9]{20,}'
    },
    @{
        Name    = 'GitHub OAuth Token (gho_)'
        Pattern = 'gho_[A-Za-z0-9]{20,}'
    },
    @{
        Name    = 'GitHub Fine-Grained Token (github_pat_)'
        Pattern = 'github_pat_[A-Za-z0-9_]{20,}'
    },
    @{
        Name    = 'API Secret Key (sk-)'
        Pattern = 'sk-[A-Za-z0-9]{20,}'
    },
    @{
        Name    = 'Google API Key (AIza)'
        Pattern = 'AIza[0-9A-Za-z_-]{30,}'
    },
    @{
        Name    = 'AWS Access Key (AKIA)'
        Pattern = 'AKIA[0-9A-Z]{16}'
    }
)

function Protect-SecretPreview {
    param(
        [string]$RuleName,
        [string]$MatchedValue
    )
    if ($RuleName -eq '私钥块头') {
        return ('[{0}，长度 {1}，已脱敏]' -f $RuleName, $MatchedValue.Length)
    }
    if ($MatchedValue.Length -le 8) {
        return '**** (已脱敏)'
    }
    return ('{0}***{1} (长度 {2}，已脱敏)' -f $MatchedValue.Substring(0, 4), $MatchedValue.Substring($MatchedValue.Length - 2), $MatchedValue.Length)
}

function Get-RepoFiles {
    param([string]$RootPath)

    $gitDir = Join-Path $RootPath '.git'
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ((Test-Path -LiteralPath $gitDir) -and ($null -ne $gitCmd)) {
        $prevLocation = Get-Location
        $prevPref = $ErrorActionPreference
        $prevOutputEncoding = [Console]::OutputEncoding
        try {
            Set-Location -LiteralPath $RootPath
            $ErrorActionPreference = 'Continue'
            [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
            $gitLines = @(git -c core.quotepath=false ls-files --cached --others --exclude-standard 2>$null)
            $gitExit = $LASTEXITCODE
        }
        finally {
            [Console]::OutputEncoding = $prevOutputEncoding
            $ErrorActionPreference = $prevPref
            Set-Location -LiteralPath $prevLocation
        }

        if ($gitExit -eq 0) {
            $result = New-Object System.Collections.Generic.List[string]
            foreach ($line in $gitLines) {
                $trimmed = [string]$line
                if (-not [string]::IsNullOrWhiteSpace($trimmed)) {
                    $result.Add($trimmed.Replace('\', '/'))
                }
            }
            return [PSCustomObject]@{
                Source = 'git ls-files'
                Files  = $result
            }
        }
    }

    # 无 .git 或 git 不可用时，优雅降级为安全目录遍历
    $skipDirs = @('.git', 'node_modules', 'target', 'dist', 'web-dist', 'release-out', '.pnpm-store')
    $fallbackList = New-Object System.Collections.Generic.List[string]
    $rootFull = [System.IO.Path]::GetFullPath($RootPath).TrimEnd('\')
    $stack = New-Object System.Collections.Generic.Stack[string]
    $stack.Push($rootFull)

    while ($stack.Count -gt 0) {
        $currentDir = $stack.Pop()
        $entries = Get-ChildItem -LiteralPath $currentDir -Force -ErrorAction SilentlyContinue
        foreach ($entry in $entries) {
            if ($entry.PSIsContainer) {
                if ($skipDirs -contains $entry.Name) {
                    continue
                }
                $stack.Push($entry.FullName)
            } else {
                $rel = $entry.FullName.Substring($rootFull.Length + 1).Replace('\', '/')
                $fallbackList.Add($rel)
            }
        }
    }

    $fallbackList.Sort([System.StringComparer]::OrdinalIgnoreCase)
    return [PSCustomObject]@{
        Source = '安全目录遍历（无 .git 降级）'
        Files  = $fallbackList
    }
}

function Test-IsBinaryContent {
    param(
        [string]$FilePath,
        [byte[]]$Bytes
    )
    $ext = [System.IO.Path]::GetExtension($FilePath).ToLowerInvariant()
    if ($binaryExtensions -contains $ext) {
        return $true
    }
    $checkLen = [Math]::Min($Bytes.Length, 8192)
    for ($i = 0; $i -lt $checkLen; $i++) {
        if ($Bytes[$i] -eq 0) {
            return $true
        }
    }
    return $false
}

$currentUser = $env:USERNAME
$userPathRegex = $null
if (-not [string]::IsNullOrWhiteSpace($currentUser)) {
    $escapedUser = [regex]::Escape($currentUser)
    $userPathPattern = '(?i)(?<![A-Za-z0-9_])Users[\\/]+{0}(?=[\\/]|$|\s|"|''|`|\)|,)' -f $escapedUser
    $userPathRegex = New-Object System.Text.RegularExpressions.Regex($userPathPattern)
}

$enumResult = Get-RepoFiles -RootPath $repoRoot
$fileList = $enumResult.Files

Write-Host ("正在执行隐私与安全快检（来源：{0}）..." -f $enumResult.Source) -ForegroundColor Cyan

$sensitiveHits = New-Object System.Collections.Generic.List[object]
$secretHits = New-Object System.Collections.Generic.List[object]
$userPathHits = New-Object System.Collections.Generic.List[object]
$largeFileWarnings = New-Object System.Collections.Generic.List[object]
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$scannedCount = 0

foreach ($relPath in $fileList) {
    $fullPath = Join-Path $repoRoot ($relPath.Replace('/', '\'))
    if (-not (Test-Path -LiteralPath $fullPath -PathType Leaf)) {
        continue
    }

    $scannedCount++
    $item = Get-Item -LiteralPath $fullPath
    $fileName = $item.Name
    $fileNameLower = $fileName.ToLowerInvariant()

    # 1. 敏感文件名检测
    if (($sensitiveExactNames -contains $fileNameLower) -or ($fileName -match $sensitiveNamePattern)) {
        $sensitiveHits.Add([PSCustomObject]@{
            File   = $relPath
            Reason = '命中敏感文件名规则'
        })
    }

    # 2. 超大文件预警（> 2 MB）
    if ($item.Length -gt $maxWarnBytes) {
        $largeFileWarnings.Add([PSCustomObject]@{
            File   = $relPath
            SizeMB = ('{0:N2} MB' -f ($item.Length / 1MB))
        })
    }

    # 3. 文本内容扫描（跳过二进制文件）
    $bytes = [System.IO.File]::ReadAllBytes($fullPath)
    if (Test-IsBinaryContent -FilePath $fullPath -Bytes $bytes) {
        continue
    }

    $text = $utf8NoBom.GetString($bytes)
    $lines = $text -split '\r?\n'
    $isSelf = $relPath.Equals($selfRelPath, [System.StringComparison]::OrdinalIgnoreCase)

    for ($idx = 0; $idx -lt $lines.Length; $idx++) {
        $line = $lines[$idx]
        $lineNo = $idx + 1

        # 3a. 高危密钥特征检测
        foreach ($rule in $secretRules) {
            $m = [regex]::Match($line, $rule.Pattern)
            if ($m.Success) {
                $secretHits.Add([PSCustomObject]@{
                    File    = $relPath
                    Line    = $lineNo
                    Rule    = $rule.Name
                    Summary = (Protect-SecretPreview -RuleName $rule.Name -MatchedValue $m.Value)
                })
            }
        }

        # 3b. 本机用户名路径泄露检测（忽略 scripts/privacy-check.ps1 自身规则字符串）
        if ((-not $isSelf) -and ($null -ne $userPathRegex)) {
            $um = $userPathRegex.Match($line)
            if ($um.Success) {
                $masked = [regex]::Replace(
                    $um.Value,
                    [regex]::Escape($currentUser),
                    '<USER>',
                    [System.Text.RegularExpressions.RegexOptions]::IgnoreCase
                )
                $userPathHits.Add([PSCustomObject]@{
                    File    = $relPath
                    Line    = $lineNo
                    Summary = ("本机用户路径泄露: {0} (已脱敏)" -f $masked)
                })
            }
        }
    }
}

Write-Host ''

if ($largeFileWarnings.Count -gt 0) {
    Write-Host ("[警告] 发现 {0} 个超过 2 MB 的文件（请确认是否预期纳入仓库）：" -f $largeFileWarnings.Count) -ForegroundColor Yellow
    foreach ($lw in $largeFileWarnings) {
        Write-Host ("  - {0} ({1})" -f $lw.File, $lw.SizeMB) -ForegroundColor Yellow
    }
    Write-Host ''
}

$totalCritical = $sensitiveHits.Count + $secretHits.Count + $userPathHits.Count
if ($totalCritical -gt 0) {
    if ($sensitiveHits.Count -gt 0) {
        Write-Host ("[失败] 发现 {0} 个敏感文件名误入追踪：" -f $sensitiveHits.Count) -ForegroundColor Red
        foreach ($hit in $sensitiveHits) {
            Write-Host ("  - {0} ({1})" -f $hit.File, $hit.Reason) -ForegroundColor Red
        }
        Write-Host ''
    }

    if ($secretHits.Count -gt 0) {
        Write-Host ("[失败] 发现 {0} 处高危密钥特征：" -f $secretHits.Count) -ForegroundColor Red
        foreach ($hit in $secretHits) {
            Write-Host ("  - {0}:{1} [{2}] {3}" -f $hit.File, $hit.Line, $hit.Rule, $hit.Summary) -ForegroundColor Red
        }
        Write-Host ''
    }

    if ($userPathHits.Count -gt 0) {
        Write-Host ("[失败] 发现 {0} 处本机用户名路径泄露：" -f $userPathHits.Count) -ForegroundColor Red
        foreach ($hit in $userPathHits) {
            Write-Host ("  - {0}:{1} {2}" -f $hit.File, $hit.Line, $hit.Summary) -ForegroundColor Red
        }
        Write-Host ''
    }

    Write-Host ("隐私与安全快检未通过：已扫描 {0} 个文件，发现 {1} 项高危/敏感问题。" -f $scannedCount, $totalCritical) -ForegroundColor Red
    exit 1
}

Write-Host ("[OK] 隐私与安全快检通过：已扫描 {0} 个文件，0 个高危密钥、0 个本机用户路径泄露、0 个敏感文件。" -f $scannedCount) -ForegroundColor Green
exit 0
