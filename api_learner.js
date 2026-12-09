// api_learner.js — Шаблонизация, исполнение и автокоррекция API-профиля Mail.ru
(function (root) {
  "use strict";

  const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const IGNORED_API_URL_RE =
    /xray|metrics|radar|counter|pixel|sentry|adman|telemetry|\/utils\/|\/log/i;
  const TOKEN_KEY_RE = /^(token|csrf|csrf_token|x-csrf-token|api_token|access_token)$/i;
  const EMAIL_KEY_RE = /^(email|x-email|user_email|account)$/i;
  const FOLDER_KEY_RE = /^(folder|folder_id|folderId|fid)$/i;
  const SKIP_HEADERS = new Set([
    "cookie",
    "content-length",
    "origin",
    "referer",
    "user-agent",
    "host",
    "sec-ch-ua",
    "sec-ch-ua-mobile",
    "sec-ch-ua-platform",
    "sec-fetch-dest",
    "sec-fetch-mode",
    "sec-fetch-site",
  ]);

  function makeUuid() {
    try {
      if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
    } catch {}
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function getByPath(obj, path) {
    if (!obj || !Array.isArray(path)) return undefined;
    let cur = obj;
    for (const seg of path) {
      if (cur == null || typeof cur !== "object") return undefined;
      cur = cur[seg];
    }
    return cur;
  }

  // ---- Каноническое сравнение профилей ----

  function stripRuntimeMeta(profile) {
    if (!profile || typeof profile !== "object") return null;
    const out = {
      schemaVersion: Number(profile.schemaVersion) || 1,
    };
    if (profile.mark) out.mark = profile.mark;
    if (profile.search) out.search = profile.search;
    return out;
  }

  function canonicalize(value) {
    if (Array.isArray(value)) {
      return value.map(canonicalize);
    }
    if (value && typeof value === "object") {
      const sorted = {};
      for (const k of Object.keys(value).sort()) {
        sorted[k] = canonicalize(value[k]);
      }
      return sorted;
    }
    return value;
  }

  function profilesAreEqual(a, b) {
    const ca = stripRuntimeMeta(a);
    const cb = stripRuntimeMeta(b);
    if (!ca || !cb) return false;
    return JSON.stringify(canonicalize(ca)) === JSON.stringify(canonicalize(cb));
  }

  // ---- Рендер шаблонов запросов ----

  function replaceScalarPlaceholders(value, ctx) {
    if (typeof value !== "string") return value;
    if (value === "{{IDS}}") return ctx.allIds || [];
    if (value === "{{FOLDER_NUM}}") {
      const n = Number(ctx.folder);
      return Number.isFinite(n) ? n : 0;
    }
    if (value === "{{FOLDER_STR}}") {
      return String(ctx.folder ?? 0);
    }
    return value
      .replace(/\{\{EMAIL\}\}/g, String(ctx.email ?? ""))
      .replace(/\{\{TOKEN\}\}/g, String(ctx.token ?? ""))
      .replace(/\{\{TS\}\}/g, String(ctx.ts ?? Date.now()))
      .replace(/\{\{UUID\}\}/g, () => makeUuid())
      .replace(/\{\{LIMIT\}\}/g, String(ctx.limit ?? 50))
      .replace(/\{\{FOLDER_NUM\}\}/g, String(Number.isFinite(Number(ctx.folder)) ? Number(ctx.folder) : 0))
      .replace(/\{\{FOLDER_STR\}\}/g, String(ctx.folder ?? 0));
  }

  function renderTemplateValue(node, ctx) {
    if (node == null) return node;
    if (typeof node === "string") {
      return replaceScalarPlaceholders(node, ctx);
    }
    if (Array.isArray(node)) {
      return node.map((item) => renderTemplateValue(item, ctx));
    }
    if (typeof node === "object") {
      if (node.__jsonString && "value" in node) {
        const rendered = renderTemplateValue(node.value, ctx);
        return JSON.stringify(rendered);
      }
      if ("__repeatByFolder" in node) {
        const itemTpl = node.__repeatByFolder;
        const groups = Array.isArray(ctx.folderGroups) ? ctx.folderGroups : [];
        return groups.map((g) =>
          renderTemplateValue(itemTpl, {
            ...ctx,
            allIds: g.ids,
            folder: g.folder,
          })
        );
      }
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = renderTemplateValue(v, ctx);
      }
      return out;
    }
    return node;
  }

  function buildUrlWithQuery(baseUrl, queryTpl, ctx) {
    const u = new URL(baseUrl);
    if (queryTpl && typeof queryTpl === "object") {
      for (const [k, v] of Object.entries(queryTpl)) {
        if (v == null) continue;
        const rendered = renderTemplateValue(v, ctx);
        u.searchParams.set(
          k,
          typeof rendered === "string" ? rendered : JSON.stringify(rendered)
        );
      }
    }
    return u.href;
  }

  function buildHeaders(headersTpl, ctx) {
    const out = {};
    if (headersTpl && typeof headersTpl === "object") {
      for (const [k, v] of Object.entries(headersTpl)) {
        if (v == null) continue;
        out[k] = String(renderTemplateValue(v, ctx));
      }
    }
    return out;
  }

  function groupEntriesByFolder(entries) {
    const byFolder = new Map();
    for (const item of entries || []) {
      const id = String(item?.id || "").trim();
      if (!id) continue;
      const f = Number.isFinite(Number(item?.folder)) ? Number(item.folder) : 0;
      if (!byFolder.has(f)) byFolder.set(f, new Set());
      byFolder.get(f).add(id);
    }
    const groups = [];
    for (const [folder, idSet] of byFolder.entries()) {
      groups.push({ folder, ids: Array.from(idSet) });
    }
    return groups;
  }

  function renderMarkRequest(markTpl, { email, token, entries }) {
    if (!markTpl?.url || !markTpl?.method) {
      throw new Error("Некорректный шаблон mark API");
    }
    const folderGroups = groupEntriesByFolder(entries);
    const allIds = folderGroups.flatMap((g) => g.ids);
    if (!allIds.length) {
      throw new Error("Нет идентификаторов писем для mark API");
    }

    const ctx = {
      email,
      token,
      ts: Date.now(),
      folderGroups,
      allIds,
      folder: folderGroups[0]?.folder ?? 0,
    };

    const url = buildUrlWithQuery(markTpl.url, markTpl.query, ctx);
    const headers = buildHeaders(markTpl.headers, ctx);
    const method = String(markTpl.method).toUpperCase();

    let body = undefined;
    if (method !== "GET" && method !== "HEAD" && markTpl.body != null) {
      const format = markTpl.bodyFormat || "form";
      if (format === "form") {
        const renderedObj = renderTemplateValue(markTpl.body, ctx);
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(renderedObj || {})) {
          params.set(k, typeof v === "string" ? v : JSON.stringify(v));
        }
        body = params.toString();
        if (!hasHeaderCaseInsensitive(headers, "content-type")) {
          headers["content-type"] = "application/x-www-form-urlencoded";
        }
      } else if (format === "json") {
        const renderedObj = renderTemplateValue(markTpl.body, ctx);
        body = JSON.stringify(renderedObj);
        if (!hasHeaderCaseInsensitive(headers, "content-type")) {
          headers["content-type"] = "application/json";
        }
      } else {
        const renderedRaw = renderTemplateValue(markTpl.body, ctx);
        body =
          typeof renderedRaw === "string"
            ? renderedRaw
            : JSON.stringify(renderedRaw);
      }
    }

    return { url, method, headers, body, allIds };
  }

  function renderSearchRequest(searchTpl, { email, token, limit = 50 }) {
    if (!searchTpl?.url) {
      throw new Error("Некорректный шаблон search API");
    }
    const ctx = {
      email,
      token,
      limit,
      ts: Date.now(),
    };
    const url = buildUrlWithQuery(searchTpl.url, searchTpl.query, ctx);
    const headers = buildHeaders(searchTpl.headers, ctx);
    const method = String(searchTpl.method || "GET").toUpperCase();
    return { url, method, headers };
  }

  function hasHeaderCaseInsensitive(headers, targetLower) {
    return Object.keys(headers || {}).some(
      (k) => k.toLowerCase() === targetLower
    );
  }

  // ---- Анализ перехваченных запросов и построение шаблона ----

  function tryParseJson(str) {
    if (typeof str !== "string") return { ok: false, value: null };
    const trimmed = str.trim();
    if (
      !(
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      )
    ) {
      return { ok: false, value: null };
    }
    try {
      return { ok: true, value: JSON.parse(trimmed) };
    } catch {
      return { ok: false, value: null };
    }
  }

  function normalizeCapturedId(id) {
    const s = String(id || "").trim();
    if (!s) return "";
    return s.includes(":") ? s.split(":").pop().trim() : s;
  }

  function isEmailMatch(val, email) {
    if (!email || typeof val !== "string") return false;
    return val.trim().toLowerCase() === email.trim().toLowerCase();
  }

  function isLikelyToken(key, val, knownTokens) {
    if (typeof val !== "string" || !val) return false;
    if (knownTokens && knownTokens.has(val)) return true;
    if (TOKEN_KEY_RE.test(String(key || ""))) return true;
    return false;
  }

  function collectKnownTokens(captures) {
    const tokens = new Set();
    for (const c of captures || []) {
      try {
        const u = new URL(c.url);
        for (const [k, v] of u.searchParams.entries()) {
          if (TOKEN_KEY_RE.test(k) && v.length >= 20) tokens.add(v);
        }
      } catch {}

      if (c.headers && typeof c.headers === "object") {
        for (const [k, v] of Object.entries(c.headers)) {
          if (TOKEN_KEY_RE.test(k) && typeof v === "string" && v.length >= 20) {
            tokens.add(v);
          }
        }
      }

      if (typeof c.body === "string" && c.body) {
        const jp = tryParseJson(c.body);
        if (jp.ok && jp.value && typeof jp.value === "object") {
          for (const [k, v] of Object.entries(jp.value)) {
            if (TOKEN_KEY_RE.test(k) && typeof v === "string" && v.length >= 20) {
              tokens.add(v);
            }
          }
        } else {
          try {
            const sp = new URLSearchParams(c.body);
            for (const [k, v] of sp.entries()) {
              if (TOKEN_KEY_RE.test(k) && v.length >= 20) tokens.add(v);
            }
          } catch {}
        }
      }
    }
    return tokens;
  }

  function templatizeQuery(urlObj, ctx, isSearch) {
    const query = {};
    for (const [k, v] of urlObj.searchParams.entries()) {
      if (EMAIL_KEY_RE.test(k) || isEmailMatch(v, ctx.email)) {
        query[k] = "{{EMAIL}}";
      } else if (isLikelyToken(k, v, ctx.knownTokens)) {
        query[k] = "{{TOKEN}}";
      } else if (k === "_" || (/^(ts|timestamp|_t)$/i.test(k) && /^\d{10,14}$/.test(v))) {
        query[k] = "{{TS}}";
      } else if (isSearch && k === "limit" && /^\d+$/.test(v)) {
        query[k] = "{{LIMIT}}";
      } else if (UUID_RE.test(v)) {
        query[k] = "{{UUID}}";
      } else {
        query[k] = v;
      }
    }
    return query;
  }

  function templatizeHeaders(rawHeaders, ctx) {
    const headers = {};
    for (const [rawK, rawV] of Object.entries(rawHeaders || {})) {
      const k = String(rawK).toLowerCase();
      if (SKIP_HEADERS.has(k)) continue;
      if (
        k !== "accept" &&
        k !== "content-type" &&
        !k.startsWith("x-") &&
        !TOKEN_KEY_RE.test(k)
      ) {
        continue;
      }
      const v = String(rawV ?? "");
      if (isLikelyToken(k, v, ctx.knownTokens)) {
        headers[k] = "{{TOKEN}}";
      } else if (EMAIL_KEY_RE.test(k) || isEmailMatch(v, ctx.email)) {
        headers[k] = "{{EMAIL}}";
      } else if (UUID_RE.test(v)) {
        headers[k] = "{{UUID}}";
      } else {
        headers[k] = v;
      }
    }
    return headers;
  }

  function isIdArrayMatch(arr, targetIdSet) {
    if (!Array.isArray(arr) || arr.length === 0) return false;
    if (!arr.every((x) => typeof x === "string" || typeof x === "number")) {
      return false;
    }
    const normalized = arr.map(normalizeCapturedId).filter(Boolean);
    if (!normalized.length) return false;

    if (targetIdSet.size > 0) {
      return normalized.some((id) => targetIdSet.has(id));
    }
    // Fallback для массового "Прочитать все", если targetIdSet пуст:
    return normalized.every((id) => /^\d{8,}$/.test(id));
  }

  function templatizeJsonForMark(node, ctx, state) {
    if (node == null) return node;

    if (typeof node === "string") {
      if (isEmailMatch(node, ctx.email)) return "{{EMAIL}}";
      if (ctx.knownTokens.has(node)) return "{{TOKEN}}";
      if (UUID_RE.test(node)) return "{{UUID}}";
      return node;
    }

    if (Array.isArray(node)) {
      if (isIdArrayMatch(node, ctx.targetIdSet)) {
        state.idsFound = true;
        return "{{IDS}}";
      }

      // Проверяем: не массив ли это объектов с группировкой по папкам (как marks=[{name, unset, folder}])
      if (
        node.length > 0 &&
        node.every((el) => el && typeof el === "object" && !Array.isArray(el))
      ) {
        const subState = { idsFound: false, folderFound: false };
        const firstTemplated = templatizeMarkObject(node[0], ctx, subState);
        if (subState.idsFound) {
          state.idsFound = true;
          if (subState.folderFound) {
            state.folderFound = true;
            return { __repeatByFolder: firstTemplated };
          }
          return [firstTemplated];
        }
      }

      return node.map((item) => templatizeJsonForMark(item, ctx, state));
    }

    if (typeof node === "object") {
      return templatizeMarkObject(node, ctx, state);
    }

    return node;
  }

  function templatizeMarkObject(obj, ctx, state) {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (EMAIL_KEY_RE.test(k) || isEmailMatch(v, ctx.email)) {
        out[k] = "{{EMAIL}}";
      } else if (isLikelyToken(k, v, ctx.knownTokens)) {
        out[k] = "{{TOKEN}}";
      } else if (
        FOLDER_KEY_RE.test(k) &&
        (typeof v === "number" || (typeof v === "string" && /^-?\d+$/.test(v)))
      ) {
        state.folderFound = true;
        out[k] = typeof v === "number" ? "{{FOLDER_NUM}}" : "{{FOLDER_STR}}";
      } else if (Array.isArray(v) && isIdArrayMatch(v, ctx.targetIdSet)) {
        state.idsFound = true;
        out[k] = "{{IDS}}";
      } else {
        out[k] = templatizeJsonForMark(v, ctx, state);
      }
    }
    return out;
  }

  function isResponseOkJson(capture) {
    if (typeof capture?.status !== "number") return false;
    if (capture.status < 200 || capture.status >= 300) return false;
    const jp = tryParseJson(capture.response);
    if (!jp.ok || !jp.value || typeof jp.value !== "object") return false;
    if (
      typeof jp.value.status === "number" &&
      (jp.value.status < 200 || jp.value.status >= 300)
    ) {
      return false;
    }
    return { parsed: jp.value };
  }

  function learnMarkTemplate(captures, { email, targetIds = [] }) {
    const knownTokens = collectKnownTokens(captures);
    const targetIdSet = new Set(
      (targetIds || []).map(normalizeCapturedId).filter(Boolean)
    );
    const ctx = { email: String(email || ""), targetIdSet, knownTokens };

    const candidates = [];
    for (const c of captures || []) {
      const method = String(c?.method || "").toUpperCase();
      if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
        continue;
      }
      if (!c?.url || IGNORED_API_URL_RE.test(c.url)) continue;

      let u;
      try {
        u = new URL(c.url);
      } catch {
        continue;
      }
      if (!/(^|\.)mail\.ru$/i.test(u.hostname)) continue;
      if (!/\/api\//i.test(u.pathname)) continue;

      const respCheck = isResponseOkJson(c);
      if (!respCheck) continue;

      const rawBody = typeof c.body === "string" ? c.body : "";
      let score = 0;
      if (/mark|modify|flag|unread|read|status/i.test(u.pathname)) score += 30;
      if (targetIdSet.size > 0) {
        for (const tid of targetIdSet) {
          if (rawBody.includes(tid) || c.url.includes(tid)) {
            score += 100;
            break;
          }
        }
      }
      if (rawBody.includes("unread")) score += 20;

      candidates.push({ capture: c, urlObj: u, resp: respCheck.parsed, score });
    }

    candidates.sort((a, b) => b.score - a.score);

    for (const cand of candidates) {
      const { capture, urlObj, resp } = cand;
      const rawBody = typeof capture.body === "string" ? capture.body : "";
      const headers = templatizeHeaders(capture.headers, ctx);
      const query = templatizeQuery(urlObj, ctx, false);
      const ct = String(
        headers["content-type"] ||
          capture.headers?.["content-type"] ||
          ""
      ).toLowerCase();

      const state = { idsFound: false, folderFound: false };
      let bodyFormat = "form";
      let bodyTpl = null;

      const parsedDirectJson = tryParseJson(rawBody);
      if (ct.includes("application/json") || parsedDirectJson.ok) {
        if (!parsedDirectJson.ok) continue;
        bodyFormat = "json";
        bodyTpl = templatizeJsonForMark(parsedDirectJson.value, ctx, state);
      } else {
        bodyFormat = "form";
        const sp = new URLSearchParams(rawBody);
        const formObj = {};
        let hasAnyParam = false;
        for (const [k, v] of sp.entries()) {
          hasAnyParam = true;
          if (EMAIL_KEY_RE.test(k) || isEmailMatch(v, ctx.email)) {
            formObj[k] = "{{EMAIL}}";
          } else if (isLikelyToken(k, v, ctx.knownTokens)) {
            formObj[k] = "{{TOKEN}}";
          } else {
            const jp = tryParseJson(v);
            if (jp.ok) {
              formObj[k] = {
                __jsonString: true,
                value: templatizeJsonForMark(jp.value, ctx, state),
              };
            } else if (FOLDER_KEY_RE.test(k) && /^-?\d+$/.test(v)) {
              state.folderFound = true;
              formObj[k] = "{{FOLDER_STR}}";
            } else if (UUID_RE.test(v)) {
              formObj[k] = "{{UUID}}";
            } else {
              formObj[k] = v;
            }
          }
        }
        if (!hasAnyParam) continue;
        bodyTpl = formObj;
      }

      if (!state.idsFound) continue;

      const tpl = {
        method: String(capture.method).toUpperCase(),
        url: `${urlObj.origin}${urlObj.pathname}`,
        query,
        headers,
        bodyFormat,
        body: bodyTpl,
        successStatusPath: typeof resp?.status === "number" ? ["status"] : null,
        successStatusValue: typeof resp?.status === "number" ? resp.status : 200,
      };

      // Пробный рендер для валидации шаблона
      try {
        const testReq = renderMarkRequest(tpl, {
          email: "test@mail.ru",
          token: "test_token",
          entries: [{ id: "1234567890", folder: 5 }],
        });
        if (!testReq.url || !testReq.body || !testReq.body.includes("1234567890")) {
          continue;
        }
      } catch {
        continue;
      }

      return tpl;
    }

    return null;
  }

  function findMessagesArrayPath(obj, prefix = [], depth = 0) {
    if (!obj || typeof obj !== "object" || depth > 5) return null;
    if (Array.isArray(obj)) {
      if (
        obj.length > 0 &&
        obj[0] &&
        typeof obj[0] === "object" &&
        ("id" in obj[0] || "mid" in obj[0] || "message_id" in obj[0]) &&
        ("folder" in obj[0] || "fid" in obj[0] || "folder_id" in obj[0])
      ) {
        const sample = obj[0];
        const idField =
          "id" in sample ? "id" : "mid" in sample ? "mid" : "message_id";
        const folderField =
          "folder" in sample ? "folder" : "fid" in sample ? "fid" : "folder_id";
        return { path: prefix, idField, folderField };
      }
      return null;
    }

    // Приоритет ключу messages
    const keys = Object.keys(obj).sort((a, b) =>
      a === "messages" ? -1 : b === "messages" ? 1 : 0
    );
    for (const k of keys) {
      if (k === "folders" || k === "collectors" || k === "ai") continue;
      const found = findMessagesArrayPath(obj[k], [...prefix, k], depth + 1);
      if (found) return found;
    }
    return null;
  }

  function learnSearchTemplate(captures, { email }) {
    const knownTokens = collectKnownTokens(captures);
    const ctx = { email: String(email || ""), knownTokens };

    const candidates = [];
    for (const c of captures || []) {
      const method = String(c?.method || "").toUpperCase();
      if (method !== "GET") continue;
      if (!c?.url || IGNORED_API_URL_RE.test(c.url)) continue;

      let u;
      try {
        u = new URL(c.url);
      } catch {
        continue;
      }
      if (!/(^|\.)mail\.ru$/i.test(u.hostname)) continue;
      if (!/\/api\/.*search/i.test(u.pathname)) continue;
      if (!/unread/i.test(u.search)) continue;

      const respCheck = isResponseOkJson(c);
      if (!respCheck) continue;

      const msgInfo = findMessagesArrayPath(respCheck.parsed);
      const hasEmptyMessages = Array.isArray(respCheck.parsed?.body?.messages);
      if (!msgInfo && !hasEmptyMessages) continue;

      candidates.push({
        capture: c,
        urlObj: u,
        resp: respCheck.parsed,
        msgInfo: msgInfo || {
          path: ["body", "messages"],
          idField: "id",
          folderField: "folder",
        },
        score: (msgInfo ? 50 : 10) + (c.url.includes("unread") ? 20 : 0),
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    if (!best) return null;

    const query = templatizeQuery(best.urlObj, ctx, true);
    // Принудительно отключаем склейку тредов и лишние аттачи, если такие флаги есть
    if ("with_threads" in query) query.with_threads = "false";
    if ("all_attaches" in query) query.all_attaches = "false";
    if ("offset" in query) query.offset = "0";
    delete query.search_id;
    delete query.remove_emoji_opts;

    const totalPath =
      typeof best.resp?.body?.found?.count === "number"
        ? ["body", "found", "count"]
        : null;

    return {
      method: "GET",
      url: `${best.urlObj.origin}${best.urlObj.pathname}`,
      query,
      headers: templatizeHeaders(best.capture.headers, ctx),
      messagesPath: best.msgInfo.path,
      totalPath,
      idField: best.msgInfo.idField,
      folderField: best.msgInfo.folderField,
    };
  }

  function learnProfileFromCaptures(captures, baseProfile, ctx) {
    const learnedMark = learnMarkTemplate(captures, ctx);
    const learnedSearch = learnSearchTemplate(captures, ctx);

    if (!learnedMark && !learnedSearch) return null;

    return {
      schemaVersion: Number(baseProfile?.schemaVersion) || 1,
      mark: learnedMark || baseProfile?.mark || null,
      search: learnedSearch || baseProfile?.search || null,
    };
  }

  // Экспорт и для Service Worker (self), и для Node.js unit-тестов
  const api = {
    stripRuntimeMeta,
    profilesAreEqual,
    renderMarkRequest,
    renderSearchRequest,
    getByPath,
    learnMarkTemplate,
    learnSearchTemplate,
    learnProfileFromCaptures,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.MailRuApiLearner = api;
  }
})(typeof self !== "undefined" ? self : globalThis);
