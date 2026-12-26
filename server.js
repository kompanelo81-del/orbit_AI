"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// ============================================================================
// 1. Загрузка .env (если файл есть локально) + переменные окружения Railway
// ============================================================================
const ROOT_DIR = __dirname;
const ENV_PATH = path.join(ROOT_DIR, ".env");

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadDotEnv(ENV_PATH);

const PORT = Number(process.env.PORT) || 8080;
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT_DIR, "data");
const DB_PATH = path.join(DATA_DIR, "users.json");

const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
let BOT_USERNAME = (process.env.TELEGRAM_BOT_USERNAME || "OrbitNovaAIbot")
  .trim()
  .replace(/^@/, "");
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
const GEMINI_SYSTEM_PROMPT = (
  process.env.GEMINI_SYSTEM_PROMPT ||
  "Ты умный и дружелюбный ИИ-помощник Gemini в Telegram. Отвечай понятно, по делу и на языке пользователя."
).trim();

const REPLY_DELAY_MIN_MS = Math.max(
  0,
  Number(process.env.REPLY_DELAY_MIN_MS ?? 3000) || 3000
);
const REPLY_DELAY_MAX_MS = Math.max(
  REPLY_DELAY_MIN_MS,
  Number(process.env.REPLY_DELAY_MAX_MS ?? 4000) || 4000
);

function getSiteUrl() {
  if (process.env.SITE_URL && !process.env.SITE_URL.includes("localhost")) {
    return process.env.SITE_URL.trim();
  }
  if (process.env.RAILWAY_PUBLIC_DOMAIN) {
    return `https://${process.env.RAILWAY_PUBLIC_DOMAIN.trim()}/`;
  }
  if (process.env.SITE_URL) {
    return process.env.SITE_URL.trim();
  }
  return `http://localhost:${PORT}/`;
}

// ============================================================================
// 2. Общая база пользователей (в памяти + сохранение в data/users.json)
// ============================================================================
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadUsersFromDisk() {
  try {
    if (!fs.existsSync(DB_PATH)) {
      fs.writeFileSync(DB_PATH, JSON.stringify({ users: [] }, null, 2), "utf8");
      return [];
    }
    const raw = fs.readFileSync(DB_PATH, "utf8").replace(/^\uFEFF/, "");
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed.users) ? parsed.users : [];
  } catch (err) {
    console.error("[DB] Ошибка чтения users.json:", err.message);
    return [];
  }
}

let usersDb = loadUsersFromDisk();

function saveUsersToDisk() {
  try {
    const tmpPath = `${DB_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify({ users: usersDb }, null, 2), "utf8");
    fs.renameSync(tmpPath, DB_PATH);
  } catch (err) {
    console.error("[DB] Ошибка сохранения users.json:", err.message);
  }
}

function hashPassword(salt, password) {
  return crypto
    .createHash("sha256")
    .update(`${salt}:${password}`, "utf8")
    .digest("hex");
}

function generateOneTimeToken() {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const digits = "0123456789";
  const used = new Set(usersDb.map((u) => String(u.token || "").toUpperCase()));

  for (let attempt = 0; attempt < 500; attempt++) {
    const bytes = crypto.randomBytes(4);
    const token =
      letters[bytes[0] % letters.length] +
      letters[bytes[1] % letters.length] +
      digits[bytes[2] % digits.length] +
      digits[bytes[3] % digits.length];
    if (!used.has(token)) return token;
  }
  throw new Error("Не удалось сгенерировать уникальный токен.");
}

function findActivatedUserByTelegramId(telegramId) {
  const tid = String(telegramId);
  return (
    usersDb.find((u) => u.telegramId != null && String(u.telegramId) === tid && Boolean(u.tokenUsed)) ||
    null
  );
}

function tryActivateToken(rawToken, telegramId, telegramUsername) {
  const clean = String(rawToken || "")
    .replace(/\s+/g, "")
    .toUpperCase();
  if (!/^[A-Z]{2}[0-9]{2}$/.test(clean)) {
    return { status: "invalid_format" };
  }

  const alreadyLinked = findActivatedUserByTelegramId(telegramId);
  if (alreadyLinked) {
    return { status: "already_linked", email: alreadyLinked.email };
  }

  const matched = usersDb.find((u) => String(u.token || "").toUpperCase() === clean);
  if (!matched) {
    return { status: "not_found" };
  }

  if (matched.tokenUsed) {
    return { status: "already_used" };
  }

  matched.tokenUsed = true;
  matched.telegramId = String(telegramId);
  matched.telegramUser = String(telegramUsername || "");
  matched.activatedAt = new Date().toISOString();
  saveUsersToDisk();

  return { status: "activated", email: matched.email, token: clean };
}

// ============================================================================
// 3. HTTP-сервер сайта + API регистрации (/api/register, /api/login, /api/status)
// ============================================================================
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon"
};

const ALLOWED_STATIC_FILES = new Set([
  "index.html",
  "styles.css",
  "app.js",
  "config.js"
]);

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  setCorsHeaders(res);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body, "utf8")
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      setCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = urlObj.pathname;

    // API: проверка состояния
    if (pathname === "/api/health" && req.method === "GET") {
      return sendJson(res, 200, { ok: true, botUsername: BOT_USERNAME });
    }

    // API: публичный конфиг сайта (только имя бота, без секретов)
    if (pathname === "/api/config" && req.method === "GET") {
      return sendJson(res, 200, { ok: true, botUsername: BOT_USERNAME });
    }

    // API: регистрация (только почта и пароль, без логина)
    if (pathname === "/api/register" && req.method === "POST") {
      const body = await readJsonBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        return sendJson(res, 400, { ok: false, error: "Введите корректную электронную почту." });
      }
      if (password.length < 6) {
        return sendJson(res, 400, { ok: false, error: "Пароль должен содержать минимум 6 символов." });
      }

      if (usersDb.some((u) => u.email === email)) {
        return sendJson(res, 409, {
          ok: false,
          error: "Эта почта уже зарегистрирована. Попробуйте войти."
        });
      }

      const salt = crypto.randomBytes(16).toString("hex");
      const passwordHash = hashPassword(salt, password);
      const token = generateOneTimeToken();

      const newUser = {
        id: crypto.randomBytes(16).toString("hex"),
        email,
        salt,
        passwordHash,
        token,
        tokenUsed: false,
        telegramId: null,
        telegramUser: null,
        createdAt: new Date().toISOString()
      };

      usersDb.push(newUser);
      saveUsersToDisk();
      console.log(`[SITE] Зарегистрирован ${email}, токен: ${token}`);

      return sendJson(res, 201, {
        ok: true,
        email: newUser.email,
        token: newUser.token,
        tokenUsed: false,
        activated: false
      });
    }

    // API: вход
    if (pathname === "/api/login" && req.method === "POST") {
      const body = await readJsonBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");

      const user = usersDb.find((u) => u.email === email);
      if (!user || hashPassword(user.salt, password) !== user.passwordHash) {
        return sendJson(res, 401, { ok: false, error: "Неверная почта или пароль." });
      }

      return sendJson(res, 200, {
        ok: true,
        email: user.email,
        token: user.token,
        tokenUsed: Boolean(user.tokenUsed),
        activated: Boolean(user.tokenUsed)
      });
    }

    // API: статус активации токена (для живого обновления на сайте)
    if (pathname === "/api/status" && req.method === "GET") {
      const email = String(urlObj.searchParams.get("email") || "").trim().toLowerCase();
      if (!email) {
        return sendJson(res, 400, { ok: false, error: "Missing email" });
      }
      const user = usersDb.find((u) => u.email === email);
      if (!user) {
        return sendJson(res, 404, { ok: false, error: "Not found" });
      }
      return sendJson(res, 200, {
        ok: true,
        email: user.email,
        token: user.token,
        tokenUsed: Boolean(user.tokenUsed),
        activated: Boolean(user.tokenUsed)
      });
    }

    // Статические файлы сайта (строго только разрешённые файлы фронтенда!)
    const relName = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    if (ALLOWED_STATIC_FILES.has(relName)) {
      const fullPath = path.join(ROOT_DIR, relName);
      if (fs.existsSync(fullPath)) {
        const ext = path.extname(fullPath).toLowerCase();
        const fileBuf = fs.readFileSync(fullPath);
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          "Cache-Control": "no-store",
          "Content-Length": fileBuf.length
        });
        res.end(fileBuf);
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  } catch (err) {
    console.error("[HTTP Error]", err.message);
    sendJson(res, 500, { ok: false, error: "Внутренняя ошибка сервера." });
  }
});

// ============================================================================
// 4. Telegram Bot + Google Gemini AI + естественная задержка 3–4 сек
// ============================================================================
const chatHistories = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitNaturalDelay(startedAtMs) {
  const targetMs =
    REPLY_DELAY_MAX_MS > REPLY_DELAY_MIN_MS
      ? REPLY_DELAY_MIN_MS + Math.floor(Math.random() * (REPLY_DELAY_MAX_MS - REPLY_DELAY_MIN_MS + 1))
      : REPLY_DELAY_MIN_MS;
  const remaining = targetMs - (Date.now() - startedAtMs);
  if (remaining > 0) {
    await sleep(remaining);
  }
}

async function tgApi(method, payload = null) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`;
  const opts = payload
    ? {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(payload)
      }
    : { method: "GET" };

  const res = await fetch(url, opts);
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { ok: false, description: text };
  }
  return { ok: res.ok && Boolean(data.ok), status: res.status, data };
}

async function sendTelegramMessage(chatId, text) {
  const maxLen = 3900;
  let remaining = String(text || "");

  while (remaining.length > 0) {
    let chunk;
    if (remaining.length <= maxLen) {
      chunk = remaining;
      remaining = "";
    } else {
      let splitAt = remaining.lastIndexOf("\n", maxLen);
      if (splitAt < 1000) splitAt = maxLen;
      chunk = remaining.slice(0, splitAt);
      remaining = remaining.slice(splitAt).trimStart();
    }

    const res = await tgApi("sendMessage", { chat_id: chatId, text: chunk });
    if (!res.ok) {
      console.error("[TG sendMessage error]", res.status, res.data);
      break;
    }
  }
}

async function sendTelegramTyping(chatId) {
  try {
    await tgApi("sendChatAction", { chat_id: chatId, action: "typing" });
  } catch {
    // ignore typing errors
  }
}

async function askGemini(chatId, userMessage) {
  if (!GEMINI_API_KEY || GEMINI_API_KEY.includes("ВСТАВЬ")) {
    return "⚠️ В настройках Railway (Variables) не добавлен ключ GEMINI_API_KEY.";
  }

  const key = String(chatId);
  if (!chatHistories.has(key)) {
    chatHistories.set(key, []);
  }
  const history = chatHistories.get(key);
  history.push({ role: "user", parts: [{ text: userMessage }] });

  while (history.length > 16) {
    history.shift();
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "x-goog-api-key": GEMINI_API_KEY
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: GEMINI_SYSTEM_PROMPT }] },
        contents: history
      })
    });

    const rawText = await res.text();
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }

    if (!res.ok) {
      history.pop();
      console.error(`[Gemini Error] HTTP ${res.status}:`, rawText);
      if (res.status === 400 || res.status === 403) {
        return `Ошибка Gemini API (${res.status}): проверь GEMINI_API_KEY в Variables.`;
      }
      if (res.status === 404) {
        return `Модель Gemini '${GEMINI_MODEL}' не найдена. Проверь GEMINI_MODEL в Variables (например, gemini-3.5-flash-lite).`;
      }
      if (res.status === 429) {
        return "Слишком много запросов к Gemini (429). Подожди несколько секунд и попробуй снова.";
      }
      return `Не удалось получить ответ от Gemini (HTTP ${res.status}). Попробуй ещё раз.`;
    }

    const parts = data?.candidates?.[0]?.content?.parts || [];
    const reply = parts
      .map((p) => (typeof p.text === "string" ? p.text : ""))
      .join("")
      .trim();

    if (!reply) {
      history.pop();
      return "Gemini вернул пустой ответ. Попробуй переформулировать вопрос.";
    }

    history.push({ role: "model", parts: [{ text: reply }] });
    return reply;
  } catch (err) {
    history.pop();
    console.error("[Gemini Network Error]", err.message);
    return "Ошибка сети при обращении к Gemini. Попробуй ещё раз через пару секунд.";
  }
}

async function handleTelegramMessage(msg) {
  const chatId = String(msg.chat.id);
  const fromId = String(msg.from.id);
  const username = msg.from.username ? `@${msg.from.username}` : String(msg.from.first_name || "user");
  const text = typeof msg.text === "string" ? msg.text.trim() : "";

  if (!text) {
    await sendTelegramMessage(chatId, "Пока я понимаю только текстовые сообщения.");
    return;
  }

  console.log(`[TG] ${username} (${fromId}): ${text}`);

  const siteUrl = getSiteUrl();
  const activatedUser = findActivatedUserByTelegramId(fromId);

  // /start [TOKEN]
  const startMatch = text.match(/^\/start(?:\s+(\S+))?$/);
  if (startMatch) {
    const startArg = startMatch[1];

    if (activatedUser) {
      await sendTelegramMessage(
        chatId,
        `С возвращением! Твой аккаунт (${activatedUser.email}) уже подтверждён.\n\nНапиши любой вопрос — Gemini AI ответит!\nКоманды: /clear (сбросить диалог), /status (проверить статус).`
      );
      return;
    }

    if (startArg) {
      const act = tryActivateToken(startArg, fromId, username);
      if (act.status === "activated") {
        console.log(`[BOT] Токен ${act.token} активирован через /start для ${act.email}`);
        await sendTelegramMessage(
          chatId,
          `✅ Токен ${act.token} подтверждён! Регистрация пройдена (${act.email}).\n\nТеперь я буду отвечать тебе с помощью Gemini AI — задавай любой вопрос!`
        );
        return;
      }
    }

    await sendTelegramMessage(
      chatId,
      `Привет! Я Telegram-бот с Gemini AI.\n\nЧтобы открыть доступ:\n1. Зарегистрируйся на сайте: ${siteUrl}\n2. Получи одноразовый токен (2 буквы и 2 цифры, например AB42)\n3. Отправь этот токен мне прямо сюда!`
    );
    return;
  }

  if (text === "/help") {
    await sendTelegramMessage(
      chatId,
      `Как пользоваться ботом:\n• Если доступ ещё не открыт — зарегистрируйся на сайте (${siteUrl}) и пришли сюда одноразовый токен (2 буквы + 2 цифры).\n• После активации просто пиши любые вопросы — отвечает Gemini AI.\n• /clear — очистить историю диалога\n• /status — проверить статус регистрации`
    );
    return;
  }

  if (text === "/status") {
    if (activatedUser) {
      await sendTelegramMessage(chatId, `✅ Доступ активен! Привязан аккаунт: ${activatedUser.email}.`);
    } else {
      await sendTelegramMessage(
        chatId,
        `🔒 Аккаунт ещё не подтверждён. Зарегистрируйся на сайте (${siteUrl}) и отправь мне одноразовый токен (2 буквы и 2 цифры).`
      );
    }
    return;
  }

  if (text === "/clear") {
    chatHistories.delete(chatId);
    await sendTelegramMessage(chatId, "🧹 История диалога очищена! Можем начать новую тему.");
    return;
  }

  // Если пользователь не активирован — проверяем одноразовый токен
  if (!activatedUser) {
    const compact = text.replace(/\s+/g, "").toUpperCase();
    if (/^[A-Z]{2}[0-9]{2}$/.test(compact)) {
      const act = tryActivateToken(compact, fromId, username);
      if (act.status === "activated") {
        console.log(`[BOT] Токен ${act.token} активирован для ${act.email} (${username})`);
        await sendTelegramMessage(
          chatId,
          `✅ Токен ${act.token} подтверждён! Регистрация проверена (${act.email}).\n\nДоступ к Gemini AI открыт — напиши любой вопрос!`
        );
      } else if (act.status === "already_used") {
        await sendTelegramMessage(
          chatId,
          `❌ Этот токен уже был использован. Каждый токен одноразовый — зарегистрируйся на сайте (${siteUrl}), чтобы получить новый.`
        );
      } else if (act.status === "not_found") {
        await sendTelegramMessage(
          chatId,
          `❌ Токен не найден. Проверь код (2 буквы и 2 цифры, например AB42) или зарегистрируйся на сайте: ${siteUrl}`
        );
      } else {
        await sendTelegramMessage(
          chatId,
          "❌ Не удалось проверить токен. Попробуй ввести его ещё раз (2 буквы и 2 цифры)."
        );
      }
    } else {
      await sendTelegramMessage(
        chatId,
        `🔒 Сначала подтверди регистрацию!\n\nЗарегистрируйся на сайте (${siteUrl}), получи одноразовый токен (2 буквы и 2 цифры, например AB42) и отправь его мне сообщением.`
      );
    }
    return;
  }

  // Активированный пользователь -> ответ от Gemini AI с естественной задержкой 3–4 сек
  const startedAt = Date.now();
  await sendTelegramTyping(chatId);
  const answer = await askGemini(chatId, text);
  await waitNaturalDelay(startedAt);
  await sendTelegramMessage(chatId, answer);
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`[BOT] Отправлен ответ Gemini AI для ${username} (${elapsedSec} сек)`);
}

async function startTelegramBot() {
  if (!TELEGRAM_BOT_TOKEN || TELEGRAM_BOT_TOKEN.includes("ВСТАВЬ")) {
    console.warn("[BOT] TELEGRAM_BOT_TOKEN не задан — сайт работает, бот отключён до добавления токена.");
    return;
  }

  const me = await tgApi("getMe");
  if (!me.ok) {
    console.error("[BOT] Ошибка getMe — проверь TELEGRAM_BOT_TOKEN:", me.status, me.data);
    return;
  }

  if (me.data?.result?.username) {
    BOT_USERNAME = me.data.result.username;
  }

  await tgApi("deleteWebhook?drop_pending_updates=false");
  console.log(`[BOT] Telegram-бот @${BOT_USERNAME} запущен! Модель Gemini: ${GEMINI_MODEL}`);

  let offset = 0;

  while (true) {
    try {
      const resp = await tgApi(`getUpdates?timeout=25&offset=${offset}`);
      if (!resp.ok) {
        if (resp.status === 409) {
          console.error(
            "[BOT] Конфликт 409: запущена ещё одна копия бота (закрой локальный bot.ps1 на ПК)!"
          );
          await sleep(5000);
        } else {
          console.error("[BOT] Ошибка getUpdates:", resp.status, resp.data);
          await sleep(3000);
        }
        continue;
      }

      const updates = Array.isArray(resp.data.result) ? resp.data.result : [];
      for (const upd of updates) {
        offset = Number(upd.update_id) + 1;
        if (upd.message) {
          handleTelegramMessage(upd.message).catch((err) => {
            console.error("[BOT] Ошибка обработки сообщения:", err);
          });
        }
      }
    } catch (err) {
      console.error("[BOT] Ошибка цикла polling:", err.message);
      await sleep(3000);
    }
  }
}

// ============================================================================
// 5. Старт сервера и бота
// ============================================================================
server.listen(PORT, "0.0.0.0", () => {
  console.log("==========================================================");
  console.log(` OrbitAI запущен на порту ${PORT}`);
  console.log(` Сайт: ${getSiteUrl()}`);
  console.log(` База: ${DB_PATH}`);
  console.log("==========================================================");

  startTelegramBot().catch((err) => {
    console.error("[BOT Fatal]", err);
  });
});
