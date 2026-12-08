// background.js (MV3 service worker) — Mail.ru Checker
// ✔ показывает точное число непрочитанных (бейдж)
// ✔ формирует прямые ссылки на письма (fid/id формат)
// ✔ "точка" помечает одно письмо, групповая операция — выделенные письма, "Прочитать все" — все письма
// ✔ использует рабочий checker-API с токеном
// ✔ если данные успешно получены — ставит активные иконки

const POLL_PERIOD_MINUTES = 0.5;   // минимум для chrome.alarms в Chrome 120+ (30 сек)
const MARK_READ_DELAY_MS = 2000;   // пауза после клика "Прочитать" перед закрытием вкладки
const WAIT_LETTERS_MS    = 20000;  // ожидание загрузки списка писем (a.llc)
const WAIT_PANEL_MS      = 10000;  // ожидание появления панели "Выделить все" / "Прочитать"

const ACCOUNTS_KEY = "accounts";
const LAST_MESSAGES_KEY = "lastMessages";

let activePollPromise = null;

function ensureAlarm() {
  chrome.alarms.create("mailru.check", {
    periodInMinutes: POLL_PERIOD_MINUTES,
    delayInMinutes: 0.1,
  });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  pollAll();
});

chrome.runtime.onStartup.addListener(() => {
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
      console.error("pollAll error: нет подключенных аккаунтов");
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
      console.error("pollAll error: не удалось подключиться к mail.ru");
      await chrome.action.setBadgeText({ text: "" });
      await chrome.action.setIcon({ path: "img/ico_panel.png" });
    } else {
      // успешное подключение — всегда иконка activ, даже если писем 0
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

// ---- Mail.ru checker API ----
async function fetchToken(email) {
  const url = `https://mailru-checker-api.e.mail.ru/api/v1/tokens?email=${encodeURIComponent(
    email
  )}&x-email=${encodeURIComponent(email)}`;
  const r = await fetch(url, { method: "GET", credentials: "include" });
  if (!r.ok) throw new Error("token fetch failed " + r.status);
  const j = await r.json().catch(() => ({}));
  if (typeof j?.status === "number" && j.status >= 400) {
    throw new Error("token api status " + j.status);
  }
  return j?.body?.token || j?.token || null;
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
  const fid = String(m.fid ?? m.folder_id ?? m.folder ?? "5");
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
    const token = await fetchToken(email);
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
      list = arr.map((m) => ({
        id: String(m.id || m.mid || m.message_id || m.msgid || ""),
        subject: m.subject || m.subj || "(без темы)",
        from: normalizeFrom(m),
        link: buildMessageLink(m),
        fid: String(m.fid ?? m.folder_id ?? m.folder ?? "5"),
      }));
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

// ---------------- MARK READ SERVICE ----------------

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

  // ⚡ отключаем изображения (ускорение)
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

// Извлекает все возможные идентификаторы письма без ложного захвата номера папки (fid)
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

// ✅ Пометка одного или нескольких выбранных писем в одной скрытой вкладке
async function markMessagesRead(items) {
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

        // Первый проход — без прокрутки
        await processVisible();

        // Если часть выбранных писем ниже в виртуализированном списке — прокручиваем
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

    // ждём пока Mail.ru применит изменения перед закрытием вкладки
    await new Promise((r) => setTimeout(r, MARK_READ_DELAY_MS));
    return result;
  } finally {
    try {
      await chrome.tabs.remove(tabId);
    } catch {}
  }
}

async function markAllReadInList(url) {
  const tabId = await openHiddenTab(url);

  try {
    await waitForSelector(tabId, "a.llc", WAIT_LETTERS_MS);

    // кликаем "Выделить все" — выделяются все письма, появляется панель "Прочитать"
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

    // ждём кнопку "Прочитать" (появляется после выделения всех)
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

    // ждём пока Mail.ru применит изменение перед закрытием вкладки
    await new Promise((r) => setTimeout(r, MARK_READ_DELAY_MS));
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
            details = await markMessagesRead(msg.items);
          }
          // ▶️ 1 письмо — пришёл href / id
          else if (msg.href || msg.id) {
            details = await markMessagesRead([
              { id: msg.id || "", href: msg.href || "" },
            ]);
          }
          // ▶️ Все письма
          else {
            await markAllReadInList("https://e.mail.ru/search/?q_read=1");
          }

          // сначала принудительно обновляем кэш и бейдж, потом отвечаем popup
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
