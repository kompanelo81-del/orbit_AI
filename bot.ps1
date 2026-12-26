param(
    [switch]$SelfTest,
    [switch]$RunOnce
)

$ErrorActionPreference = "Stop"

try {
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
[Net.ServicePointManager]::Expect100Continue = $false

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$EnvPath = Join-Path $RootDir ".env"
$ConfigJsPath = Join-Path $RootDir "config.js"
$DataDir = Join-Path $RootDir "data"
$DbPath = Join-Path $DataDir "users.json"
$LogPath = Join-Path $DataDir "bot.log"

if (-not (Test-Path $DataDir)) {
    New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
}
if (-not (Test-Path $DbPath)) {
    Set-Content -Path $DbPath -Value '{"users":[]}' -Encoding UTF8
}

function Write-BotLog([string]$Message, [string]$Color = "Gray") {
    $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
    Write-Host $line -ForegroundColor $Color
    try {
        [System.IO.File]::AppendAllText($LogPath, $line + "`r`n", [System.Text.UTF8Encoding]::new($false))
    } catch {}
}

# ============================================================================
# 1. Чтение и обновление .env / config.js
# ============================================================================
function Read-EnvFile([string]$filePath) {
    $envMap = @{}
    if (-not (Test-Path $filePath)) { return $envMap }
    foreach ($rawLine in (Get-Content -Path $filePath -Encoding UTF8)) {
        $line = $rawLine.Trim()
        if ([string]::IsNullOrWhiteSpace($line) -or $line.StartsWith("#")) { continue }
        $eq = $line.IndexOf("=")
        if ($eq -lt 1) { continue }
        $key = $line.Substring(0, $eq).Trim()
        $val = $line.Substring($eq + 1).Trim()
        if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
            $val = $val.Substring(1, $val.Length - 2)
        }
        $envMap[$key] = $val
    }
    return $envMap
}

function Sync-BotUsername([string]$username) {
    if ([string]::IsNullOrWhiteSpace($username)) { return }
    try {
        if (Test-Path $EnvPath) {
            $envContent = Get-Content -Path $EnvPath -Raw -Encoding UTF8
            if ($envContent -match '(?m)^TELEGRAM_BOT_USERNAME=.*$') {
                $updated = [regex]::Replace($envContent, '(?m)^TELEGRAM_BOT_USERNAME=.*$', "TELEGRAM_BOT_USERNAME=$username")
                [System.IO.File]::WriteAllText($EnvPath, $updated, [System.Text.UTF8Encoding]::new($false))
            }
        }
        if (Test-Path $ConfigJsPath) {
            $cfgContent = Get-Content -Path $ConfigJsPath -Raw -Encoding UTF8
            if ($cfgContent -match 'TELEGRAM_BOT_USERNAME:\s*"[^"]*"') {
                $updatedCfg = [regex]::Replace($cfgContent, 'TELEGRAM_BOT_USERNAME:\s*"[^"]*"', "TELEGRAM_BOT_USERNAME: `"$username`"")
                [System.IO.File]::WriteAllText($ConfigJsPath, $updatedCfg, [System.Text.UTF8Encoding]::new($false))
            }
        }
    } catch {}
}

# ============================================================================
# 2. Потокобезопасная работа с общей базой data/users.json (Mutex)
# ============================================================================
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

function Find-ActivatedUserByTelegramId([string]$telegramId) {
    return Invoke-WithDbLock {
        $db = Read-DbUnlocked
        foreach ($u in $db.users) {
            if ($null -ne $u.telegramId -and ([string]$u.telegramId) -eq $telegramId -and [bool]$u.tokenUsed) {
                return $u
            }
        }
        return $null
    }
}

function Test-AndActivateToken([string]$rawToken, [string]$telegramId, [string]$telegramUsername) {
    $cleanToken = $rawToken.Trim().ToUpperInvariant()

    if ($cleanToken -notmatch '^[A-Z]{2}[0-9]{2}$') {
        return @{ status = "invalid_format" }
    }

    return Invoke-WithDbLock {
        $db = Read-DbUnlocked

        foreach ($u in $db.users) {
            if ($null -ne $u.telegramId -and ([string]$u.telegramId) -eq $telegramId -and [bool]$u.tokenUsed) {
                return @{ status = "already_linked"; email = $u.email }
            }
        }

        $matched = $null
        foreach ($u in $db.users) {
            if ($null -ne $u.token -and $u.token.ToUpperInvariant() -eq $cleanToken) {
                $matched = $u
                break
            }
        }

        if ($null -eq $matched) {
            return @{ status = "not_found" }
        }

        if ([bool]$matched.tokenUsed) {
            return @{ status = "already_used" }
        }

        $matched.tokenUsed = $true
        $matched.telegramId = $telegramId
        $matched.telegramUser = $telegramUsername
        if ($null -eq $matched.PSObject.Properties["activatedAt"]) {
            $matched | Add-Member -MemberType NoteProperty -Name "activatedAt" -Value (Get-Date).ToString("o")
        } else {
            $matched.activatedAt = (Get-Date).ToString("o")
        }

        Write-DbUnlocked $db
        return @{ status = "activated"; email = $matched.email; token = $cleanToken }
    }
}

# ============================================================================
# 3. HTTP-клиент со строгим UTF-8 (для кириллицы в Telegram и Gemini)
# ============================================================================
function Invoke-Utf8JsonRequest(
    [string]$Uri,
    [string]$Method = "POST",
    $BodyObject = $null,
    [hashtable]$Headers = @{},
    [int]$TimeoutMs = 45000
) {
    $req = [System.Net.HttpWebRequest]::Create($Uri)
    $req.Method = $Method
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.KeepAlive = $true

    foreach ($k in $Headers.Keys) {
        $req.Headers.Add($k, [string]$Headers[$k])
    }

    if ($null -ne $BodyObject -and $Method -ne "GET") {
        $req.ContentType = "application/json; charset=utf-8"
        $json = if ($BodyObject -is [string]) { $BodyObject } else { $BodyObject | ConvertTo-Json -Depth 12 -Compress }
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        $req.ContentLength = $bytes.Length
        $reqStream = $req.GetRequestStream()
        try {
            $reqStream.Write($bytes, 0, $bytes.Length)
        } finally {
            $reqStream.Dispose()
        }
    }

    try {
        $resp = $req.GetResponse()
        try {
            $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
            try {
                $text = $reader.ReadToEnd()
                return @{ ok = $true; statusCode = [int]$resp.StatusCode; data = ($text | ConvertFrom-Json) }
            } finally {
                $reader.Dispose()
            }
        } finally {
            $resp.Dispose()
        }
    } catch [System.Net.WebException] {
        $errBody = ""
        $code = 0
        if ($null -ne $_.Exception.Response) {
            $code = [int]$_.Exception.Response.StatusCode
            $errReader = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream(), [System.Text.Encoding]::UTF8)
            try {
                $errBody = $errReader.ReadToEnd()
            } finally {
                $errReader.Dispose()
            }
        }
        return @{ ok = $false; statusCode = $code; error = $_.Exception.Message; body = $errBody }
    }
}

# ============================================================================
# 4. Telegram Bot API
# ============================================================================
function Send-TelegramMessage([string]$BotToken, [string]$ChatId, [string]$Text) {
    $apiUrl = "https://api.telegram.org/bot$BotToken/sendMessage"
    $maxLen = 3900
    $remaining = $Text
    while ($remaining.Length -gt 0) {
        if ($remaining.Length -le $maxLen) {
            $chunk = $remaining
            $remaining = ""
        } else {
            $splitAt = $remaining.LastIndexOf("`n", $maxLen)
            if ($splitAt -lt 1000) { $splitAt = $maxLen }
            $chunk = $remaining.Substring(0, $splitAt)
            $remaining = $remaining.Substring($splitAt).TrimStart()
        }

        $res = Invoke-Utf8JsonRequest -Uri $apiUrl -Method "POST" -BodyObject @{
            chat_id = $ChatId
            text    = $chunk
        } -TimeoutMs 20000

        if (-not $res.ok) {
            Write-BotLog "[Telegram sendMessage error] HTTP $($res.statusCode): $($res.error) $($res.body)" "Yellow"
            break
        }
    }
}

function Send-TelegramTyping([string]$BotToken, [string]$ChatId) {
    $apiUrl = "https://api.telegram.org/bot$BotToken/sendChatAction"
    Invoke-Utf8JsonRequest -Uri $apiUrl -Method "POST" -BodyObject @{
        chat_id = $ChatId
        action  = "typing"
    } -TimeoutMs 10000 | Out-Null
}

function Wait-NaturalDelay([System.Diagnostics.Stopwatch]$Stopwatch, [int]$MinMs = 3000, [int]$MaxMs = 4000) {
    if ($MinMs -lt 0) { $MinMs = 0 }
    if ($MaxMs -lt $MinMs) { $MaxMs = $MinMs }
    $targetMs = if ($MaxMs -gt $MinMs) { Get-Random -Minimum $MinMs -Maximum ($MaxMs + 1) } else { $MinMs }
    $remaining = $targetMs - [int]$Stopwatch.ElapsedMilliseconds
    if ($remaining -gt 0) {
        Start-Sleep -Milliseconds $remaining
    }
}

# ============================================================================
# 5. Google Gemini API (бесплатный тариф, gemini-2.5-flash)
# ============================================================================
$ChatHistories = @{}

function Build-GeminiPayload([string]$SystemPrompt, [System.Collections.ArrayList]$History) {
    $contents = New-Object System.Collections.ArrayList
    foreach ($item in $History) {
        $partsList = New-Object System.Collections.ArrayList
        [void]$partsList.Add(@{ text = [string]$item.text })
        [void]$contents.Add(@{
            role  = [string]$item.role
            parts = $partsList
        })
    }

    $sysParts = New-Object System.Collections.ArrayList
    [void]$sysParts.Add(@{ text = $SystemPrompt })

    return @{
        systemInstruction = @{
            parts = $sysParts
        }
        contents = $contents
    }
}

function Invoke-Gemini([string]$ApiKey, [string]$Model, [string]$SystemPrompt, [string]$ChatId, [string]$UserMessage) {
    if (-not $ChatHistories.ContainsKey($ChatId)) {
        $ChatHistories[$ChatId] = New-Object System.Collections.ArrayList
    }
    $history = $ChatHistories[$ChatId]
    [void]$history.Add(@{ role = "user"; text = $UserMessage })

    # Храним последние 16 сообщений для контекста диалога
    while ($history.Count -gt 16) {
        $history.RemoveAt(0)
    }

    $payload = Build-GeminiPayload -SystemPrompt $SystemPrompt -History $history
    $uri = "https://generativelanguage.googleapis.com/v1beta/models/${Model}:generateContent"

    $res = Invoke-Utf8JsonRequest `
        -Uri $uri `
        -Method "POST" `
        -Headers @{ "x-goog-api-key" = $ApiKey } `
        -BodyObject $payload `
        -TimeoutMs 60000

    if (-not $res.ok) {
        if ($history.Count -gt 0) { $history.RemoveAt($history.Count - 1) }

        if ($res.statusCode -eq 400 -or $res.statusCode -eq 403) {
            Write-BotLog "[Gemini Auth/BadRequest] HTTP $($res.statusCode): $($res.body)" "Red"
            return "Ошибка Gemini API ($($res.statusCode)): проверь ключ GEMINI_API_KEY в файле .env."
        }
        if ($res.statusCode -eq 429) {
            return "Слишком много запросов к Gemini (429). Подожди несколько секунд и напиши снова."
        }
        if ($res.statusCode -eq 404) {
            Write-BotLog "[Gemini 404] $($res.body)" "Red"
            return "Модель Gemini '$Model' не найдена. Проверь GEMINI_MODEL в файле .env (например, gemini-3.5-flash-lite)."
        }
        Write-BotLog "[Gemini Error] HTTP $($res.statusCode): $($res.body)" "Red"
        return "Не удалось получить ответ от Gemini (HTTP $($res.statusCode)). Попробуй ещё раз."
    }

    $reply = ""
    if ($null -ne $res.data.candidates -and $res.data.candidates.Count -gt 0) {
        $parts = $res.data.candidates[0].content.parts
        if ($null -ne $parts) {
            $chunks = @()
            foreach ($p in $parts) {
                if ($null -ne $p.text) { $chunks += [string]$p.text }
            }
            $reply = ($chunks -join "").Trim()
        }
    }

    if ([string]::IsNullOrWhiteSpace($reply)) {
        if ($history.Count -gt 0) { $history.RemoveAt($history.Count - 1) }
        return "Gemini вернул пустой ответ. Попробуй переформулировать вопрос."
    }

    [void]$history.Add(@{ role = "model"; text = $reply })
    return $reply
}

# ============================================================================
# 6. Режим самопроверки (-SelfTest)
# ============================================================================
if ($SelfTest) {
    $h = New-Object System.Collections.ArrayList
    [void]$h.Add(@{ role = "user"; text = "Привет" })
    $sampleJson = (Build-GeminiPayload -SystemPrompt "Тест" -History $h) | ConvertTo-Json -Depth 12 -Compress
    Write-Host "SELFTEST_BOT_LOADED_OK"
    Write-Host "GEMINI_PAYLOAD_SAMPLE:" $sampleJson
    exit 0
}

# ============================================================================
# 7. Основной цикл бота
# ============================================================================
$cfg = Read-EnvFile $EnvPath
$BotToken = $cfg["TELEGRAM_BOT_TOKEN"]
$GeminiModel = if ([string]::IsNullOrWhiteSpace($cfg["GEMINI_MODEL"])) { "gemini-3.5-flash-lite" } else { $cfg["GEMINI_MODEL"] }
$SystemPrompt = if ([string]::IsNullOrWhiteSpace($cfg["GEMINI_SYSTEM_PROMPT"])) {
    "Ты умный и дружелюбный ИИ-помощник Gemini в Telegram. Отвечай понятно, по делу и на языке пользователя."
} else {
    $cfg["GEMINI_SYSTEM_PROMPT"]
}
$SiteUrl = if ([string]::IsNullOrWhiteSpace($cfg["SITE_URL"])) { "http://localhost:8080/" } else { $cfg["SITE_URL"] }

if ([string]::IsNullOrWhiteSpace($BotToken) -or $BotToken -like "*ВСТАВЬ*") {
    Write-BotLog "Не указан TELEGRAM_BOT_TOKEN в файле .env!" "Red"
    exit 1
}

Write-BotLog "Подключение к Telegram Bot API..." "Cyan"
$me = Invoke-Utf8JsonRequest -Uri "https://api.telegram.org/bot$BotToken/getMe" -Method "GET" -TimeoutMs 15000
if (-not $me.ok -or -not $me.data.ok) {
    Write-BotLog "Ошибка подключения к Telegram! $($me.error) $($me.body)" "Red"
    exit 1
}

Invoke-Utf8JsonRequest -Uri "https://api.telegram.org/bot$BotToken/deleteWebhook?drop_pending_updates=false" -Method "GET" -TimeoutMs 10000 | Out-Null

$botUsername = $me.data.result.username
Sync-BotUsername $botUsername

Write-Host "==========================================================" -ForegroundColor Cyan
Write-BotLog "Telegram-бот @$botUsername запущен!" "Green"
Write-BotLog "Ссылка на сайте: https://t.me/$botUsername" "Green"
Write-BotLog "ИИ: Google Gemini ($GeminiModel)" "Cyan"
Write-BotLog "База: $DbPath" "DarkGray"
Write-Host " НЕ ЗАКРЫВАЙ ЭТО ОКНО, пока пользуешься ботом!" -ForegroundColor Yellow
Write-Host "==========================================================" -ForegroundColor Cyan

$offset = 0
$pollTimeout = if ($RunOnce) { 2 } else { 20 }

while ($true) {
    try {
        $updatesUrl = "https://api.telegram.org/bot$BotToken/getUpdates?timeout=$pollTimeout&offset=$offset"
        $resp = Invoke-Utf8JsonRequest -Uri $updatesUrl -Method "GET" -TimeoutMs (($pollTimeout + 12) * 1000)

        if (-not $resp.ok -or -not $resp.data.ok) {
            if ($resp.statusCode -eq 409) {
                Write-BotLog "[Conflict 409] Уже запущена другая копия бота! Закрой лишнее окно PowerShell." "Red"
                Start-Sleep -Seconds 4
            } else {
                Write-BotLog "[getUpdates error] HTTP $($resp.statusCode): $($resp.error) $($resp.body)" "Yellow"
                Start-Sleep -Seconds 2
            }
            if ($RunOnce) { break }
            continue
        }

        foreach ($update in $resp.data.result) {
            $offset = [int64]$update.update_id + 1
            if ($null -eq $update.message) { continue }

            $msg = $update.message
            $chatId = [string]$msg.chat.id
            $fromId = [string]$msg.from.id
            $username = if ($null -ne $msg.from.username) { "@" + $msg.from.username } else { [string]$msg.from.first_name }
            $text = if ($null -ne $msg.text) { $msg.text.Trim() } else { "" }

            if ([string]::IsNullOrWhiteSpace($text)) {
                Send-TelegramMessage $BotToken $chatId "Пока я понимаю только текстовые сообщения."
                continue
            }

            Write-BotLog "Входящее от $username ($fromId): $text" "White"

            $activatedUser = Find-ActivatedUserByTelegramId $fromId

            if ($text -match '^/start(?:\s+(\S+))?$') {
                $startArg = $Matches[1]

                if ($null -ne $activatedUser) {
                    Send-TelegramMessage $BotToken $chatId "С возвращением! Твой аккаунт ($($activatedUser.email)) уже подтверждён.`n`nНапиши любой вопрос — Gemini AI ответит!`nКоманды: /clear (сбросить диалог), /status (проверить статус)."
                    continue
                }

                if (-not [string]::IsNullOrWhiteSpace($startArg)) {
                    $act = Test-AndActivateToken $startArg $fromId $username
                    if ($act.status -eq "activated") {
                        Write-BotLog "Токен $($act.token) активирован через /start для $($act.email)" "Green"
                        Send-TelegramMessage $BotToken $chatId "✅ Токен $($act.token) подтверждён! Регистрация пройдена ($($act.email)).`n`nТеперь я буду отвечать тебе с помощью Gemini AI — задавай любой вопрос!"
                        continue
                    }
                }

                Send-TelegramMessage $BotToken $chatId "Привет! Я Telegram-бот с Gemini AI.`n`nЧтобы открыть доступ:`n1. Зарегистрируйся на сайте: $SiteUrl`n2. Получи одноразовый токен (2 буквы и 2 цифры, например AB42)`n3. Отправь этот токен мне прямо сюда!"
                continue
            }

            if ($text -eq "/help") {
                Send-TelegramMessage $BotToken $chatId "Как пользоваться ботом:`n• Если доступ ещё не открыт — зарегистрируйся на сайте ($SiteUrl) и пришли сюда одноразовый токен (2 буквы + 2 цифры).`n• После активации просто пиши любые вопросы — отвечает Gemini AI.`n• /clear — очистить историю диалога`n• /status — проверить статус регистрации"
                continue
            }

            if ($text -eq "/status") {
                if ($null -ne $activatedUser) {
                    Send-TelegramMessage $BotToken $chatId "✅ Доступ активен! Привязан аккаунт: $($activatedUser.email)."
                } else {
                    Send-TelegramMessage $BotToken $chatId "🔒 Аккаунт ещё не подтверждён. Зарегистрируйся на сайте ($SiteUrl) и отправь мне одноразовый токен (2 буквы и 2 цифры)."
                }
                continue
            }

            if ($text -eq "/clear") {
                if ($ChatHistories.ContainsKey($chatId)) {
                    $ChatHistories[$chatId].Clear()
                }
                Send-TelegramMessage $BotToken $chatId "🧹 История диалога очищена! Можем начать новую тему."
                continue
            }

            # Если пользователь ЕЩЁ НЕ подтвердил регистрацию — проверяем токен
            if ($null -eq $activatedUser) {
                $compact = ($text -replace '\s+', '').ToUpperInvariant()
                if ($compact -match '^[A-Z]{2}[0-9]{2}$') {
                    $act = Test-AndActivateToken $compact $fromId $username
                    switch ($act.status) {
                        "activated" {
                            Write-BotLog "Токен $($act.token) активирован для $($act.email) ($username)" "Green"
                            Send-TelegramMessage $BotToken $chatId "✅ Токен $($act.token) подтверждён! Регистрация проверена ($($act.email)).`n`nДоступ к Gemini AI открыт — напиши любой вопрос!"
                        }
                        "already_used" {
                            Send-TelegramMessage $BotToken $chatId "❌ Этот токен уже был использован. Каждый токен одноразовый — зарегистрируйся на сайте ($SiteUrl), чтобы получить новый."
                        }
                        "not_found" {
                            Send-TelegramMessage $BotToken $chatId "❌ Токен не найден. Проверь код (2 буквы и 2 цифры, например AB42) или зарегистрируйся на сайте: $SiteUrl"
                        }
                        default {
                            Send-TelegramMessage $BotToken $chatId "❌ Не удалось проверить токен. Попробуй ввести его ещё раз (2 буквы и 2 цифры)."
                        }
                    }
                } else {
                    Send-TelegramMessage $BotToken $chatId "🔒 Сначала подтверди регистрацию!`n`nЗарегистрируйся на сайте ($SiteUrl), получи одноразовый токен (2 буквы и 2 цифры, например AB42) и отправь его мне сообщением."
                }
                continue
            }

            # Перечитываем свежий GEMINI_API_KEY из .env на лету
            $liveCfg = Read-EnvFile $EnvPath
            $liveGeminiKey = $liveCfg["GEMINI_API_KEY"]
            $liveModel = if ([string]::IsNullOrWhiteSpace($liveCfg["GEMINI_MODEL"])) { $GeminiModel } else { $liveCfg["GEMINI_MODEL"] }
            $livePrompt = if ([string]::IsNullOrWhiteSpace($liveCfg["GEMINI_SYSTEM_PROMPT"])) { $SystemPrompt } else { $liveCfg["GEMINI_SYSTEM_PROMPT"] }

            if ([string]::IsNullOrWhiteSpace($liveGeminiKey) -or $liveGeminiKey -like "*ВСТАВЬ*") {
                Send-TelegramMessage $BotToken $chatId "⚠️ Регистрация подтверждена, но в файле .env ещё не добавлен ключ GEMINI_API_KEY (получи бесплатно на https://aistudio.google.com/apikey)."
                continue
            }

            $delayMinMs = 3000
            $delayMaxMs = 4000
            if ($liveCfg["REPLY_DELAY_MIN_MS"] -match '^\d+$') { $delayMinMs = [int]$liveCfg["REPLY_DELAY_MIN_MS"] }
            if ($liveCfg["REPLY_DELAY_MAX_MS"] -match '^\d+$') { $delayMaxMs = [int]$liveCfg["REPLY_DELAY_MAX_MS"] }

            $replyTimer = [System.Diagnostics.Stopwatch]::StartNew()
            Send-TelegramTyping $BotToken $chatId
            $aiAnswer = Invoke-Gemini -ApiKey $liveGeminiKey -Model $liveModel -SystemPrompt $livePrompt -ChatId $chatId -UserMessage $text
            Wait-NaturalDelay -Stopwatch $replyTimer -MinMs $delayMinMs -MaxMs $delayMaxMs
            $replyTimer.Stop()
            Send-TelegramMessage $BotToken $chatId $aiAnswer
            $elapsedSec = [Math]::Round($replyTimer.Elapsed.TotalSeconds, 1)
            Write-BotLog "Отправлен ответ Gemini AI для $username ($elapsedSec сек)" "Cyan"
        }

        if ($RunOnce) {
            if ($offset -gt 0) {
                Invoke-Utf8JsonRequest -Uri "https://api.telegram.org/bot$BotToken/getUpdates?timeout=0&offset=$offset" -Method "GET" -TimeoutMs 10000 | Out-Null
            }
            break
        }
    } catch {
        Write-BotLog "[Loop Error] $($_.Exception.Message)" "Yellow"
        if ($RunOnce) { break }
        Start-Sleep -Seconds 3
    }
}
