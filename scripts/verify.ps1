<#
.SYNOPSIS
    QDrop 一键全链路质检、安全审计与真进程 E2E 门禁（兼容 Windows PowerShell 5.1）
.PARAMETER Clippy
    额外执行 cargo clippy --workspace。
.PARAMETER E2E
    额外启动真实 qdrop.exe 进程，完成核心 HTTP/鉴权/文本/协作冲突冒烟测试。
.PARAMETER ForceCargoRun
    在 -E2E 模式下强制使用 cargo run 从源码启动，忽略已存在的 target\release\qdrop.exe。
.PARAMETER SkipBuild
    跳过 mobile-web 与 desktop 前端构建步骤。
#>
[CmdletBinding()]
param(
    [switch]$Clippy,
    [switch]$E2E,
    [switch]$ForceCargoRun,
    [switch]$SkipBuild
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
        throw ("Cargo.lock 检测到 OpenSSL/native-tls 相关依赖，门禁失败:`n{0}" -f $details)
    }
    Write-Host '    [OK] Cargo.lock 零 OpenSSL/native-tls 依赖' -ForegroundColor Green
}

function Get-FreeTcpPort {
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Any, 0)
    $listener.Start()
    try {
        return ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
    }
    finally {
        $listener.Stop()
    }
}

function Read-TextShared {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return ''
    }
    try {
        $fs = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
            try {
                return $sr.ReadToEnd()
            }
            finally {
                $sr.Dispose()
            }
        }
        finally {
            $fs.Dispose()
        }
    }
    catch {
        return ''
    }
}

function Get-LogTail {
    param(
        [string]$Path,
        [int]$Lines = 30
    )
    $text = Read-TextShared -Path $Path
    if ([string]::IsNullOrEmpty($text)) {
        return '（空）'
    }
    $allLines = $text -split "\r?\n"
    if ($allLines.Count -gt $Lines) {
        $allLines = $allLines[($allLines.Count - $Lines)..($allLines.Count - 1)]
    }
    return ($allLines -join "`n")
}

function Invoke-HttpRaw {
    param(
        [Parameter(Mandatory = $true)][string]$Method,
        [Parameter(Mandatory = $true)][string]$Uri,
        [string]$JsonBody = '',
        [int]$TimeoutSec = 10
    )
    $req = [System.Net.HttpWebRequest]::Create($Uri)
    $req.Method = $Method
    $req.Timeout = $TimeoutSec * 1000
    $req.ReadWriteTimeout = $TimeoutSec * 1000
    $req.AllowAutoRedirect = $false

    if (-not [string]::IsNullOrEmpty($JsonBody)) {
        $req.ContentType = 'application/json; charset=utf-8'
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($JsonBody)
        $req.ContentLength = $bytes.Length
        $reqStream = $req.GetRequestStream()
        try {
            $reqStream.Write($bytes, 0, $bytes.Length)
        }
        finally {
            $reqStream.Dispose()
        }
    }

    $resp = $null
    try {
        $resp = [System.Net.HttpWebResponse]$req.GetResponse()
        $status = [int]$resp.StatusCode
    }
    catch [System.Net.WebException] {
        if ($null -ne $_.Exception.Response) {
            $resp = [System.Net.HttpWebResponse]$_.Exception.Response
            $status = [int]$resp.StatusCode
        } else {
            throw ("HTTP 请求失败 ({0} {1}): {2}。提示：若使用 LAN/虚拟网卡地址被防火墙或 VPN 拦截回环，请检查本机网络策略。" -f $Method, $Uri, $_.Exception.Message)
        }
    }

    $body = ''
    if ($null -ne $resp) {
        try {
            $stream = $resp.GetResponseStream()
            if ($null -ne $stream) {
                $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
                try {
                    $body = $reader.ReadToEnd()
                }
                finally {
                    $reader.Dispose()
                }
            }
        }
        finally {
            $resp.Dispose()
        }
    }

    return [PSCustomObject]@{
        StatusCode = $status
        Body       = $body
    }
}

function Stop-ProcessTree {
    param([int]$ProcessId)
    # 先递归终止全部子进程，防止父进程早退时残留孤儿 qdrop.exe
    try {
        $children = Get-CimInstance -ClassName Win32_Process -Filter ("ParentProcessId = {0}" -f $ProcessId) -ErrorAction SilentlyContinue
        foreach ($child in $children) {
            Stop-ProcessTree -ProcessId ([int]$child.ProcessId)
        }
    }
    catch {
        # 忽略已退出子进程查询失败
    }
    try {
        $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
        if ($p) {
            Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
    catch {
        # 忽略已退出进程
    }
}

function Assert-Equal {
    param(
        [Parameter(Mandatory = $true)]$Actual,
        [Parameter(Mandatory = $true)]$Expected,
        [Parameter(Mandatory = $true)][string]$Label,
        [string]$Body = ''
    )
    if ($Actual -ne $Expected) {
        $msg = "断言失败 [{0}]: 期望={1}, 实际={2}" -f $Label, $Expected, $Actual
        if (-not [string]::IsNullOrWhiteSpace($Body)) {
            $snippet = if ($Body.Length -gt 200) { $Body.Substring(0, 200) + '...' } else { $Body }
            $msg = "{0} | 响应体摘要: {1}" -f $msg, $snippet
        }
        throw $msg
    }
}

function Invoke-E2ESmoke {
    param(
        [string]$Root,
        [switch]$ForceCargo
    )
    $releaseExe = Join-Path $Root 'target\release\qdrop.exe'
    $useCargoRun = $ForceCargo.IsPresent -or (-not (Test-Path -LiteralPath $releaseExe -PathType Leaf))
    $port = Get-FreeTcpPort
    $tempDir = Join-Path $env:TEMP ("qdrop-e2e-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

    $stdoutLog = Join-Path $tempDir 'stdout.log'
    $stderrLog = Join-Path $tempDir 'stderr.log'
    $proc = $null

    try {
        if ($useCargoRun) {
            if ($ForceCargo.IsPresent) {
                Write-Host ("    已指定 -ForceCargoRun，改用 cargo run 从源码启动（端口 {0}）..." -f $port) -ForegroundColor Yellow
            } else {
                Write-Host ("    未找到 target\release\qdrop.exe，改用 cargo run（端口 {0}）..." -f $port) -ForegroundColor Yellow
            }
            $proc = Start-Process -FilePath 'cargo' `
                -ArgumentList @('run', '-p', 'qdrop-cli', '--', 'serve', '--port', "$port") `
                -WorkingDirectory $Root `
                -RedirectStandardOutput $stdoutLog `
                -RedirectStandardError $stderrLog `
                -NoNewWindow -PassThru
            # PS 5.1 需预先访问 Handle，避免进程早退后 ExitCode 为空
            $null = $proc.Handle
            $waitSec = 90
        } else {
            $exeInfo = Get-Item -LiteralPath $releaseExe
            Write-Host ("    复用发布二进制: {0}（编译时间: {1:yyyy-MM-dd HH:mm:ss}）" -f $releaseExe, $exeInfo.LastWriteTime) -ForegroundColor DarkGray
            Write-Host '    提示: 如需强制从当前源码启动，请附加 -ForceCargoRun。' -ForegroundColor DarkGray
            Write-Host ("    启动真实进程: {0} serve --port {1}" -f $releaseExe, $port) -ForegroundColor DarkGray
            $proc = Start-Process -FilePath $releaseExe `
                -ArgumentList @('serve', '--port', "$port") `
                -WorkingDirectory $tempDir `
                -RedirectStandardOutput $stdoutLog `
                -RedirectStandardError $stderrLog `
                -NoNewWindow -PassThru
            $null = $proc.Handle
            $waitSec = 20
        }

        $serverUrl = ''
        $qrUrl = ''
        $deadline = (Get-Date).AddSeconds($waitSec)
        while ((Get-Date) -lt $deadline) {
            if ($proc.HasExited) {
                $errTail = Get-LogTail -Path $stderrLog -Lines 30
                $outTail = Get-LogTail -Path $stdoutLog -Lines 30
                throw ("qdrop 进程意外退出（退出码 {0}）`n--- stderr (尾部30行) ---`n{1}`n--- stdout (尾部30行) ---`n{2}" -f $proc.ExitCode, $errTail, $outTail)
            }
            $outText = Read-TextShared -Path $stdoutLog
            if (-not [string]::IsNullOrEmpty($outText)) {
                if ($outText -match '(?m)^服务地址:\s*(\S+)\s*$') {
                    $serverUrl = $Matches[1].Trim().TrimEnd('/')
                }
                if ($outText -match '(?m)^扫码链接:\s*(\S+)\s*$') {
                    $qrUrl = $Matches[1].Trim()
                }
                if ((-not [string]::IsNullOrEmpty($serverUrl)) -and (-not [string]::IsNullOrEmpty($qrUrl))) {
                    break
                }
            }
            Start-Sleep -Milliseconds 200
        }

        if ([string]::IsNullOrEmpty($serverUrl) -or [string]::IsNullOrEmpty($qrUrl)) {
            $outTail = Get-LogTail -Path $stdoutLog -Lines 30
            $errTail = Get-LogTail -Path $stderrLog -Lines 30
            Write-Host '--- E2E stdout (尾部30行) ---' -ForegroundColor Yellow
            Write-Host $outTail -ForegroundColor DarkGray
            Write-Host '--- E2E stderr (尾部30行) ---' -ForegroundColor Yellow
            Write-Host $errTail -ForegroundColor DarkGray
            throw ("等待 qdrop 服务启动超时（{0}s）。" -f $waitSec)
        }

        $token = ''
        if ($qrUrl -match '[?&]t=([^&\s]+)') {
            $token = $Matches[1]
        } else {
            throw ("无法从扫码链接提取 token: {0}" -f $qrUrl)
        }

        # 确认健康检查可达
        $health = Invoke-HttpRaw -Method 'GET' -Uri ("{0}/api/health" -f $serverUrl)
        Assert-Equal -Actual $health.StatusCode -Expected 200 -Label 'GET /api/health 状态码' -Body $health.Body
        $healthJson = $health.Body | ConvertFrom-Json
        if (-not $healthJson.ok) { throw 'GET /api/health 返回 ok != true' }
        Write-Host ("    [OK] /api/health -> 200 (v{0})" -f $healthJson.version) -ForegroundColor Green

        # 无 Token 访问应 401
        $unauth = Invoke-HttpRaw -Method 'GET' -Uri ("{0}/api/session" -f $serverUrl)
        Assert-Equal -Actual $unauth.StatusCode -Expected 401 -Label '无 Token GET /api/session' -Body $unauth.Body
        Write-Host '    [OK] 无 Token /api/session -> 401' -ForegroundColor Green

        # 带 Token 访问 /api/session 应 200
        $sess = Invoke-HttpRaw -Method 'GET' -Uri ("{0}/api/session?t={1}" -f $serverUrl, $token)
        Assert-Equal -Actual $sess.StatusCode -Expected 200 -Label '带 Token GET /api/session' -Body $sess.Body
        $sessJson = $sess.Body | ConvertFrom-Json
        if ([string]::IsNullOrWhiteSpace([string]$sessJson.roomId)) {
            throw '/api/session 缺少 roomId'
        }
        Write-Host ("    [OK] 带 Token /api/session -> 200 (roomId={0})" -f $sessJson.roomId) -ForegroundColor Green

        # 内嵌 HTML 校验
        $index = Invoke-HttpRaw -Method 'GET' -Uri ("{0}/" -f $serverUrl)
        Assert-Equal -Actual $index.StatusCode -Expected 200 -Label 'GET / 内嵌 HTML' -Body $index.Body
        if ($index.Body -notmatch '(?i)<!doctype html>' -or $index.Body -notmatch '(?i)qdrop') {
            throw 'GET / 返回内容不是预期的 QDrop 内嵌 HTML'
        }
        Write-Host '    [OK] GET / 内嵌 HTML 校验通过' -ForegroundColor Green

        # 发送与读取文本条目
        $marker = 'qdrop-e2e-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
        $textPayload = (@{
            content = "E2E smoke test $marker"
            title   = 'E2E 冒烟测试'
        } | ConvertTo-Json -Compress)
        $created = Invoke-HttpRaw -Method 'POST' -Uri ("{0}/api/items/text?t={1}" -f $serverUrl, $token) -JsonBody $textPayload
        if ($created.StatusCode -ne 200 -and $created.StatusCode -ne 201) {
            throw ("POST /api/items/text 失败: HTTP {0} {1}" -f $created.StatusCode, $created.Body)
        }
        $createdJson = $created.Body | ConvertFrom-Json
        $itemId = [string]$createdJson.id
        if ([string]::IsNullOrWhiteSpace($itemId)) {
            throw 'POST /api/items/text 未返回条目 id'
        }

        $items = Invoke-HttpRaw -Method 'GET' -Uri ("{0}/api/items?t={1}" -f $serverUrl, $token)
        Assert-Equal -Actual $items.StatusCode -Expected 200 -Label 'GET /api/items' -Body $items.Body
        $itemsJson = $items.Body | ConvertFrom-Json
        $found = $false
        foreach ($it in $itemsJson) {
            if ([string]$it.id -eq $itemId) {
                $found = $true
                break
            }
        }
        if (-not $found) {
            throw ("GET /api/items 未找到刚创建的条目 {0}" -f $itemId)
        }
        Write-Host ("    [OK] /api/items/text 发送与回读 -> {0} ({1})" -f $created.StatusCode, $itemId) -ForegroundColor Green

        # 删除临时测试条目，保持房间整洁
        $del = Invoke-HttpRaw -Method 'DELETE' -Uri ("{0}/api/items/{1}?t={2}" -f $serverUrl, $itemId, $token)
        Assert-Equal -Actual $del.StatusCode -Expected 200 -Label 'DELETE /api/items/{id}' -Body $del.Body

        # 协作文档乐观锁 409 冲突检测
        $collabGet = Invoke-HttpRaw -Method 'GET' -Uri ("{0}/api/collab?t={1}" -f $serverUrl, $token)
        Assert-Equal -Actual $collabGet.StatusCode -Expected 200 -Label 'GET /api/collab' -Body $collabGet.Body
        $collabJson = $collabGet.Body | ConvertFrom-Json
        $v0 = [int64]$collabJson.version

        $putOkPayload = (@{
            content     = "e2e-collab-$marker"
            baseVersion = $v0
            clientId    = 'verify-ps1'
            deviceName  = 'verify-e2e'
        } | ConvertTo-Json -Compress)
        $putOk = Invoke-HttpRaw -Method 'PUT' -Uri ("{0}/api/collab?t={1}" -f $serverUrl, $token) -JsonBody $putOkPayload
        Assert-Equal -Actual $putOk.StatusCode -Expected 200 -Label 'PUT /api/collab 正常更新' -Body $putOk.Body
        $v1 = [int64](($putOk.Body | ConvertFrom-Json).version)
        if ($v1 -le $v0) {
            throw ("协作版本号未递增: v0={0}, v1={1}" -f $v0, $v1)
        }

        $putConflictPayload = (@{
            content     = 'stale-write-should-conflict'
            baseVersion = $v0
            clientId    = 'verify-ps1-stale'
            deviceName  = 'verify-e2e'
        } | ConvertTo-Json -Compress)
        $putConflict = Invoke-HttpRaw -Method 'PUT' -Uri ("{0}/api/collab?t={1}" -f $serverUrl, $token) -JsonBody $putConflictPayload
        Assert-Equal -Actual $putConflict.StatusCode -Expected 409 -Label 'PUT /api/collab 过期版本冲突' -Body $putConflict.Body
        Write-Host ("    [OK] /api/collab 乐观锁冲突检测 -> 200 (v{0}->v{1}) / stale 409" -f $v0, $v1) -ForegroundColor Green
    }
    finally {
        # 无论父进程是否已退出，都尝试清理其子进程树，防止 cargo run 早退遗留孤儿 qdrop.exe
        if ($null -ne $proc) {
            Stop-ProcessTree -ProcessId $proc.Id
            try { $proc.WaitForExit(3000) | Out-Null } catch { }
        }
        if (Test-Path -LiteralPath $tempDir) {
            try { Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
}

Push-Location $repoRoot
try {
    Write-Host '=================================================' -ForegroundColor DarkCyan
    Write-Host '  QDrop 全链路质检与安全门禁 (verify.ps1)' -ForegroundColor White
    Write-Host '=================================================' -ForegroundColor DarkCyan

    Write-Step 'TypeScript 类型检查 (pnpm typecheck)'
    Invoke-Checked -FilePath 'pnpm' -Arguments @('typecheck')

    if (-not $SkipBuild) {
        Write-Step '构建 @qdrop/mobile-web 与 @qdrop/desktop'
        Invoke-Checked -FilePath 'pnpm' -Arguments @('--filter', '@qdrop/mobile-web', 'build')
        Invoke-Checked -FilePath 'pnpm' -Arguments @('--filter', '@qdrop/desktop', 'build')
    } else {
        Write-Step '已指定 -SkipBuild，跳过前端构建'
    }

    Write-Step 'Rust 工作区单元测试 (cargo test --workspace)'
    Invoke-Checked -FilePath 'cargo' -Arguments @('test', '--workspace')

    if ($Clippy) {
        Write-Step 'Rust 静态检查 (cargo clippy --workspace)'
        Invoke-Checked -FilePath 'cargo' -Arguments @('clippy', '--workspace')
    }

    Write-Step '审计 Cargo.lock 零 OpenSSL/native-tls 依赖'
    Test-NoOpenSsl -LockPath (Join-Path $repoRoot 'Cargo.lock')

    Write-Step '校验内嵌前端产物与全套品牌图标'
    $requiredAssets = @(
        'crates\qdrop-core\web-dist\index.html',
        'crates\qdrop-core\web-dist\manifest.webmanifest',
        'crates\qdrop-core\web-dist\icons\icon-192.png',
        'crates\qdrop-core\web-dist\icons\icon-512.png',
        'crates\qdrop-core\web-dist\icons\apple-touch-icon.png',
        'apps\desktop\src-tauri\icons\32x32.png',
        'apps\desktop\src-tauri\icons\128x128.png',
        'apps\desktop\src-tauri\icons\128x128@2x.png',
        'apps\desktop\src-tauri\icons\icon.png',
        'apps\desktop\src-tauri\icons\icon.ico',
        'apps\desktop\public\qdrop-icon.png',
        'packages\mobile-web\public\icons\icon-192.png',
        'packages\mobile-web\public\icons\icon-512.png',
        'packages\mobile-web\public\icons\apple-touch-icon.png'
    )
    $missing = New-Object System.Collections.Generic.List[string]
    foreach ($rel in $requiredAssets) {
        $full = Join-Path $repoRoot $rel
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
            $missing.Add($rel)
        }
    }
    if ($missing.Count -gt 0) {
        $hint = ''
        if ($missing -contains 'crates\qdrop-core\web-dist\index.html') {
            $hint = "`n提示: 缺少内嵌前端 index.html，请去掉 -SkipBuild 参数或先执行 pnpm build:mobile。"
        }
        throw ("缺少关键构建产物或图标资源:`n  - {0}{1}" -f ($missing -join "`n  - "), $hint)
    }
    Write-Host ("    [OK] {0} 项 web-dist 与图标资源完整存在" -f $requiredAssets.Count) -ForegroundColor Green

    if ($E2E) {
        Write-Step '执行真进程 E2E 冒烟测试'
        Invoke-E2ESmoke -Root $repoRoot -ForceCargo:$ForceCargoRun
    }

    $totalWatch.Stop()
    Write-Host ''
    Write-Host ("全部门禁通过！总耗时: {0:mm\:ss\.fff}" -f $totalWatch.Elapsed) -ForegroundColor Green
}
finally {
    Pop-Location
}
