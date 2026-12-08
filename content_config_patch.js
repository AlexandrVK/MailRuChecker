// content_config_patch.js — Отключает клиентский флаг блокировки overquota-lock-mail-config до старта приложения Mail.ru
(function () {
  "use strict";

  if (window.__mailRuCheckerConfigPatchInstalled) return;
  window.__mailRuCheckerConfigPatchInstalled = true;

  function patchLockCfg(cfg) {
    if (!cfg || typeof cfg !== "object") return false;
    cfg.enable = false;
    cfg.use_flow = false;
    if (cfg.listLettersBanner && typeof cfg.listLettersBanner === "object") {
      cfg.listLettersBanner.show = false;
    }
    if (cfg.modal && typeof cfg.modal === "object") {
      cfg.modal.show = false;
    }
    return true;
  }

  // Находит и патчит "overquota-lock-mail-config":{...} внутри строкового JS/JSON (например, userConfig.headline)
  function patchOverquotaInString(str) {
    if (typeof str !== "string" || !str.includes("overquota-lock-mail-config")) {
      return str;
    }

    const marker = '"overquota-lock-mail-config":';
    let out = str;
    let searchFrom = 0;

    while (true) {
      const idx = out.indexOf(marker, searchFrom);
      if (idx === -1) break;

      let objStart = idx + marker.length;
      while (objStart < out.length && /\s/.test(out[objStart])) objStart++;
      if (out[objStart] !== "{") {
        searchFrom = objStart;
        continue;
      }

      let depth = 0;
      let inStr = false;
      let escaped = false;
      let objEnd = -1;

      for (let i = objStart; i < out.length; i++) {
        const ch = out[i];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
          depth--;
          if (depth === 0) {
            objEnd = i;
            break;
          }
        }
      }

      if (objEnd === -1) break;

      const rawJson = out.slice(objStart, objEnd + 1);
      try {
        const parsed = JSON.parse(rawJson);
        patchLockCfg(parsed);
        const replacement = JSON.stringify(parsed);
        out = out.slice(0, objStart) + replacement + out.slice(objEnd + 1);
        searchFrom = objStart + replacement.length;
      } catch {
        searchFrom = objEnd + 1;
      }
    }

    return out;
  }

  function patchObjectTree(obj, depth = 0, seen = new Set()) {
    if (!obj || typeof obj !== "object" || depth > 8 || seen.has(obj)) return false;
    seen.add(obj);
    let changed = false;

    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        if (obj[i] && typeof obj[i] === "object") {
          if (patchObjectTree(obj[i], depth + 1, seen)) changed = true;
        }
      }
      return changed;
    }

    if (
      obj["overquota-lock-mail-config"] &&
      typeof obj["overquota-lock-mail-config"] === "object"
    ) {
      if (patchLockCfg(obj["overquota-lock-mail-config"])) changed = true;
    }

    for (const key of Object.keys(obj)) {
      const val = obj[key];
      if (typeof val === "string") {
        if (val.includes("overquota-lock-mail-config")) {
          const patched = patchOverquotaInString(val);
          if (patched !== val) {
            obj[key] = patched;
            changed = true;
          }
        }
      } else if (val && typeof val === "object") {
        if (patchObjectTree(val, depth + 1, seen)) changed = true;
      }
    }

    return changed;
  }

  function tryPatchSotaScript(el) {
    if (!el || el.dataset.mrPatched === "1") return false;
    const raw = el.textContent;
    if (!raw || !raw.includes("overquota-lock-mail-config")) return false;

    try {
      const data = JSON.parse(raw);
      if (patchObjectTree(data)) {
        el.textContent = JSON.stringify(data);
        el.dataset.mrPatched = "1";
        return true;
      }
    } catch {}
    return false;
  }

  function tryPatchGlobals() {
    try {
      if (window.__PHS?.omicronConfig?.Config) {
        patchObjectTree(window.__PHS.omicronConfig.Config);
      }
      if (window.sotaConfig) {
        patchObjectTree(window.sotaConfig);
      }
    } catch {}
  }

  // Пробуем пропатчить сразу, если sota.config уже есть
  const existing = document.getElementById("sota.config");
  if (existing) tryPatchSotaScript(existing);
  tryPatchGlobals();

  // Ловим появление script#sota.config в момент парсинга <head> до запуска app.*.js
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (node.id === "sota.config") {
            if (tryPatchSotaScript(node)) {
              observer.disconnect();
              return;
            }
          } else if (node.querySelector) {
            const sota = node.querySelector("#sota.config");
            if (sota && tryPatchSotaScript(sota)) {
              observer.disconnect();
              return;
            }
          }
        } else if (
          node.nodeType === Node.TEXT_NODE &&
          node.parentElement?.id === "sota.config"
        ) {
          if (tryPatchSotaScript(node.parentElement)) {
            observer.disconnect();
            return;
          }
        }
      }
    }
    tryPatchGlobals();
  });

  observer.observe(document.documentElement || document, {
    childList: true,
    subtree: true,
  });

  document.addEventListener(
    "DOMContentLoaded",
    () => {
      const sota = document.getElementById("sota.config");
      if (sota) tryPatchSotaScript(sota);
      tryPatchGlobals();
      observer.disconnect();
    },
    { once: true }
  );
})();
