# OrbitAI — Сайт регистрации + Telegram-бот с Google Gemini

Единый проект, который работает **24/7 на Railway** (сайт + API + Telegram-бот с Gemini AI + общая база), а также локально на Windows.

## Деплой на Railway (24/7)

1. Загрузи проект на **GitHub** (файлы `.env` и `data/` не загружаются — они в `.gitignore`).
2. На **https://railway.com** создай проект **Deploy from GitHub repo** и выбери этот репозиторий.
3. В разделе **Variables** добавь:
   - `TELEGRAM_BOT_TOKEN` — токен от `@BotFather`
   - `GEMINI_API_KEY` — ключ Google Gemini (https://aistudio.google.com/apikey)
   - `GEMINI_MODEL` — `gemini-3.5-flash-lite` *(необязательно, стоит по умолчанию)*
4. В **Settings → Networking** нажми **Generate Domain** — получишь ссылку вида `https://....up.railway.app/`.
5. Закрой локальное окно `bot.ps1` на ПК, чтобы работала только облачная версия на Railway.

## Локальный запуск на Windows

1. Вставь ключи в `.env` (образец в `.env.example`).
2. Запусти `start.bat` — откроется сайт на `http://localhost:8080/` и окно Telegram-бота.
