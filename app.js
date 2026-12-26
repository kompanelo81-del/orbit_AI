(() => {
  "use strict";

  const CONFIG = window.APP_CONFIG || {
    APP_NAME: "OrbitGPT",
    TELEGRAM_BOT_USERNAME: "OrbitNovaAIbot",
    API_BASE: ""
  };

  const STORAGE_KEYS = {
    THEME: "orbitgpt_theme",
    USERS: "orbitgpt_local_users_v1",
    SESSION: "orbitgpt_session_v1"
  };

  // DOM элементы
  const htmlEl = document.documentElement;
  const themeButtons = document.querySelectorAll("[data-theme-pick]");
  const navLinks = document.querySelectorAll("[data-nav]");
  const heroSection = document.getElementById("hero");
  const registerSection = document.getElementById("register-section");

  const panels = {
    cta: document.getElementById("panelCta"),
    register: document.getElementById("panelRegister"),
    login: document.getElementById("panelLogin"),
    token: document.getElementById("panelToken")
  };

  const openRegisterBtn = document.getElementById("openRegisterBtn");
  const openLoginFromCtaBtn = document.getElementById("openLoginFromCtaBtn");
  const backFromRegisterBtn = document.getElementById("backFromRegisterBtn");
  const backFromLoginBtn = document.getElementById("backFromLoginBtn");
  const switchToLoginBtn = document.getElementById("switchToLoginBtn");
  const switchToRegisterBtn = document.getElementById("switchToRegisterBtn");
  const logoutBtn = document.getElementById("logoutBtn");

  const registerForm = document.getElementById("registerForm");
  const regEmail = document.getElementById("regEmail");
  const regPassword = document.getElementById("regPassword");
  const registerAlert = document.getElementById("registerAlert");

  const loginForm = document.getElementById("loginForm");
  const loginEmail = document.getElementById("loginEmail");
  const loginPassword = document.getElementById("loginPassword");
  const loginAlert = document.getElementById("loginAlert");

  const userEmailDisplay = document.getElementById("userEmailDisplay");
  const tokenTiles = document.getElementById("tokenTiles");
  const copyTokenBtn = document.getElementById("copyTokenBtn");
  const copyTokenLabel = document.getElementById("copyTokenLabel");
  const botUrlText = document.getElementById("botUrlText");
  const openBotBtn = document.getElementById("openBotBtn");
  const activationStatus = document.getElementById("activationStatus");
  const activationStatusText = document.getElementById("activationStatusText");
  const storageModeBadge = document.getElementById("storageModeBadge");
  const brandNameEl = document.getElementById("brandName");

  // Робот-помощник
  const robotBubble = document.getElementById("robotBubble");
  const robotBubbleText = document.getElementById("robotBubbleText");
  const bubbleCloseBtn = document.getElementById("bubbleCloseBtn");
  const robotBtn = document.getElementById("robotBtn");

  // Состояние приложения
  const state = {
    activePanel: "cta",
    panelTransitioning: false,
    user: null,
    apiAvailable: false,
    inMainMenu: true,
    heroIdleTimer: null,
    statusPollTimer: null,
    bubbleDismissed: false,
    currentRobotMessage: "",
    bubbleSwapTimer: null
  };

  /* ========================================================================
     1. РОБОТ-ПОМОЩНИК (ОБЛАКО С ТЕКСТОМ, БЕЗ ГОЛОСА)
     ======================================================================== */
  function setRobotMood(mood) {
    robotBtn.setAttribute("data-mood", mood);
  }

  function hopRobot() {
    robotBtn.classList.remove("is-hop");
    void robotBtn.offsetWidth;
    robotBtn.classList.add("is-hop");
  }

  function robotSay(text, { mood = "idle", forceShow = false, hop = false } = {}) {
    if (!text) return;
    setRobotMood(mood);

    if (state.bubbleDismissed && !forceShow) {
      state.currentRobotMessage = text;
      return;
    }

    if (forceShow) {
      state.bubbleDismissed = false;
    }

    if (hop) hopRobot();

    // Если текст тот же и облако уже показано — не мигаем повторно
    if (state.currentRobotMessage === text && !robotBubble.classList.contains("is-hidden")) {
      return;
    }

    state.currentRobotMessage = text;
    clearTimeout(state.bubbleSwapTimer);

    if (robotBubble.classList.contains("is-hidden")) {
      robotBubbleText.textContent = text;
      robotBubble.classList.remove("is-hidden", "is-swapping");
    } else {
      robotBubble.classList.add("is-swapping");
      state.bubbleSwapTimer = setTimeout(() => {
        robotBubbleText.textContent = text;
        robotBubble.classList.remove("is-swapping", "is-hidden");
      }, 210);
    }
  }

  function clearHeroIdleTimer() {
    if (state.heroIdleTimer) {
      clearTimeout(state.heroIdleTimer);
      state.heroIdleTimer = null;
    }
  }

  // Главное правило: если пользователь в главном меню больше 5 секунд ->
  // робот говорит «Прокрути вниз до кнопки регистрация»
  function scheduleHeroFiveSecondPrompt() {
    clearHeroIdleTimer();
    if (state.activePanel !== "cta" || !state.inMainMenu) return;

    state.heroIdleTimer = setTimeout(() => {
      if (state.inMainMenu && state.activePanel === "cta") {
        robotSay("Прокрути вниз до кнопки регистрация", {
          mood: "look-down",
          forceShow: true,
          hop: true
        });
      }
    }, 5000);
  }

  function getContextualHint() {
    if (state.activePanel === "token") {
      return "Скопируй токен, перейди по ссылке в Telegram-бот и отправь ему этот код";
    }
    if (state.activePanel === "register") {
      if (!isValidEmail(regEmail.value.trim())) {
        return "Введи электронную почту";
      }
      if (regPassword.value.length < 6) {
        return "Теперь введи пароль (минимум 6 символов)";
      }
      return "Всё готово! Нажми «Зарегистрироваться», чтобы получить токен";
    }
    if (state.activePanel === "login") {
      return "Введи электронную почту и пароль от своего аккаунта";
    }
    if (state.inMainMenu) {
      return "Прокрути вниз до кнопки регистрация";
    }
    return "Нажми на кнопку «Регистрация», чтобы создать аккаунт и получить токен";
  }

  bubbleCloseBtn.addEventListener("click", () => {
    state.bubbleDismissed = true;
    robotBubble.classList.add("is-hidden");
  });

  robotBtn.addEventListener("click", () => {
    state.bubbleDismissed = false;
    robotSay(getContextualHint(), {
      mood: state.activePanel === "token" ? "happy" : state.inMainMenu ? "look-down" : "idle",
      forceShow: true,
      hop: true
    });
  });

  /* ========================================================================
     2. ТЕМА ОФОРМЛЕНИЯ (СВЕТЛАЯ / ТЁМНАЯ / КОСМОС)
     ======================================================================== */
  function applyTheme(themeName) {
    const valid = ["light", "dark", "space"].includes(themeName) ? themeName : "dark";
    htmlEl.setAttribute("data-theme", valid);
    localStorage.setItem(STORAGE_KEYS.THEME, valid);

    themeButtons.forEach((btn) => {
      const active = btn.getAttribute("data-theme-pick") === valid;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
    });
  }

  themeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      applyTheme(btn.getAttribute("data-theme-pick"));
    });
  });

  /* ========================================================================
     3. ПЛАВНЫЕ ПЕРЕХОДЫ ПАНЕЛЕЙ («ПРИЛЕТАЕТ И УЛЕТАЕТ»)
     ======================================================================== */
  function switchPanel(nextName, onAfterEnter) {
    if (state.activePanel === nextName || state.panelTransitioning) {
      if (typeof onAfterEnter === "function") onAfterEnter();
      return;
    }

    const currentEl = panels[state.activePanel];
    const nextEl = panels[nextName];
    if (!nextEl) return;

    state.panelTransitioning = true;
    currentEl.classList.remove("panel-fly-in");
    currentEl.classList.add("panel-fly-out");

    setTimeout(() => {
      currentEl.hidden = true;
      currentEl.classList.remove("is-active", "panel-fly-out");

      nextEl.hidden = false;
      nextEl.classList.add("is-active", "panel-fly-in");
      state.activePanel = nextName;

      if (nextName !== "cta") {
        clearHeroIdleTimer();
        openRegisterBtn.classList.remove("attention-pulse");
      }

      if (typeof onAfterEnter === "function") {
        onAfterEnter();
      }

      setTimeout(() => {
        nextEl.classList.remove("panel-fly-in");
        state.panelTransitioning = false;
      }, 560);
    }, 320);
  }

  /* ========================================================================
     4. НАБЛЮДАТЕЛЬ СКРОЛЛА (ГЛАВНОЕ МЕНЮ vs СЕКЦИЯ РЕГИСТРАЦИИ)
     ======================================================================== */
  function setupScrollObservers() {
    // Плавный прилёт секций при прокрутке
    const revealEls = document.querySelectorAll(".reveal-fly");
    const revealObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
          } else if (entry.boundingClientRect.top > window.innerHeight * 0.92) {
            entry.target.classList.remove("is-visible");
          }
        });
      },
      { threshold: 0.14 }
    );
    revealEls.forEach((el) => revealObserver.observe(el));

    // Отслеживаем, находится ли пользователь в главном меню (Hero)
    const heroObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          const isNowInHero = entry.isIntersecting && entry.intersectionRatio >= 0.45;
          state.inMainMenu = isNowInHero;

          if (isNowInHero) {
            updateActiveNav("hero");
            if (state.activePanel === "cta") {
              scheduleHeroFiveSecondPrompt();
            }
          } else {
            clearHeroIdleTimer();
          }
        });
      },
      { threshold: [0.15, 0.45, 0.7] }
    );
    heroObserver.observe(heroSection);

    // Отслеживаем появление кнопки «Регистрация» внизу
    const regObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting && entry.intersectionRatio >= 0.35) {
            updateActiveNav("register");
            clearHeroIdleTimer();
            if (state.activePanel === "cta") {
              openRegisterBtn.classList.add("attention-pulse");
              robotSay("Вот она! Нажми на кнопку «Регистрация»", {
                mood: "idle",
                forceShow: true,
                hop: true
              });
            }
          } else if (!entry.isIntersecting) {
            openRegisterBtn.classList.remove("attention-pulse");
          }
        });
      },
      { threshold: [0.2, 0.4] }
    );
    regObserver.observe(registerSection);
  }

  function updateActiveNav(name) {
    navLinks.forEach((link) => {
      link.classList.toggle("active", link.getAttribute("data-nav") === name);
    });
  }

  /* ========================================================================
     5. БАЗА ПОЛЬЗОВАТЕЛЕЙ (API СЕРВЕРА + АВТО-РЕЗЕРВ В LOCALSTORAGE)
     ======================================================================== */
  async function detectApiAvailability() {
    if (window.location.protocol === "file:") {
      state.apiAvailable = false;
      storageModeBadge.textContent = "Автономный режим браузера";
      return;
    }
    try {
      const res = await fetch(`${CONFIG.API_BASE}/api/health`, { cache: "no-store" });
      if (res.ok) {
        state.apiAvailable = true;
        storageModeBadge.textContent = "Сервер и база подключены";
        try {
          const cfgRes = await fetch(`${CONFIG.API_BASE}/api/config`, { cache: "no-store" });
          if (cfgRes.ok) {
            const cfgData = await cfgRes.json();
            if (cfgData.ok && cfgData.botUsername) {
              CONFIG.TELEGRAM_BOT_USERNAME = cfgData.botUsername;
            }
          }
        } catch {
          // keep default bot username
        }
        return;
      }
    } catch {
      // fallback to localStorage
    }
    state.apiAvailable = false;
    storageModeBadge.textContent = "Автономный режим браузера";
  }

  function getLocalUsers() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEYS.USERS) || "[]");
    } catch {
      return [];
    }
  }

  function saveLocalUsers(users) {
    localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(users));
  }

  // Генерация одноразового токена: строго 2 заглавные латинские буквы + 2 цифры (например AB42)
  function generateOneTimeToken(existingUsers) {
    const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    const digits = "0123456789";
    const used = new Set(existingUsers.map((u) => (u.token || "").toUpperCase()));

    for (let i = 0; i < 500; i++) {
      const rnd = new Uint32Array(4);
      crypto.getRandomValues(rnd);
      const token =
        letters[rnd[0] % letters.length] +
        letters[rnd[1] % letters.length] +
        digits[rnd[2] % digits.length] +
        digits[rnd[3] % digits.length];
      if (!used.has(token)) return token;
    }
    return "AB42";
  }

  async function hashPassword(salt, password) {
    const data = new TextEncoder().encode(`${salt}:${password}`);
    if (window.crypto && window.crypto.subtle) {
      const hashBuffer = await crypto.subtle.digest("SHA-256", data);
      return Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
    // Резерв для небезопасного контекста без subtle
    let h = 2166136261;
    for (let i = 0; i < data.length; i++) {
      h ^= data[i];
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  async function registerUser(email, password) {
    const normalizedEmail = email.trim().toLowerCase();

    if (state.apiAvailable) {
      const res = await fetch(`${CONFIG.API_BASE}/api/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: normalizedEmail, password })
      });
      const payload = await res.json();
      if (!res.ok || !payload.ok) {
        throw new Error(payload.error || "Ошибка регистрации.");
      }
      return payload;
    }

    const users = getLocalUsers();
    if (users.some((u) => u.email === normalizedEmail)) {
      throw new Error("Эта почта уже зарегистрирована. Попробуйте войти.");
    }

    const salt = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const passwordHash = await hashPassword(salt, password);
    const token = generateOneTimeToken(users);

    const record = {
      email: normalizedEmail,
      salt,
      passwordHash,
      token,
      tokenUsed: false,
      activated: false,
      createdAt: new Date().toISOString()
    };

    users.push(record);
    saveLocalUsers(users);
    return record;
  }

  async function loginUser(email, password) {
    const normalizedEmail = email.trim().toLowerCase();

    if (state.apiAvailable) {
      const res = await fetch(`${CONFIG.API_BASE}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: normalizedEmail, password })
      });
      const payload = await res.json();
      if (!res.ok || !payload.ok) {
        throw new Error(payload.error || "Неверная почта или пароль.");
      }
      return payload;
    }

    const users = getLocalUsers();
    const found = users.find((u) => u.email === normalizedEmail);
    if (!found) {
      throw new Error("Неверная почта или пароль.");
    }
    const checkHash = await hashPassword(found.salt, password);
    if (checkHash !== found.passwordHash) {
      throw new Error("Неверная почта или пароль.");
    }
    return found;
  }

  /* ========================================================================
     6. ОТОБРАЖЕНИЕ ТОКЕНА, ССЫЛКИ НА БОТА И ПРОВЕРКА СТАТУСА
     ======================================================================== */
  function getBotUrl() {
    const cleanUser = (CONFIG.TELEGRAM_BOT_USERNAME || "OrbitNovaAIbot").replace(/^@/, "");
    return `https://t.me/${cleanUser}`;
  }

  function renderTokenScreen(user) {
    state.user = user;
    sessionStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify({
      email: user.email,
      token: user.token,
      activated: Boolean(user.activated || user.tokenUsed)
    }));

    userEmailDisplay.textContent = user.email;

    // 4 ячейки токена с плавным прилётом по очереди
    const chars = String(user.token || "AB42").toUpperCase().split("").slice(0, 4);
    tokenTiles.innerHTML = "";
    chars.forEach((ch, idx) => {
      const tile = document.createElement("span");
      tile.className = "token-tile";
      tile.style.setProperty("--tile-i", String(idx));
      tile.textContent = ch;
      tokenTiles.appendChild(tile);
    });

    const botUrl = getBotUrl();
    botUrlText.textContent = botUrl;
    botUrlText.href = botUrl;
    openBotBtn.href = botUrl;

    updateActivationBadge(Boolean(user.activated || user.tokenUsed));
    startStatusPolling();
  }

  function updateActivationBadge(activated) {
    if (activated) {
      activationStatus.classList.add("is-activated");
      activationStatusText.textContent = "✓ Токен подтверждён в боте — Gemini AI активен!";
    } else {
      activationStatus.classList.remove("is-activated");
      activationStatusText.textContent = "Ожидаем ввод токена в Telegram-боте…";
    }
  }

  function stopStatusPolling() {
    if (state.statusPollTimer) {
      clearInterval(state.statusPollTimer);
      state.statusPollTimer = null;
    }
  }

  function startStatusPolling() {
    stopStatusPolling();
    if (!state.apiAvailable || !state.user) return;

    state.statusPollTimer = setInterval(async () => {
      if (!state.user || state.activePanel !== "token") return;
      try {
        const res = await fetch(
          `${CONFIG.API_BASE}/api/status?email=${encodeURIComponent(state.user.email)}`,
          { cache: "no-store" }
        );
        if (!res.ok) return;
        const data = await res.json();
        if (data.ok && data.activated) {
          updateActivationBadge(true);
          robotSay("Ура! Бот подтвердил твой токен — Gemini AI уже отвечает тебе в Telegram!", {
            mood: "happy",
            forceShow: true,
            hop: true
          });
          stopStatusPolling();
        }
      } catch {
        // ignore transient errors
      }
    }, 4000);
  }

  /* ========================================================================
     7. ВАЛИДАЦИЯ И ОБРАБОТЧИКИ СОБЫТИЙ
     ======================================================================== */
  function isValidEmail(val) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val);
  }

  function showAlert(el, msg) {
    if (!msg) {
      el.hidden = true;
      el.textContent = "";
      return;
    }
    el.textContent = msg;
    el.hidden = false;
  }

  // Переход в регистрацию -> робот сразу говорит «Введи электронную почту»
  function openRegistrationFlow() {
    showAlert(registerAlert, "");
    switchPanel("register", () => {
      robotSay("Введи электронную почту", {
        mood: "idle",
        forceShow: true,
        hop: true
      });
      setTimeout(() => regEmail.focus(), 140);
    });
  }

  openRegisterBtn.addEventListener("click", openRegistrationFlow);
  switchToRegisterBtn.addEventListener("click", openRegistrationFlow);

  openLoginFromCtaBtn.addEventListener("click", () => {
    showAlert(loginAlert, "");
    switchPanel("login", () => {
      robotSay("Введи электронную почту и пароль от своего аккаунта", {
        mood: "idle",
        forceShow: true,
        hop: true
      });
      setTimeout(() => loginEmail.focus(), 140);
    });
  });

  switchToLoginBtn.addEventListener("click", () => {
    showAlert(loginAlert, "");
    switchPanel("login", () => {
      robotSay("Введи электронную почту и пароль от своего аккаунта", {
        mood: "idle",
        forceShow: true
      });
      setTimeout(() => loginEmail.focus(), 140);
    });
  });

  backFromRegisterBtn.addEventListener("click", () => {
    switchPanel("cta", () => {
      robotSay("Нажми на кнопку «Регистрация», когда будешь готов", {
        mood: "idle",
        forceShow: true
      });
    });
  });

  backFromLoginBtn.addEventListener("click", () => {
    switchPanel("cta", () => {
      robotSay("Нажми на кнопку «Регистрация», чтобы создать новый аккаунт", {
        mood: "idle",
        forceShow: true
      });
    });
  });

  // Интерактивные подсказки робота во время ввода почты и пароля
  regEmail.addEventListener("focus", () => {
    if (!isValidEmail(regEmail.value.trim())) {
      robotSay("Введи электронную почту", { mood: "idle" });
    }
  });

  regEmail.addEventListener("input", () => {
    showAlert(registerAlert, "");
    if (isValidEmail(regEmail.value.trim())) {
      if (regPassword.value.length >= 6) {
        robotSay("Супер! Теперь нажми «Зарегистрироваться»", { mood: "happy" });
      } else {
        robotSay("Отлично! Теперь введи пароль (от 6 символов)", { mood: "idle" });
      }
    }
  });

  regPassword.addEventListener("focus", () => {
    if (!isValidEmail(regEmail.value.trim())) {
      robotSay("Сначала введи электронную почту выше", { mood: "idle" });
    } else if (regPassword.value.length < 6) {
      robotSay("Придумай пароль — минимум 6 символов", { mood: "idle" });
    }
  });

  regPassword.addEventListener("input", () => {
    showAlert(registerAlert, "");
    if (isValidEmail(regEmail.value.trim()) && regPassword.value.length >= 6) {
      robotSay("Всё заполнено! Жми «Зарегистрироваться», чтобы получить токен", {
        mood: "happy"
      });
    }
  });

  // Отправка формы регистрации
  registerForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = regEmail.value.trim();
    const password = regPassword.value;

    if (!isValidEmail(email)) {
      showAlert(registerAlert, "Пожалуйста, введите корректную электронную почту.");
      robotSay("Введи электронную почту", { mood: "idle", forceShow: true, hop: true });
      regEmail.focus();
      return;
    }

    if (password.length < 6) {
      showAlert(registerAlert, "Пароль должен содержать минимум 6 символов.");
      robotSay("Пароль коротковат — введи минимум 6 символов", {
        mood: "idle",
        forceShow: true,
        hop: true
      });
      regPassword.focus();
      return;
    }

    try {
      const user = await registerUser(email, password);
      registerForm.reset();
      showAlert(registerAlert, "");
      renderTokenScreen(user);
      switchPanel("token", () => {
        robotSay("Готово! Скопируй токен, перейди по ссылке в Telegram-бот и отправь его туда", {
          mood: "happy",
          forceShow: true,
          hop: true
        });
      });
    } catch (err) {
      showAlert(registerAlert, err.message);
      robotSay(err.message, { mood: "idle", forceShow: true, hop: true });
    }
  });

  // Отправка формы входа
  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = loginEmail.value.trim();
    const password = loginPassword.value;

    if (!isValidEmail(email) || !password) {
      showAlert(loginAlert, "Введите электронную почту и пароль.");
      return;
    }

    try {
      const user = await loginUser(email, password);
      loginForm.reset();
      showAlert(loginAlert, "");
      renderTokenScreen(user);
      switchPanel("token", () => {
        robotSay("С возвращением! Вот твой токен и ссылка на Telegram-бот", {
          mood: "happy",
          forceShow: true,
          hop: true
        });
      });
    } catch (err) {
      showAlert(loginAlert, err.message);
      robotSay(err.message, { mood: "idle", forceShow: true, hop: true });
    }
  });

  // Копирование одноразового токена
  copyTokenBtn.addEventListener("click", async () => {
    if (!state.user || !state.user.token) return;
    const token = state.user.token;
    try {
      await navigator.clipboard.writeText(token);
    } catch {
      const temp = document.createElement("textarea");
      temp.value = token;
      temp.style.position = "fixed";
      temp.style.opacity = "0";
      document.body.appendChild(temp);
      temp.select();
      document.execCommand("copy");
      document.body.removeChild(temp);
    }

    copyTokenLabel.textContent = "Скопировано ✓";
    robotSay("Токен скопирован! Теперь переходи по ссылке в Telegram-бот и отправь ему этот код", {
      mood: "happy",
      forceShow: true,
      hop: true
    });

    setTimeout(() => {
      copyTokenLabel.textContent = "Скопировать токен";
    }, 2400);
  });

  // Реакция на переход по ссылке на бота
  function onOpenBotClick() {
    robotSay("Отлично! Вставь токен в чат с ботом — после проверки Gemini AI начнёт отвечать", {
      mood: "happy",
      forceShow: true,
      hop: true
    });
  }
  openBotBtn.addEventListener("click", onOpenBotClick);
  botUrlText.addEventListener("click", onOpenBotClick);

  // Выход из аккаунта
  logoutBtn.addEventListener("click", () => {
    stopStatusPolling();
    state.user = null;
    sessionStorage.removeItem(STORAGE_KEYS.SESSION);
    switchPanel("cta", () => {
      robotSay("Ты вышел из аккаунта. Нажми «Регистрация», чтобы создать новый", {
        mood: "idle",
        forceShow: true
      });
    });
  });

  // Показать / скрыть пароль
  document.querySelectorAll("[data-toggle-pw]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.getAttribute("data-toggle-pw");
      const input = document.getElementById(targetId);
      if (!input) return;
      const isHidden = input.type === "password";
      input.type = isHidden ? "text" : "password";
      btn.textContent = isHidden ? "🙈" : "👁️";
    });
  });

  /* ========================================================================
     8. ИНИЦИАЛИЗАЦИЯ
     ======================================================================== */
  async function init() {
    if (brandNameEl && CONFIG.APP_NAME) {
      brandNameEl.textContent = CONFIG.APP_NAME;
    }

    const savedTheme = localStorage.getItem(STORAGE_KEYS.THEME) || "dark";
    applyTheme(savedTheme);

    await detectApiAvailability();
    setupScrollObservers();

    // Если в текущей вкладке пользователь уже вошёл — восстановим экран токена
    const savedSession = sessionStorage.getItem(STORAGE_KEYS.SESSION);
    if (savedSession) {
      try {
        const parsed = JSON.parse(savedSession);
        if (parsed && parsed.email && parsed.token) {
          panels.cta.hidden = true;
          panels.cta.classList.remove("is-active");
          panels.token.hidden = false;
          panels.token.classList.add("is-active");
          state.activePanel = "token";
          renderTokenScreen(parsed);
          setTimeout(() => {
            robotSay("Вот твой одноразовый токен и ссылка на Telegram-бот!", {
              mood: "happy",
              forceShow: true
            });
          }, 900);
          return;
        }
      } catch {
        sessionStorage.removeItem(STORAGE_KEYS.SESSION);
      }
    }

    // Приветствие робота в главном меню + запуск 5-секундного таймера!
    setTimeout(() => {
      if (state.inMainMenu && state.activePanel === "cta") {
        robotSay("Привет! Я робот-помощник. Подскажу, куда нажимать и что вводить", {
          mood: "idle",
          forceShow: true
        });
      }
    }, 850);

    scheduleHeroFiveSecondPrompt();
  }

  init();
})();
