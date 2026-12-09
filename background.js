// background.js (MV3 service worker) — Mail.ru Checker v1.0.1
// ✔ отображает точное число непрочитанных писем (бейдж и активные иконки)
// ✔ формирует прямые ссылки на письма (fid/id формат)
// ✔ помечает 1 письмо, выделенные письма и все письма напрямую через API e.mail.ru/api/v1/messages/marks
// ✔ автоматический резервный fallback на скрытую вкладку, если Mail.ru изменит схему API

const POLL_PERIOD_MINUTES = 0.5;         // минимум для chrome.alarms в Chrome 120+ (30 сек)
const WEB_TOKEN_TTL_MS = 10 * 60 * 1000; // 10 минут кэша веб-токена
const MARK_READ_DELAY_MS = 2000;         // пауза в fallback-режиме перед закрытием вкладки
const WAIT_LETTERS_MS = 20000;           // ожидание загрузки списка писем (a.llc) в fallback
const WAIT_PANEL_MS = 10000;             // ожидание панели "Выделить все" / "Прочитать" в fallback

const ACCOUNTS_KEY = "accounts";
const LAST_MESSAGES_KEY = "lastMessages";
const DNR_API_HEADERS_RULE_ID = 1001;

let activePollPromise = null;
let dnrRuleReady = false;
const webTokenCache = new Map(); // emailLower -> { token, ts }

function ensureAlarm() {
  chrome.alarms.create("mailru.check", {
    periodInMinutes: POLL_PERIOD_MINUTES,
    delayInMinutes: 0.1,
  });
}

// Гарантирует заголовки Origin/Referer при прямых запросах расширения к e.mail.ru/api/v1/*
async function ensureApiHeaderRule() {
  if (dnrRuleReady || !chrome.declarativeNetRequest?.updateSessionRules) {
    return;
  }
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [DNR_API_HEADERS_RULE_ID],
      addRules: [
        {
          id: DNR_API_HEADERS_RULE_ID,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              {
                header: "Origin",
                operation: "set",
                value: "https://e.mail.ru",
              },
              {
                header: "Referer",
                operation: "set",
                value: "https://e.mail.ru/search/?q_read=1",
              },
            ],
          },
          condition: {
            urlFilter: "||e.mail.ru/api/v1/",
            excludedInitiatorDomains: ["mail.ru"],
            resourceTypes: ["xmlhttprequest", "other"],
          },
        },
      ],
    });
    dnrRuleReady = true;
  } catch (e) {
    console.warn("ensureApiHeaderRule warning:", e);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.remove("snifferLogs").catch(() => {});
  ensureApiHeaderRule();
  ensureAlarm();
  pollAll();
});

chrome.runtime.onStartup.addListener(() => {
  ensureApiHeaderRule();
  ensureAlarm();
  pollAll();
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a?.name === "mailru.check") pollAll();
});

// ---- Core polling ----
async function pollAll(forceFresh = false) {
  if (activePollPromise) {
    if (!forceFresh) return activePollPromise;
    try {
      await activePollPromise;
    } catch {}
  }

  activePollPromise = runPollAll().finally(() => {
    activePollPromise = null;
  });
  return activePollPromise;
}

async function runPollAll() {
  let hadError = false;

  try {
    const { [ACCOUNTS_KEY]: accounts = [] } = await chrome.storage.local.get(
      ACCOUNTS_KEY
    );

    if (!accounts.length) {
      await chrome.action.setBadgeText({ text: "" });
      await chrome.action.setIcon({ path: "img/ico_panel.png" });
      await chrome.storage.local.set({ [LAST_MESSAGES_KEY]: {} });
      return;
    }

    let totalUnread = 0;
    const byEmail = {};

    for (const acc of accounts) {
      const email = typeof acc === "string" ? acc : acc.email;
      if (!email) continue;

      try {
        const { count, messages } = await fetchUnreadList(email);
        byEmail[email] = messages || [];
        totalUnread +=
          typeof count === "number" ? count : messages?.length || 0;
      } catch (e) {
        console.error("pollAll error для аккаунта", email, ":", e);
        byEmail[email] = [];
        hadError = true;
      }
    }

    await chrome.storage.local.set({ [LAST_MESSAGES_KEY]: byEmail });

    // ---------- БЕЙДЖ И ИКОНКА ----------
    if (hadError) {
      await chrome.action.setBadgeText({ text: "" });
      await chrome.action.setIcon({ path: "img/ico_panel.png" });
    } else {
      const badgeText = totalUnread > 999 ? "999+" : String(totalUnread);

      await chrome.action.setBadgeText({ text: badgeText });
      await chrome.action.setBadgeBackgroundColor({ color: "#d33" });
      await chrome.action.setIcon({
        path: {
          16: "img/16_activ.png",
          48: "img/48_activ.png",
          128: "img/128_activ.png",
        },
      });
    }
  } catch (e) {
    console.error("pollAll fatal error:", e);
    try {
      await chrome.action.setBadgeText({ text: "" });
      await chrome.action.setIcon({ path: "img/ico_panel.png" });
    } catch {}
  }
}

// ---- Mail.ru API & Tokens ----
async function fetchCheckerToken(email) {
  const url = `https://mailru-checker-api.e.mail.ru/api/v1/tokens?email=${encodeURIComponent(
    email
  )}&x-email=${encodeURIComponent(email)}`;
  const r = await fetch(url, { method: "GET", credentials: "include" });
  if (!r.ok) throw new Error("checker token fetch failed " + r.status);
  const j = await r.json().catch(() => ({}));
  if (typeof j?.status === "number" && j.status >= 400) {
    throw new Error("checker token api status " + j.status);
  }
  return j?.body?.token || j?.token || null;
}

async function fetchEmailApiToken(email) {
  const url = `https://e.mail.ru/api/v1/tokens?email=${encodeURIComponent(
    email
  )}&x-email=${encodeURIComponent(email)}`;
  const r = await fetch(url, {
    method: "GET",
    credentials: "include",
    headers: { Accept: "application/json, text/plain, */*" },
  });
  if (!r.ok) throw new Error("e.mail.ru token fetch failed " + r.status);
  const j = await r.json().catch(() => ({}));
  if (typeof j?.status === "number" && j.status >= 400) {
    throw new Error("e.mail.ru token api status " + j.status);
  }
  return j?.body?.token || j?.token || null;
}

async function fetchHtmlWebTokens() {
  const r = await fetch("https://e.mail.ru/search/?q_read=1", {
    method: "GET",
    credentials: "include",
    headers: { Accept: "text/html,application/xhtml+xml,*/*" },
  });
  if (!r.ok) throw new Error("e.mail.ru html fetch failed " + r.status);
  const html = await r.text();

  const found = new Set();
  const patterns = [
    /"token"\s*:\s*"([a-zA-Z0-9._:/+-]{40,260})"/g,
    /\\"token\\"\s*:\s*\\"([a-zA-Z0-9._:/+-]{40,260})\\"/g,
    /updateToken\(\s*['"]([a-zA-Z0-9._:/+-]{40,260})['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of html.matchAll(re)) {
      if (m?.[1]) found.add(m[1]);
    }
  }

  return Array.from(found).sort((a, b) => {
    const score = (s) =>
      (s.length >= 120 && s.length <= 200 ? 100 : 0) +
      (/^[0-9a-f]{4,}/i.test(s) ? 20 : 0) +
      (s.includes(":") ? 10 : 0);
    return score(b) - score(a);
  });
}

function getCachedWebToken(email) {
  const key = String(email || "").toLowerCase();
  const entry = webTokenCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > WEB_TOKEN_TTL_MS) {
    webTokenCache.delete(key);
    return null;
  }
  return entry.token;
}

function setCachedWebToken(email, token) {
  if (!email || !token) return;
  webTokenCache.set(String(email).toLowerCase(), { token, ts: Date.now() });
}

function clearCachedWebToken(email) {
  if (!email) return;
  webTokenCache.delete(String(email).toLowerCase());
}

async function withWebToken(email, operation) {
  await ensureApiHeaderRule();

  const tried = new Set();
  const sources = [
    async () => [getCachedWebToken(email)],
    async () => [await fetchEmailApiToken(email).catch(() => null)],
    async () => [await fetchCheckerToken(email).catch(() => null)],
    async () => await fetchHtmlWebTokens().catch(() => []),
  ];

  let lastError = new Error("Не удалось получить токен авторизации e.mail.ru");

  for (const getTokens of sources) {
    let tokens = [];
    try {
      tokens = (await getTokens()).filter(Boolean);
    } catch {
      continue;
    }

    for (const token of tokens) {
      if (tried.has(token)) continue;
      tried.add(token);

      try {
        const result = await operation(token);
        setCachedWebToken(email, token);
        return result;
      } catch (e) {
        lastError = e;
        if (e?.isAuthError) {
          clearCachedWebToken(email);
          continue;
        }
        throw e;
      }
    }
  }

  throw lastError;
}

function makeRequestId() {
  try {
    if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  } catch {}
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function normalizeFrom(m) {
  const f = m.correspondents?.from?.[0] || m.from || m.sender;
  if (!f) return "";
  if (typeof f === "string") return f;
  const name = f.name || f.display_name || "";
  const mail = f.email || f.address || "";
  if (name && mail) return `${name} <${mail}>`;
  return mail || name || "";
}

function buildMessageLink(m) {
  const fid = String(m.fid ?? m.folder_id ?? m.folder ?? "0");
  const mid = m.id || m.mid || m.message_id || m.msgid || "";
  const direct = m.link || m.url || "";
  if (direct) return direct;
  if (mid && /:/.test(mid))
    return `https://e.mail.ru/${encodeURIComponent(fid)}/${encodeURIComponent(
      mid
    )}/`;
  if (mid) return `https://e.mail.ru/message/${encodeURIComponent(mid)}/`;
  return "https://e.mail.ru/messages/inbox/";
}

async function fetchUnreadList(email) {
  let count = 0;
  let list = [];
  let apiOk = false;
  let apiError = null;

  try {
    const token = await fetchCheckerToken(email);
    const url = `https://mailru-checker-api.e.mail.ru/api/v1/messages/status/unread?email=${encodeURIComponent(
      email
    )}&x-email=${encodeURIComponent(email)}&token=${encodeURIComponent(
      token || ""
    )}&limit=50`;
    const r = await fetch(url, { method: "GET", credentials: "include" });
    if (!r.ok) {
      throw new Error("unread list fetch failed " + r.status);
    }
    const j = await r.json().catch(() => ({}));
    if (typeof j?.status === "number" && j.status >= 400) {
      throw new Error("unread list api status " + j.status);
    }
    const arr = j?.body || j?.data || j?.items || j?.messages || [];
    if (Array.isArray(arr)) {
      list = arr.map((m) => {
        const rawFid = m.fid ?? m.folder_id ?? m.folder;
        return {
          id: String(m.id || m.mid || m.message_id || m.msgid || ""),
          subject: m.subject || m.subj || "(без темы)",
          from: normalizeFrom(m),
          link: buildMessageLink(m),
          fid: rawFid != null && String(rawFid).trim() !== "" ? String(rawFid) : "",
        };
      });
      count = list.length;
      apiOk = true;
    }
  } catch (e) {
    apiError = e;
    console.warn("fetchUnreadList list error", e);
  }

  if (!count) {
    try {
      const nav = await fetch("https://portal.mail.ru/NaviData?mac=1", {
        method: "GET",
        credentials: "include",
      });
      if (nav.ok) {
        const text = await nav.text();
        const m = text.match(/"unread":\s*(\d+)/i);
        if (m) {
          count = parseInt(m[1], 10) || 0;
          apiOk = true;
        }
      }
    } catch (e) {
      console.warn("NaviData fallback error", e);
    }
  }

  if (!apiOk && apiError) {
    throw apiError;
  }

  return { count, messages: list };
}

// ---------------- DIRECT API MARK READ (основной способ) ----------------

function parseCleanMessageId(item) {
  const rawId = String(item?.id || "").trim();
  if (rawId) {
    if (rawId.includes(":")) {
      const tail = rawId.split(":").pop().trim();
      if (tail) return tail;
    }
    return rawId;
  }

  const rawHref = String(item?.href || "").trim();
  if (rawHref) {
    let decoded = rawHref;
    try {
      decoded = decodeURIComponent(rawHref);
    } catch {}
    const colonMatch = decoded.match(/\d+:(\d{4,})/);
    if (colonMatch) return colonMatch[1];

    const nums = decoded.match(/\d{8,}/g);
    if (nums?.length) {
      return nums.reduce((a, b) => (b.length >= a.length ? b : a));
    }
  }
  return "";
}

function parseFolderId(item) {
  const rawFid = item?.fid ?? item?.folder ?? item?.folder_id;
  if (rawFid != null && String(rawFid).trim() !== "") {
    const n = Number(rawFid);
    if (Number.isFinite(n)) return n;
  }

  const rawId = String(item?.id || "").trim();
  if (rawId.includes(":")) {
    const head = rawId.split(":")[0].trim();
    if (/^-?\d+$/.test(head)) return Number(head);
  }

  const rawHref = String(item?.href || "").trim();
  if (rawHref) {
    try {
      const pathname = new URL(rawHref).pathname;
      const m = pathname.match(/^\/(-?\d+)\/[^/]+/);
      if (m) return Number(m[1]);
    } catch {}
  }

  return null;
}

async function fetchUnreadViaSearchApi(email, token, limit = 50) {
  const params = new URLSearchParams({
    flags: JSON.stringify({ unread: true }),
    in_excluded_folders: "false",
    offset: "0",
    limit: String(limit),
    extra_suggest_search: "false",
    with_threads: "false",
    all_attaches: "false",
    new_search: "false",
    email,
    htmlencoded: "false",
    token,
    _: String(Date.now()),
  });

  const url = `https://e.mail.ru/api/v1/messages/search?${params.toString()}`;
  const r = await fetch(url, {
    method: "GET",
    credentials: "include",
    headers: {
      Accept: "application/json, text/plain, */*",
      "X-Request-Id": makeRequestId(),
    },
  });

  if (r.status === 400 || r.status === 401 || r.status === 403) {
    const err = new Error(`search API HTTP ${r.status}`);
    err.isAuthError = true;
    throw err;
  }
  if (!r.ok) {
    throw new Error(`search API HTTP ${r.status}`);
  }

  const j = await r.json().catch(() => ({}));
  if (j?.status === 400 || j?.status === 401 || j?.status === 403) {
    const err = new Error(
      `search API body status ${j.status}: ${JSON.stringify(j?.body || "")}`
    );
    err.isAuthError = true;
    throw err;
  }
  if (typeof j?.status === "number" && j.status !== 200) {
    throw new Error(`search API status ${j.status}`);
  }

  const messages = Array.isArray(j?.body?.messages) ? j.body.messages : [];
  const totalFound = Number(j?.body?.found?.count ?? messages.length);
  return { messages, totalFound };
}

async function postMessageMarks(email, token, marksPayload) {
  const body = new URLSearchParams({
    marks: JSON.stringify(marksPayload),
    email,
    htmlencoded: "false",
    token,
  });

  const r = await fetch("https://e.mail.ru/api/v1/messages/marks", {
    method: "POST",
    credentials: "include",
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Request-Id": makeRequestId(),
    },
    body: body.toString(),
  });

  if (r.status === 400 || r.status === 401 || r.status === 403) {
    const err = new Error(`marks API HTTP ${r.status}`);
    err.isAuthError = true;
    throw err;
  }
  if (!r.ok) {
    throw new Error(`marks API HTTP ${r.status}`);
  }

  const j = await r.json().catch(() => ({}));
  if (j?.status === 400 || j?.status === 401 || j?.status === 403) {
    const err = new Error(
      `marks API body status ${j.status}: ${JSON.stringify(j?.body || "")}`
    );
    err.isAuthError = true;
    throw err;
  }
  if (j?.status !== 200) {
    throw new Error(
      `marks API status ${j?.status}: ${JSON.stringify(j?.body || j)}`
    );
  }

  return j;
}

function groupMarksByFolder(entries) {
  const byFolder = new Map();
  for (const { id, folder } of entries) {
    if (!id) continue;
    const f = Number.isFinite(folder) ? folder : 0;
    if (!byFolder.has(f)) byFolder.set(f, new Set());
    byFolder.get(f).add(String(id));
  }

  const marks = [];
  for (const [folder, idSet] of byFolder.entries()) {
    marks.push({
      name: "unread",
      unset: Array.from(idSet),
      folder,
    });
  }
  return marks;
}

async function resolveAccountEmail(preferredEmail) {
  const email = String(preferredEmail || "").trim();
  if (email) return email;
  const { [ACCOUNTS_KEY]: accounts = [] } = await chrome.storage.local.get(
    ACCOUNTS_KEY
  );
  const first = accounts[0];
  return typeof first === "string" ? first : first?.email || "";
}

async function markMessagesReadViaApi(email, items) {
  const resolvedEmail = await resolveAccountEmail(email);
  if (!resolvedEmail) {
    throw new Error("Не указан email аккаунта");
  }

  const parsed = (Array.isArray(items) ? items : [])
    .map((item) => ({
      id: parseCleanMessageId(item),
      folder: parseFolderId(item),
    }))
    .filter((x) => Boolean(x.id));

  if (!parsed.length) {
    throw new Error("Не удалось определить идентификаторы писем");
  }

  return withWebToken(resolvedEmail, async (token) => {
    // Если у части писем не известен номер папки — подтягиваем точные folder из search API
    if (parsed.some((x) => x.folder === null)) {
      const { messages } = await fetchUnreadViaSearchApi(
        resolvedEmail,
        token,
        100
      );
      const folderById = new Map();
      for (const m of messages) {
        if (m?.id && m?.folder != null) {
          const n = Number(m.folder);
          if (Number.isFinite(n)) folderById.set(String(m.id), n);
        }
      }
      for (const x of parsed) {
        if (x.folder === null) {
          x.folder = folderById.has(x.id) ? folderById.get(x.id) : 0;
        }
      }
    }

    const marksPayload = groupMarksByFolder(parsed);
    const resp = await postMessageMarks(resolvedEmail, token, marksPayload);
    return {
      via: "api",
      marked: Array.isArray(resp?.body) ? resp.body.length : parsed.length,
      total: parsed.length,
    };
  });
}

async function markAllReadViaApi(email) {
  const resolvedEmail = await resolveAccountEmail(email);
  if (!resolvedEmail) {
    throw new Error("Не указан email аккаунта");
  }

  return withWebToken(resolvedEmail, async (token) => {
    let totalMarked = 0;
    const maxBatches = 10;

    for (let batch = 0; batch < maxBatches; batch++) {
      const { messages, totalFound } = await fetchUnreadViaSearchApi(
        resolvedEmail,
        token,
        50
      );

      if (!messages.length) break;

      const entries = messages
        .map((m) => ({
          id: String(m?.id || "").trim(),
          folder: Number.isFinite(Number(m?.folder)) ? Number(m.folder) : 0,
        }))
        .filter((x) => Boolean(x.id));

      if (!entries.length) break;

      const marksPayload = groupMarksByFolder(entries);
      const resp = await postMessageMarks(resolvedEmail, token, marksPayload);
      const doneInBatch = Array.isArray(resp?.body)
        ? resp.body.length
        : entries.length;
      totalMarked += doneInBatch;

      if (messages.length < 50 || totalFound <= messages.length) {
        break;
      }
    }

    return { via: "api", marked: totalMarked };
  });
}

// ---------------- FALLBACK MARK READ (скрытая вкладка на случай смены API) ----------------

function waitForTabLoad(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve();
    };

    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") {
        done();
      }
    };

    const onRemoved = (id) => {
      if (id === tabId) done();
    };

    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs
      .get(tabId)
      .then((t) => {
        if (t?.status === "complete") done();
      })
      .catch(done);
  });
}

async function openHiddenTab(url) {
  const tab = await chrome.tabs.create({
    url,
    active: false,
  });

  await waitForTabLoad(tab.id, WAIT_LETTERS_MS);

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const style = document.createElement("style");
        style.textContent = `
          img, picture, video {
            display: none !important;
          }
        `;
        document.documentElement.appendChild(style);
      },
    });
  } catch {}

  return tab.id;
}

function waitForSelector(tabId, selector, timeout = 10000) {
  return chrome.scripting.executeScript({
    target: { tabId },
    func: (selector, timeout) => {
      return new Promise((resolve, reject) => {
        const found = document.querySelector(selector);
        if (found) return resolve(true);

        const obs = new MutationObserver(() => {
          if (document.querySelector(selector)) {
            obs.disconnect();
            clearTimeout(timer);
            resolve(true);
          }
        });

        obs.observe(document.documentElement, {
          childList: true,
          subtree: true,
        });

        const timer = setTimeout(() => {
          obs.disconnect();
          reject(new Error(`Timeout waiting for selector: ${selector}`));
        }, timeout);
      });
    },
    args: [selector, timeout],
  });
}

async function exec(tabId, fn, args = []) {
  return chrome.scripting.executeScript({
    target: { tabId },
    func: fn,
    args,
  });
}

function extractMessageIds(item) {
  const candidates = new Set();
  const rawId = String(item?.id || "").trim();
  if (rawId) {
    candidates.add(rawId);
    if (rawId.includes(":")) {
      const afterColon = rawId.split(":").pop().trim();
      if (afterColon) candidates.add(afterColon);
    }
  }

  const rawHref = String(item?.href || "").trim();
  if (rawHref) {
    let decoded = rawHref;
    try {
      decoded = decodeURIComponent(rawHref);
    } catch {}

    const colonMatch = decoded.match(/(\d+:\d{4,})/);
    if (colonMatch) {
      candidates.add(colonMatch[1]);
      candidates.add(colonMatch[1].split(":")[1]);
    } else {
      try {
        const pathname = new URL(decoded).pathname;
        const segments = pathname.split("/").filter(Boolean);
        const numericSegments = segments.filter((s) => /^\d+$/.test(s));
        if (numericSegments.length) {
          const longest = numericSegments.reduce((a, b) =>
            b.length >= a.length ? b : a
          );
          candidates.add(longest);
        }
      } catch {
        const allNums = decoded.match(/\d+/g);
        if (allNums?.length) {
          const longest = allNums.reduce((a, b) =>
            b.length >= a.length ? b : a
          );
          candidates.add(longest);
        }
      }
    }
  }

  return Array.from(candidates).filter(Boolean);
}

async function markMessagesReadViaTab(items) {
  const targets = (Array.isArray(items) ? items : [])
    .map((item) => extractMessageIds(item))
    .filter((ids) => ids.length > 0);

  if (!targets.length) {
    throw new Error("Не удалось определить идентификаторы писем для пометки");
  }

  const tabId = await openHiddenTab("https://e.mail.ru/search/?q_read=1");

  try {
    await waitForSelector(tabId, "a.llc", WAIT_LETTERS_MS);

    const execRes = await exec(
      tabId,
      async (targetGroups) => {
        function rc(el) {
          [
            "pointerover",
            "pointerenter",
            "mouseover",
            "mouseenter",
            "pointermove",
            "mousemove",
            "pointerdown",
            "mousedown",
            "pointerup",
            "mouseup",
            "click",
          ].forEach((t) =>
            el.dispatchEvent(
              new MouseEvent(t, { bubbles: true, cancelable: true, view: window })
            )
          );
        }

        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

        function findRow(candidates) {
          const rows = Array.from(document.querySelectorAll("a.llc"));
          for (const row of rows) {
            const dataId = row.getAttribute("data-id") || "";
            if (dataId) {
              if (candidates.includes(dataId)) return row;
              if (dataId.includes(":")) {
                const tail = dataId.split(":").pop();
                if (tail && candidates.includes(tail)) return row;
              }
            }

            const href = row.getAttribute("href") || "";
            if (href) {
              let decodedHref = href;
              try {
                decodedHref = decodeURIComponent(href);
              } catch {}
              for (const cid of candidates) {
                if (
                  decodedHref.includes(`/${cid}/`) ||
                  decodedHref.includes(`:${cid}/`) ||
                  decodedHref.endsWith(`/${cid}`) ||
                  decodedHref.endsWith(`:${cid}`) ||
                  decodedHref.includes(`/${cid}?`) ||
                  decodedHref.includes(`:${cid}?`)
                ) {
                  return row;
                }
              }
            }
          }
          return null;
        }

        function findScrollContainer() {
          const firstRow = document.querySelector("a.llc");
          let el = firstRow?.parentElement || null;
          while (el && el !== document.documentElement) {
            const style = getComputedStyle(el);
            if (
              el.scrollHeight > el.clientHeight + 20 &&
              /(auto|scroll)/.test(style.overflowY)
            ) {
              return el;
            }
            el = el.parentElement;
          }
          return document.scrollingElement || document.documentElement;
        }

        const remaining = targetGroups.map((candidates, index) => ({
          index,
          candidates,
          done: false,
        }));

        let marked = 0;
        let alreadyRead = 0;

        async function processVisible() {
          for (const item of remaining) {
            if (item.done) continue;
            const row = findRow(item.candidates);
            if (!row) continue;

            const dot = row.querySelector('aside[title="Пометить прочитанным"]');
            if (dot) {
              row.scrollIntoView({ block: "center" });
              rc(dot);
              item.done = true;
              marked++;
              await sleep(180);
            } else if (
              row.querySelector('aside[title="Пометить непрочитанным"]')
            ) {
              item.done = true;
              alreadyRead++;
            }
          }
        }

        await processVisible();

        if (remaining.some((item) => !item.done)) {
          const scroller = findScrollContainer();
          const maxSteps = 15;
          for (let step = 0; step < maxSteps; step++) {
            if (!remaining.some((item) => !item.done)) break;
            const prevTop = scroller.scrollTop;
            const delta = Math.max(300, Math.floor(scroller.clientHeight * 0.7));
            scroller.scrollTop = prevTop + delta;
            await sleep(350);
            await processVisible();
            if (scroller.scrollTop === prevTop) break;
          }
        }

        const notFound = remaining
          .filter((item) => !item.done)
          .map((item) => item.candidates[0]);

        return {
          via: "tab-fallback",
          ok: marked > 0 || alreadyRead > 0,
          marked,
          alreadyRead,
          total: remaining.length,
          notFound,
        };
      },
      [targets]
    );

    const result = execRes?.[0]?.result;
    if (!result?.ok) {
      throw new Error(
        `Не удалось найти письма в списке Mail.ru: ${JSON.stringify(
          result?.notFound || []
        )}`
      );
    }

    await new Promise((r) => setTimeout(r, MARK_READ_DELAY_MS));
    return result;
  } finally {
    try {
      await chrome.tabs.remove(tabId);
    } catch {}
  }
}

async function markAllReadViaTab(url) {
  const tabId = await openHiddenTab(url);

  try {
    await waitForSelector(tabId, "a.llc", WAIT_LETTERS_MS);
    await waitForSelector(tabId, "[title*='Выделить все']", WAIT_PANEL_MS);

    const r2 = await exec(tabId, () => {
      function rc(el) {
        [
          "pointerover",
          "pointerenter",
          "mouseover",
          "mouseenter",
          "pointermove",
          "mousemove",
          "pointerdown",
          "mousedown",
          "pointerup",
          "mouseup",
          "click",
        ].forEach((t) =>
          el.dispatchEvent(
            new MouseEvent(t, { bubbles: true, cancelable: true, view: window })
          )
        );
      }
      const btn = document.querySelector("[title*='Выделить все']");
      if (!btn) return { ok: false, reason: "select_all not found" };
      rc(btn);
      return { ok: true };
    });

    if (!r2?.[0]?.result?.ok) {
      throw new Error(r2?.[0]?.result?.reason || "select_all failed");
    }

    await waitForSelector(tabId, ".button2_status_read", WAIT_PANEL_MS);

    const r3 = await exec(tabId, () => {
      function rc(el) {
        [
          "pointerover",
          "pointerenter",
          "mouseover",
          "mouseenter",
          "pointermove",
          "mousemove",
          "pointerdown",
          "mousedown",
          "pointerup",
          "mouseup",
          "click",
        ].forEach((t) =>
          el.dispatchEvent(
            new MouseEvent(t, { bubbles: true, cancelable: true, view: window })
          )
        );
      }
      const btn = document.querySelector(".button2_status_read");
      if (!btn) return { ok: false, reason: "read btn not found" };
      rc(btn);
      return { ok: true };
    });

    if (!r3?.[0]?.result?.ok) {
      throw new Error(r3?.[0]?.result?.reason || "read btn failed");
    }

    await new Promise((r) => setTimeout(r, MARK_READ_DELAY_MS));
    return { via: "tab-fallback" };
  } finally {
    try {
      await chrome.tabs.remove(tabId);
    } catch {}
  }
}

// ---------------- messaging ----------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === "getState") {
        const { [ACCOUNTS_KEY]: accounts = [] } =
          await chrome.storage.local.get(ACCOUNTS_KEY);
        const { [LAST_MESSAGES_KEY]: cache = {} } =
          await chrome.storage.local.get(LAST_MESSAGES_KEY);
        sendResponse({ accounts, cache });
      } else if (msg?.type === "markRead") {
        try {
          let details = null;
          // ▶️ Групповая пометка выделенных писем
          if (Array.isArray(msg.items) && msg.items.length > 0) {
            try {
              details = await markMessagesReadViaApi(msg.email, msg.items);
            } catch (apiErr) {
              console.warn("markMessagesReadViaApi fallback:", apiErr);
              details = await markMessagesReadViaTab(msg.items);
            }
          }
          // ▶️ 1 письмо
          else if (msg.href || msg.id) {
            const single = [
              {
                id: msg.id || "",
                fid: msg.fid ?? "",
                href: msg.href || "",
              },
            ];
            try {
              details = await markMessagesReadViaApi(msg.email, single);
            } catch (apiErr) {
              console.warn("markMessagesReadViaApi (single) fallback:", apiErr);
              details = await markMessagesReadViaTab(single);
            }
          }
          // ▶️ Все письма
          else {
            try {
              details = await markAllReadViaApi(msg.email);
            } catch (apiErr) {
              console.warn("markAllReadViaApi fallback:", apiErr);
              details = await markAllReadViaTab(
                "https://e.mail.ru/search/?q_read=1"
              );
            }
          }

          await pollAll(true);
          sendResponse({ ok: true, details });
        } catch (e) {
          console.error("markRead FAILED:", e);
          sendResponse({ ok: false, error: String(e?.message || e) });
        }
      } else if (msg?.type === "addAccount") {
        const email = String(msg.email || "").trim();
        if (!email) {
          sendResponse({ ok: false, error: "Пустой email" });
          return;
        }
        const { [ACCOUNTS_KEY]: accounts = [] } =
          await chrome.storage.local.get(ACCOUNTS_KEY);
        if (
          !accounts.some(
            (a) =>
              String(typeof a === "string" ? a : a.email).toLowerCase() ===
              email.toLowerCase()
          )
        ) {
          accounts.push({ email });
        }
        await chrome.storage.local.set({ [ACCOUNTS_KEY]: accounts });
        await pollAll(true);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: "Unknown message type" });
      }
    } catch (e) {
      console.error("Message handler error:", e);
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();

  return true;
});
