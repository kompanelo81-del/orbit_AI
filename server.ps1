param(
    [int]$Port = 8080
)

$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$EnvPath = Join-Path $RootDir ".env"
$DataDir = Join-Path $RootDir "data"
$DbPath = Join-Path $DataDir "users.json"

if (-not (Test-Path $DataDir)) {
    New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
}
if (-not (Test-Path $DbPath)) {
    Set-Content -Path $DbPath -Value '{"users":[]}' -Encoding UTF8
}

function Read-BotUsernameFromEnv {
    if (-not (Test-Path $EnvPath)) { return "" }
    foreach ($rawLine in (Get-Content -Path $EnvPath -Encoding UTF8)) {
        $line = $rawLine.Trim()
        if ($line -match '^TELEGRAM_BOT_USERNAME\s*=\s*(.+)$') {
            return $Matches[1].Trim().Trim('"').Trim("'").TrimStart('@')
        }
    }
    return ""
}

function Invoke-WithDbLock([scriptblock]$Action) {
    $mutex = New-Object System.Threading.Mutex($false, "Local\OrbitGPT_UsersDb_Mutex")
    $acquired = $false
    try {
        $acquired = $mutex.WaitOne(5000)
        if (-not $acquired) {
            throw "Не удалось получить блокировку базы данных."
        }
        return & $Action
    } finally {
        if ($acquired) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

function Read-DbUnlocked {
    $raw = Get-Content -Path $DbPath -Raw -Encoding UTF8
    if ([string]::IsNullOrWhiteSpace($raw)) {
        return @{ users = @() }
    }
    $parsed = $raw | ConvertFrom-Json
    $list = @()
    if ($null -ne $parsed.users) {
        $list = @($parsed.users)
    }
    return @{ users = $list }
}

function Write-DbUnlocked($db) {
    $json = $db | ConvertTo-Json -Depth 10
    $tmpPath = "$DbPath.tmp"
    [System.IO.File]::WriteAllText($tmpPath, $json, [System.Text.UTF8Encoding]::new($false))
    Move-Item -Path $tmpPath -Destination $DbPath -Force
}

function Get-Sha256($text) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
        $hash = $sha.ComputeHash($bytes)
        return ([System.BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function New-OneTimeToken($existingUsers) {
    $letters = "ABCDEFGHJKLMNPQRSTUVWXYZ"
    $digits = "0123456789"
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $usedTokens = @{}
        foreach ($u in $existingUsers) {
            if ($null -ne $u.token) {
                $usedTokens[$u.token.ToUpperInvariant()] = $true
            }
        }
        for ($attempt = 0; $attempt -lt 500; $attempt++) {
            $buf = New-Object byte[] 4
            $rng.GetBytes($buf)
            $l1 = $letters[$buf[0] % $letters.Length]
            $l2 = $letters[$buf[1] % $letters.Length]
            $d1 = $digits[$buf[2] % $digits.Length]
            $d2 = $digits[$buf[3] % $digits.Length]
            $token = "$l1$l2$d1$d2"
            if (-not $usedTokens.ContainsKey($token)) {
                return $token
            }
        }
        throw "Не удалось сгенерировать уникальный токен."
    } finally {
        $rng.Dispose()
    }
}

function Get-StatusText([int]$code) {
    switch ($code) {
        200 { return "OK" }
        201 { return "Created" }
        400 { return "Bad Request" }
        401 { return "Unauthorized" }
        404 { return "Not Found" }
        409 { return "Conflict" }
        default { return "Internal Server Error" }
    }
}

function Get-MimeType($filePath) {
    switch ([System.IO.Path]::GetExtension($filePath).ToLowerInvariant()) {
        ".html" { return "text/html; charset=utf-8" }
        ".css"  { return "text/css; charset=utf-8" }
        ".js"   { return "application/javascript; charset=utf-8" }
        ".json" { return "application/json; charset=utf-8" }
        ".svg"  { return "image/svg+xml" }
        ".png"  { return "image/png" }
        ".ico"  { return "image/x-icon" }
        default { return "application/octet-stream" }
    }
}

function Send-HttpBytes($stream, [int]$statusCode, [string]$contentType, [byte[]]$bodyBytes) {
    $statusText = Get-StatusText $statusCode
    $headerText = "HTTP/1.1 $statusCode $statusText`r`n" +
                  "Content-Type: $contentType`r`n" +
                  "Content-Length: $($bodyBytes.Length)`r`n" +
                  "Cache-Control: no-store`r`n" +
                  "Connection: close`r`n`r`n"
    $headerBytes = [System.Text.Encoding]::ASCII.GetBytes($headerText)
    $stream.Write($headerBytes, 0, $headerBytes.Length)
    if ($bodyBytes.Length -gt 0) {
        $stream.Write($bodyBytes, 0, $bodyBytes.Length)
    }
    $stream.Flush()
}

function Send-Json($stream, [int]$statusCode, $payload) {
    $json = $payload | ConvertTo-Json -Depth 10 -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    Send-HttpBytes $stream $statusCode "application/json; charset=utf-8" $bytes
}

function Parse-QueryString([string]$query) {
    $map = @{}
    if ([string]::IsNullOrWhiteSpace($query)) { return $map }
    foreach ($pair in $query.Split('&')) {
        if ([string]::IsNullOrWhiteSpace($pair)) { continue }
        $kv = $pair.Split('=', 2)
        $k = [System.Uri]::UnescapeDataString($kv[0].Replace('+', ' '))
        $v = if ($kv.Length -gt 1) { [System.Uri]::UnescapeDataString($kv[1].Replace('+', ' ')) } else { "" }
        $map[$k] = $v
    }
    return $map
}

function Read-HttpRequest($stream) {
    $stream.ReadTimeout = 5000
    $ms = New-Object System.IO.MemoryStream
    $buf = New-Object byte[] 4096
    $headerEnd = -1
    $contentLength = 0

    while ($true) {
        $read = $stream.Read($buf, 0, $buf.Length)
        if ($read -le 0) { break }
        $ms.Write($buf, 0, $read)
        $all = $ms.ToArray()

        if ($headerEnd -lt 0) {
            for ($i = 0; $i -le $all.Length - 4; $i++) {
                if ($all[$i] -eq 13 -and $all[$i+1] -eq 10 -and $all[$i+2] -eq 13 -and $all[$i+3] -eq 10) {
                    $headerEnd = $i
                    $headStr = [System.Text.Encoding]::ASCII.GetString($all, 0, $headerEnd)
                    foreach ($line in ($headStr -split "`r`n")) {
                        if ($line -match '^Content-Length:\s*(\d+)') {
                            $contentLength = [int]$Matches[1]
                        }
                    }
                    break
                }
            }
        }

        if ($headerEnd -ge 0) {
            $bodyHave = $all.Length - ($headerEnd + 4)
            if ($bodyHave -ge $contentLength) { break }
        }
    }

    $bytes = $ms.ToArray()
    $ms.Dispose()
    if ($headerEnd -lt 0) { return $null }

    $headerStr = [System.Text.Encoding]::ASCII.GetString($bytes, 0, $headerEnd)
    $lines = $headerStr -split "`r`n"
    if ($lines.Length -eq 0) { return $null }

    $reqParts = $lines[0] -split ' '
    if ($reqParts.Length -lt 2) { return $null }

    $method = $reqParts[0].ToUpperInvariant()
    $rawTarget = $reqParts[1]
    $qIndex = $rawTarget.IndexOf('?')
    $path = if ($qIndex -ge 0) { $rawTarget.Substring(0, $qIndex) } else { $rawTarget }
    $queryStr = if ($qIndex -ge 0) { $rawTarget.Substring($qIndex + 1) } else { "" }

    $bodyStr = ""
    if ($contentLength -gt 0 -and ($headerEnd + 4 + $contentLength) -le $bytes.Length) {
        $bodyStr = [System.Text.Encoding]::UTF8.GetString($bytes, $headerEnd + 4, $contentLength)
    }

    return @{
        Method = $method
        Path   = $path
        Query  = (Parse-QueryString $queryStr)
        Body   = $bodyStr
    }
}

$listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
$listener.Start()

Write-Host "========================================" -ForegroundColor Cyan
Write-Host " OrbitGPT site: http://localhost:$Port/" -ForegroundColor Green
Write-Host " Database: $DbPath" -ForegroundColor DarkGray
Write-Host " Press Ctrl+C to stop." -ForegroundColor DarkGray
Write-Host "========================================" -ForegroundColor Cyan

try {
    while ($true) {
        $client = $listener.AcceptTcpClient()
        try {
            $stream = $client.GetStream()
            $req = Read-HttpRequest $stream
            if ($null -eq $req) { continue }

            $path = $req.Path
            $method = $req.Method

            if ($path -eq "/api/health" -and $method -eq "GET") {
                Send-Json $stream 200 @{ ok = $true }
                continue
            }

            if ($path -eq "/api/config" -and $method -eq "GET") {
                $botUsername = Read-BotUsernameFromEnv
                Send-Json $stream 200 @{ ok = $true; botUsername = $botUsername }
                continue
            }

            if ($path -eq "/api/register" -and $method -eq "POST") {
                $body = if (-not [string]::IsNullOrWhiteSpace($req.Body)) { $req.Body | ConvertFrom-Json } else { $null }
                $email = if ($null -ne $body -and $null -ne $body.email) { $body.email.Trim().ToLowerInvariant() } else { "" }
                $password = if ($null -ne $body -and $null -ne $body.password) { [string]$body.password } else { "" }

                if ($email -notmatch '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$') {
                    Send-Json $stream 400 @{ ok = $false; error = "Введите корректную электронную почту." }
                    continue
                }
                if ($password.Length -lt 6) {
                    Send-Json $stream 400 @{ ok = $false; error = "Пароль должен содержать минимум 6 символов." }
                    continue
                }

                $regResult = Invoke-WithDbLock {
                    $db = Read-DbUnlocked
                    $exists = $db.users | Where-Object { $_.email -eq $email } | Select-Object -First 1
                    if ($null -ne $exists) {
                        return @{ status = 409; payload = @{ ok = $false; error = "Эта почта уже зарегистрирована. Попробуйте войти." } }
                    }

                    $salt = [System.Guid]::NewGuid().ToString("N")
                    $passwordHash = Get-Sha256 ($salt + ":" + $password)
                    $token = New-OneTimeToken $db.users

                    $newUser = [PSCustomObject]@{
                        id           = [System.Guid]::NewGuid().ToString("N")
                        email        = $email
                        salt         = $salt
                        passwordHash = $passwordHash
                        token        = $token
                        tokenUsed    = $false
                        telegramId   = $null
                        telegramUser = $null
                        createdAt    = (Get-Date).ToString("o")
                    }

                    $db.users = @($db.users) + @($newUser)
                    Write-DbUnlocked $db

                    return @{
                        status  = 201
                        payload = @{
                            ok        = $true
                            email     = $newUser.email
                            token     = $newUser.token
                            tokenUsed = $false
                            activated = $false
                        }
                    }
                }

                Send-Json $stream $regResult.status $regResult.payload
                continue
            }

            if ($path -eq "/api/login" -and $method -eq "POST") {
                $body = if (-not [string]::IsNullOrWhiteSpace($req.Body)) { $req.Body | ConvertFrom-Json } else { $null }
                $email = if ($null -ne $body -and $null -ne $body.email) { $body.email.Trim().ToLowerInvariant() } else { "" }
                $password = if ($null -ne $body -and $null -ne $body.password) { [string]$body.password } else { "" }

                $loginResult = Invoke-WithDbLock {
                    $db = Read-DbUnlocked
                    $user = $db.users | Where-Object { $_.email -eq $email } | Select-Object -First 1
                    if ($null -eq $user) {
                        return @{ status = 401; payload = @{ ok = $false; error = "Неверная почта или пароль." } }
                    }

                    $checkHash = Get-Sha256 ($user.salt + ":" + $password)
                    if ($checkHash -ne $user.passwordHash) {
                        return @{ status = 401; payload = @{ ok = $false; error = "Неверная почта или пароль." } }
                    }

                    return @{
                        status  = 200
                        payload = @{
                            ok        = $true
                            email     = $user.email
                            token     = $user.token
                            tokenUsed = [bool]$user.tokenUsed
                            activated = [bool]$user.tokenUsed
                        }
                    }
                }

                Send-Json $stream $loginResult.status $loginResult.payload
                continue
            }

            if ($path -eq "/api/status" -and $method -eq "GET") {
                $email = $req.Query["email"]
                if ([string]::IsNullOrWhiteSpace($email)) {
                    Send-Json $stream 400 @{ ok = $false; error = "Missing email" }
                    continue
                }
                $emailNorm = $email.Trim().ToLowerInvariant()

                $statusResult = Invoke-WithDbLock {
                    $db = Read-DbUnlocked
                    $user = $db.users | Where-Object { $_.email -eq $emailNorm } | Select-Object -First 1
                    if ($null -eq $user) {
                        return @{ status = 404; payload = @{ ok = $false; error = "Not found" } }
                    }
                    return @{
                        status  = 200
                        payload = @{
                            ok        = $true
                            email     = $user.email
                            token     = $user.token
                            tokenUsed = [bool]$user.tokenUsed
                            activated = [bool]$user.tokenUsed
                        }
                    }
                }

                Send-Json $stream $statusResult.status $statusResult.payload
                continue
            }

            # Статические файлы (строго запрещаем отдачу .env, скриптов и базы)
            $relPath = if ($path -eq "/") { "index.html" } else { $path.TrimStart("/") }
            $relPath = $relPath -replace '\.\.', ''
            $fileName = [System.IO.Path]::GetFileName($relPath).ToLowerInvariant()
            $fullPath = Join-Path $RootDir $relPath

            $isBlocked = ($fullPath -like "*\data\*") -or
                         ($fullPath -like "*.ps1") -or
                         ($fullPath -like "*.bat") -or
                         ($fileName -like ".env*")

            if ((-not $isBlocked) -and (Test-Path $fullPath -PathType Leaf)) {
                $fileBytes = [System.IO.File]::ReadAllBytes($fullPath)
                Send-HttpBytes $stream 200 (Get-MimeType $fullPath) $fileBytes
            } else {
                $notFound = [System.Text.Encoding]::UTF8.GetBytes("Not Found")
                Send-HttpBytes $stream 404 "text/plain; charset=utf-8" $notFound
            }
        } catch {
            try {
                Send-Json $client.GetStream() 500 @{ ok = $false; error = "Внутренняя ошибка сервера." }
            } catch {}
        } finally {
            $client.Close()
        }
    }
} finally {
    $listener.Stop()
}
