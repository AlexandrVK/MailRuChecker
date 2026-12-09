// background.js (MV3 service worker) — Mail.ru Checker v1.1.0
importScripts("api_learner.js");

const POLL_PERIOD_MINUTES = 0.5;         // минимум для chrome.alarms в Chrome 120+ (30 сек)
const WEB_TOKEN_TTL_MS = 10 * 60 * 1000; // 10 минут кэша веб-токена
const MARK_READ_DELAY_MS = 2000;         // пауза в fallback-режиме перед закрытием вкладки
const WAIT_LETTERS_MS = 20000;           // ожидание загрузки списка писем (a.llc) в fallback
const WAIT_PANEL_MS = 10000;             // ожидание панели "Выделить все" / "Прочитать" в fallback

const ACCOUNTS_KEY = "accounts";
const LAST_MESSAGES_KEY = "lastMessages";
const LEARNED_API_PROFILE_KEY = "learnedApiProfile";
const DNR_API_HEADERS_RULE_ID = 1001;

const FALLBACK_BUNDLED_PROFILE = {
  schemaVersion: 1,
  mark: {
    method: "POST",
    url: "https://e.mail.ru/api/v1/messages/marks",
    query: {},
    headers: {
      accept: "application/json, text/plain, */*",
      "content-type": "application/x-www-form-urlencoded",
      "x-request-id": "{{UUID}}",
    },
    bodyFormat: "form",
    body: {
      marks: {
        __jsonString: true,
        value: {
          __repeatByFolder: {
            name: "unread",
            unset: "{{IDS}}",
            folder: "{{FOLDER_NUM}}",
          },
        },
      },
      email: "{{EMAIL}}",
      htmlencoded: "false",
      token: "{{TOKEN}}",
    },
    successStatusPath: ["status"],
    successStatusValue: 200,
  },
  search: {
    method: "GET",
    url: "https://e.mail.ru/api/v1/messages/search",
    query: {
      flags: '{"unread":true}',
      in_excluded_folders: "false",
      offset: "0",
      limit: "{{LIMIT}}",
      extra_suggest_search: "false",
      with_threads: "false",
      all_attaches: "false",
      new_search: "false",
      email: "{{EMAIL}}",
      htmlencoded: "false",
      token: "{{TOKEN}}",
      _: "{{TS}}",
    },
    headers: {
      accept: "application/json, text/plain, */*",
      "x-request-id": "{{UUID}}",
    },
    messagesPath: ["body", "messages"],
    totalPath: ["body", "found", "count"],
    idField: "id",
    folderField: "folder",
  },
};

let activePollPromise = null;
let dnrRuleReady = false;
let bundledProfileCache = null;
const webTokenCache = new Map(); // emailLower -> { token, ts }

function ensureAlarm() {
  chrome.alarms.create("mailru.check", {
    periodInMinutes: POLL_PERIOD_MINUTES,
    delayInMinutes: 0.1,
  });
}

// Гарантирует заголовки Origin/Referer при прямых запросах расширения к e.mail.ru/api/*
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
            urlFilter: "||e.mail.ru/api/",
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

async function loadBundledApiProfile() {
  if (bundledProfileCache) return bundledProfileCache;
  try {
    const res = await fetch(chrome.runtime.getURL("api_profile.json"));
    if (res.ok) {
      const parsed = await res.json();
      if (parsed && typeof parsed === "object" && parsed.mark) {
        bundledProfileCache = MailRuApiLearner.stripRuntimeMeta(parsed);
        return bundledProfileCache;
      }
    }
  } catch (e) {
    console.warn("loadBundledApiProfile warning:", e);
  }
  bundledProfileCache = MailRuApiLearner.stripRuntimeMeta(
    FALLBACK_BUNDLED_PROFILE
  );
  return bundledProfileCache;
}

async function getApiProfileState() {
  const bundled = await loadBundledApiProfile();
  const stored = await chrome.storage.local.get(LEARNED_API_PROFILE_KEY);
  const rawLearned = stored?.[LEARNED_API_PROFILE_KEY] || null;
  const learned = rawLearned
    ? MailRuApiLearner.stripRuntimeMeta(rawLearned)
    : null;

  if (learned && MailRuApiLearner.profilesAreEqual(learned, bundled)) {
    // Пользователь уже перенёс обновлённый api_profile.json в папку проекта
    chrome.storage.local.remove(LEARNED_API_PROFILE_KEY).catch(() => {});
    return { bundled, learned: null, hasUpdate: false };
  }

  return {
    bundled,
    learned,
    hasUpdate: Boolean(learned),
  };
}

async function getProfilesToTry() {
  const { bundled, learned } = await getApiProfileState();
  const list = [];
  if (learned) list.push({ source: "learned", profile: learned });
  list.push({ source: "bundled", profile: bundled });
  return list;
}

async function learnAndSaveApiProfile(captures, { email, targetIds }) {
  try {
    if (!Array.isArray(captures) || !captures.length) return false;
    const { bundled, learned } = await getApiProfileState();
    const baseProfile = learned || bundled;
    const nextProfile = MailRuApiLearner.learnProfileFromCaptures(
      captures,
      baseProfile,
      { email, targetIds }
    );
    if (!nextProfile) return false;

    const cleanNext = MailRuApiLearner.stripRuntimeMeta(nextProfile);
    if (MailRuApiLearner.profilesAreEqual(cleanNext, bundled)) {
      await chrome.storage.local.remove(LEARNED_API_PROFILE_KEY);
      return false;
    }

    await chrome.storage.local.set({
      [LEARNED_API_PROFILE_KEY]: cleanNext,
    });
    return true;
  } catch (e) {
    console.warn("learnAndSaveApiProfile warning:", e);
    return false;
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.remove("snifferLogs").catch(() => {});
  bundledProfileCache = null;
  ensureApiHeaderRule();
  ensureAlarm();
  getApiProfileState().catch(() => {});
  pollAll();
});

chrome.runtime.onStartup.addListener(() => {
  ensureApiHeaderRule();
  ensureAlarm();
  getApiProfileState().catch(() => {});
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

// ---------------- DIRECT API MARK READ (по профилю api_profile.json / learned) ----------------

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

async function executeSearchByProfile(profile, email, token, limit = 50) {
  const searchTpl = profile?.search;
  const req = MailRuApiLearner.renderSearchRequest(searchTpl, {
    email,
    token,
    limit,
  });

  const r = await fetch(req.url, {
    method: req.method,
    credentials: "include",
    headers: req.headers,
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

  const rawMessages = MailRuApiLearner.getByPath(
    j,
    searchTpl.messagesPath || ["body", "messages"]
  );
  const messages = Array.isArray(rawMessages) ? rawMessages : [];
  const totalRaw = searchTpl.totalPath
    ? MailRuApiLearner.getByPath(j, searchTpl.totalPath)
    : undefined;
  const totalFound = Number.isFinite(Number(totalRaw))
    ? Number(totalRaw)
    : messages.length;

  const idField = searchTpl.idField || "id";
  const folderField = searchTpl.folderField || "folder";

  return {
    messages: messages.map((m) => ({
      id: String(m?.[idField] ?? m?.id ?? "").trim(),
      folder: Number.isFinite(Number(m?.[folderField] ?? m?.folder))
        ? Number(m?.[folderField] ?? m?.folder)
        : 0,
    })),
    totalFound,
  };
}

async function executeMarkByProfile(profile, email, token, entries) {
  const markTpl = profile?.mark;
  const req = MailRuApiLearner.renderMarkRequest(markTpl, {
    email,
    token,
    entries,
  });

  const r = await fetch(req.url, {
    method: req.method,
    credentials: "include",
    headers: req.headers,
    body: req.body,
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

  if (Array.isArray(markTpl.successStatusPath) && markTpl.successStatusPath.length) {
    const actual = MailRuApiLearner.getByPath(j, markTpl.successStatusPath);
    const expected = markTpl.successStatusValue ?? 200;
    if (actual !== expected) {
      throw new Error(
        `marks API unexpected status ${actual}: ${JSON.stringify(j?.body || j)}`
      );
    }
  } else if (typeof j?.status === "number" && (j.status < 200 || j.status >= 300)) {
    throw new Error(
      `marks API status ${j.status}: ${JSON.stringify(j?.body || j)}`
    );
  }

  return j;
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

  const baseEntries = (Array.isArray(items) ? items : [])
    .map((item) => ({
      id: parseCleanMessageId(item),
      folder: parseFolderId(item),
    }))
    .filter((x) => Boolean(x.id));

  if (!baseEntries.length) {
    throw new Error("Не удалось определить идентификаторы писем");
  }

  const candidates = await getProfilesToTry();
  let lastError = null;

  for (const { source, profile } of candidates) {
    try {
      return await withWebToken(resolvedEmail, async (token) => {
        const parsed = baseEntries.map((x) => ({ ...x }));
        if (parsed.some((x) => x.folder === null)) {
          const { messages } = await executeSearchByProfile(
            profile,
            resolvedEmail,
            token,
            100
          );
          const folderById = new Map();
          for (const m of messages) {
            if (m.id) folderById.set(m.id, m.folder);
          }
          for (const x of parsed) {
            if (x.folder === null) {
              x.folder = folderById.has(x.id) ? folderById.get(x.id) : 0;
            }
          }
        }

        const resp = await executeMarkByProfile(
          profile,
          resolvedEmail,
          token,
          parsed
        );
        return {
          via: `api:${source}`,
          marked: Array.isArray(resp?.body) ? resp.body.length : parsed.length,
          total: parsed.length,
        };
      });
    } catch (e) {
      lastError = e;
    }
  }

  throw lastError || new Error("markMessagesReadViaApi failed");
}

async function markAllReadViaApi(email) {
  const resolvedEmail = await resolveAccountEmail(email);
  if (!resolvedEmail) {
    throw new Error("Не указан email аккаунта");
  }

  const candidates = await getProfilesToTry();
  let lastError = null;

  for (const { source, profile } of candidates) {
    try {
      return await withWebToken(resolvedEmail, async (token) => {
        let totalMarked = 0;
        const maxBatches = 10;

        for (let batch = 0; batch < maxBatches; batch++) {
          const { messages, totalFound } = await executeSearchByProfile(
            profile,
            resolvedEmail,
            token,
            50
          );

          const entries = messages.filter((x) => Boolean(x.id));
          if (!entries.length) break;

          const resp = await executeMarkByProfile(
            profile,
            resolvedEmail,
            token,
            entries
          );
          const doneInBatch = Array.isArray(resp?.body)
            ? resp.body.length
            : entries.length;
          totalMarked += doneInBatch;

          if (messages.length < 50 || totalFound <= messages.length) {
            break;
          }
        }

        return { via: `api:${source}`, marked: totalMarked };
      });
    } catch (e) {
      lastError = e;
    }
  }

  throw lastError || new Error("markAllReadViaApi failed");
}

// ---------------- FALLBACK MARK READ + AUTO-LEARN (скрытая вкладка) ----------------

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

// Одноразовый перехватчик fetch/XHR строго внутри временной скрытой вкладки (world: MAIN)
async function installTabApiRecorder(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => {
        if (window.__mrApiLearnerInstalled) return;
        window.__mrApiLearnerInstalled = true;
        window.__mrApiLearnerCaptures = [];

        const MAX_CAPTURES = 40;
        const MAX_BODY = 16000;
        const MAX_RESP = 64000;
        const IGNORE_RE =
          /xray|radar|counter|pixel|sentry|adman|filin\.mail\.ru|\.(png|jpe?g|gif|webp|svg|ico|woff2?|css|js)(\?|$)/i;

        function shouldRecord(url, method) {
          if (!url || IGNORE_RE.test(url)) return false;
          let u;
          try {
            u = new URL(url, location.href);
          } catch {
            return false;
          }
          if (!/(^|\.)mail\.ru$/i.test(u.hostname)) return false;
          if (!/\/api\//i.test(u.pathname)) return false;
          const m = String(method || "GET").toUpperCase();
          return m !== "GET" || /search|unread|status|message|thread/i.test(u.pathname + u.search);
        }

        function pushCapture(item) {
          if (window.__mrApiLearnerCaptures.length >= MAX_CAPTURES) return;
          window.__mrApiLearnerCaptures.push(item);
        }

        function serializeBodySync(body) {
          if (body == null) return "";
          if (typeof body === "string") return body.slice(0, MAX_BODY);
          if (body instanceof URLSearchParams) {
            return body.toString().slice(0, MAX_BODY);
          }
          if (typeof FormData !== "undefined" && body instanceof FormData) {
            const sp = new URLSearchParams();
            body.forEach((v, k) => {
              if (typeof v === "string") sp.append(k, v);
            });
            return sp.toString().slice(0, MAX_BODY);
          }
          return "";
        }

        function collectHeaders(h) {
          const out = {};
          if (!h) return out;
          try {
            if (h instanceof Headers) {
              h.forEach((v, k) => {
                out[k.toLowerCase()] = String(v);
              });
            } else if (Array.isArray(h)) {
              for (const pair of h) {
                if (Array.isArray(pair) && pair.length >= 2) {
                  out[String(pair[0]).toLowerCase()] = String(pair[1]);
                }
              }
            } else if (typeof h === "object") {
              for (const [k, v] of Object.entries(h)) {
                out[k.toLowerCase()] = String(v);
              }
            }
          } catch {}
          return out;
        }

        const origFetch = window.fetch;
        if (typeof origFetch === "function") {
          window.fetch = function (input, init) {
            let url = "";
            let method = "GET";
            let headers = {};
            let body = "";
            try {
              if (typeof input === "string") url = input;
              else if (input instanceof URL) url = input.href;
              else if (input && typeof input === "object") {
                url = input.url || "";
                if (input.method) method = input.method;
                if (input.headers) headers = collectHeaders(input.headers);
              }
              if (init && typeof init === "object") {
                if (init.method) method = init.method;
                if (init.headers) {
                  headers = { ...headers, ...collectHeaders(init.headers) };
                }
                if ("body" in init) body = serializeBodySync(init.body);
              }
            } catch {}

            const absUrl = (() => {
              try {
                return new URL(url, location.href).href;
              } catch {
                return url;
              }
            })();
            const rec = shouldRecord(absUrl, method);
            const p = origFetch.apply(this, arguments);
            if (!rec) return p;

            p.then(async (resp) => {
              let responseText = "";
              try {
                responseText = (await resp.clone().text()).slice(0, MAX_RESP);
              } catch {}
              pushCapture({
                method: String(method || "GET").toUpperCase(),
                url: absUrl,
                headers,
                body,
                status: resp.status,
                response: responseText,
              });
            }).catch(() => {});

            return p;
          };
        }

        const origOpen = XMLHttpRequest.prototype.open;
        const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
        const origSend = XMLHttpRequest.prototype.send;

        XMLHttpRequest.prototype.open = function (method, url) {
          this.__mrLearn = {
            method: String(method || "GET").toUpperCase(),
            url: String(url || ""),
            headers: {},
          };
          return origOpen.apply(this, arguments);
        };

        XMLHttpRequest.prototype.setRequestHeader = function (name, val) {
          if (this.__mrLearn) {
            this.__mrLearn.headers[String(name).toLowerCase()] = String(val);
          }
          return origSetHeader.apply(this, arguments);
        };

        XMLHttpRequest.prototype.send = function (body) {
          const meta = this.__mrLearn;
          if (meta) {
            const absUrl = (() => {
              try {
                return new URL(meta.url, location.href).href;
              } catch {
                return meta.url;
              }
            })();
            if (shouldRecord(absUrl, meta.method)) {
              const serialized = serializeBodySync(body);
              this.addEventListener("loadend", () => {
                let responseText = "";
                try {
                  if (!this.responseType || this.responseType === "text") {
                    responseText = String(this.responseText || "").slice(
                      0,
                      MAX_RESP
                    );
                  } else if (this.responseType === "json" && this.response != null) {
                    responseText = JSON.stringify(this.response).slice(
                      0,
                      MAX_RESP
                    );
                  }
                } catch {}
                pushCapture({
                  method: meta.method,
                  url: absUrl,
                  headers: meta.headers,
                  body: serialized,
                  status: this.status,
                  response: responseText,
                });
              });
            }
          }
          return origSend.apply(this, arguments);
        };
      },
    });
  } catch (e) {
    console.warn("installTabApiRecorder warning:", e);
  }
}

async function collectTabApiCaptures(tabId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () =>
        Array.isArray(window.__mrApiLearnerCaptures)
          ? window.__mrApiLearnerCaptures
          : [],
    });
    return Array.isArray(res?.[0]?.result) ? res[0].result : [];
  } catch {
    return [];
  }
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

async function markMessagesReadViaTab(items, email) {
  const targets = (Array.isArray(items) ? items : [])
    .map((item) => extractMessageIds(item))
    .filter((ids) => ids.length > 0);

  if (!targets.length) {
    throw new Error("Не удалось определить идентификаторы писем для пометки");
  }

  const resolvedEmail = await resolveAccountEmail(email);
  const tabId = await openHiddenTab("https://e.mail.ru/search/?q_read=1");

  try {
    await waitForSelector(tabId, "a.llc", WAIT_LETTERS_MS);
    await installTabApiRecorder(tabId);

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
        const clickedIds = [];

        async function processVisible() {
          for (const item of remaining) {
            if (item.done) continue;
            const row = findRow(item.candidates);
            if (!row) continue;

            const dot = row.querySelector('aside[title="Пометить прочитанным"]');
            if (dot) {
              const rowDataId = row.getAttribute("data-id") || item.candidates[0];
              if (rowDataId) clickedIds.push(rowDataId);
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
          clickedIds,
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

    // Анализируем перехваченный запрос и при необходимости обновляем профиль API
    const captures = await collectTabApiCaptures(tabId);
    const targetIds = [
      ...(result.clickedIds || []),
      ...targets.flat(),
    ];
    await learnAndSaveApiProfile(captures, {
      email: resolvedEmail,
      targetIds,
    });

    return result;
  } finally {
    try {
      await chrome.tabs.remove(tabId);
    } catch {}
  }
}

async function markAllReadViaTab(url, email) {
  const resolvedEmail = await resolveAccountEmail(email);
  const tabId = await openHiddenTab(url);

  try {
    await waitForSelector(tabId, "a.llc", WAIT_LETTERS_MS);
    await installTabApiRecorder(tabId);

    // Собираем ID видимых непрочитанных писем для точного сопоставления в анализаторе
    const idsRes = await exec(tabId, () =>
      Array.from(document.querySelectorAll("a.llc"))
        .map((row) => row.getAttribute("data-id") || "")
        .filter(Boolean)
    );
    const visibleIds = Array.isArray(idsRes?.[0]?.result)
      ? idsRes[0].result
      : [];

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

    const captures = await collectTabApiCaptures(tabId);
    await learnAndSaveApiProfile(captures, {
      email: resolvedEmail,
      targetIds: visibleIds,
    });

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
        const { hasUpdate } = await getApiProfileState();
        sendResponse({ accounts, cache, hasLearnedApiUpdate: hasUpdate });
      } else if (msg?.type === "getLearnedApiProfile") {
        const { learned, bundled, hasUpdate } = await getApiProfileState();
        sendResponse({
          ok: true,
          hasUpdate,
          profile: learned || bundled,
        });
      } else if (msg?.type === "markRead") {
        try {
          let details = null;
          // ▶️ Групповая пометка выделенных писем
          if (Array.isArray(msg.items) && msg.items.length > 0) {
            try {
              details = await markMessagesReadViaApi(msg.email, msg.items);
            } catch (apiErr) {
              console.warn("markMessagesReadViaApi fallback:", apiErr);
              details = await markMessagesReadViaTab(msg.items, msg.email);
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
              details = await markMessagesReadViaTab(single, msg.email);
            }
          }
          // ▶️ Все письма
          else {
            try {
              details = await markAllReadViaApi(msg.email);
            } catch (apiErr) {
              console.warn("markAllReadViaApi fallback:", apiErr);
              details = await markAllReadViaTab(
                "https://e.mail.ru/search/?q_read=1",
                msg.email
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
