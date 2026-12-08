// content_unlock.js — Разблокировка писем (llc_locked) на e.mail.ru
(function () {
  "use strict";

  if (window.__mailRuCheckerUnlockInstalled) return;
  window.__mailRuCheckerUnlockInstalled = true;

  const LOCKED_SELECTOR = "a.llc.llc_locked, .llc.llc_locked";
  const AVATAR_PALETTE_SIZE = 8;
  const avatarImageCache = new Map(); // url -> "ok" | "fail" | Promise<boolean>

  function getReactFiber(el) {
    if (!el) return null;
    try {
      const fiberKey = Object.keys(el).find(
        (k) =>
          k.startsWith("__reactFiber$") ||
          k.startsWith("__reactInternalInstance$")
      );
      return fiberKey ? el[fiberKey] : null;
    } catch {
      return null;
    }
  }

  function getReactNumericId(row) {
    try {
      let fiber = getReactFiber(row);
      for (let i = 0; fiber && i < 15; i++, fiber = fiber.return) {
        const p = fiber.memoizedProps || fiber.pendingProps;
        if (!p || typeof p !== "object") continue;
        for (const src of [p, p.item, p.letter, p.message, p.thread, p.data]) {
          if (!src || typeof src !== "object") continue;
          for (const field of ["id", "mid", "messageId", "message_id"]) {
            const v = src[field];
            if (typeof v === "string" || typeof v === "number") {
              const s = String(v).trim();
              if (/^\d{8,}$/.test(s)) return s;
            }
          }
        }
      }
    } catch {}
    return null;
  }

  function isAvatarUrl(val) {
    if (typeof val !== "string") return false;
    const s = val.trim();
    if (!/^https?:\/\//i.test(s)) return false;
    return /filin\.mail\.ru\/pic|avatar|\/pic\?|\.(png|jpe?g|webp|gif|svg)(\?|$)/i.test(
      s
    );
  }

  function pickAvatarFromObj(obj) {
    if (!obj || typeof obj !== "object") return null;

    if (typeof obj === "string" && isAvatarUrl(obj)) return obj.trim();

    for (const key of ["avatar", "avatarUrl", "avatar_url", "pic", "src", "image", "imageUrl"]) {
      if (isAvatarUrl(obj[key])) return obj[key].trim();
    }

    const avatars = obj.avatars;
    if (avatars && typeof avatars === "object") {
      for (const key of ["default", "90x90", "180x180", "50x50", "small", "medium"]) {
        if (isAvatarUrl(avatars[key])) return avatars[key].trim();
      }
      for (const val of Object.values(avatars)) {
        if (isAvatarUrl(val)) return val.trim();
      }
    }

    const fromCandidates = [
      obj.correspondents?.from?.[0],
      Array.isArray(obj.from) ? obj.from[0] : obj.from,
      obj.correspondent,
      obj.sender,
    ];
    for (const c of fromCandidates) {
      if (c && typeof c === "object") {
        const found = pickAvatarFromObj(c);
        if (found) return found;
      }
    }

    return null;
  }

  function extractAvatarUrlFromReact(avatarEl, row) {
    for (const startEl of [avatarEl, row]) {
      let fiber = getReactFiber(startEl);
      for (let i = 0; fiber && i < 18; i++, fiber = fiber.return) {
        const p = fiber.memoizedProps || fiber.pendingProps;
        if (!p || typeof p !== "object") continue;
        for (const src of [p, p.item, p.letter, p.message, p.thread, p.data]) {
          const found = pickAvatarFromObj(src);
          if (found) return found;
        }
      }
    }
    return null;
  }

  function hashString(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) {
      h = (h * 31 + str.charCodeAt(i)) | 0;
    }
    return Math.abs(h);
  }

  function extractSenderInitial(row) {
    const crpt = row.querySelector(".ll-crpt");
    const name = (crpt?.textContent || "").trim();
    const title = (crpt?.getAttribute("title") || name).trim();
    const m = name.match(/[\p{L}\p{N}]/u) || title.match(/[\p{L}\p{N}]/u);
    return {
      initial: m ? m[0].toUpperCase() : "?",
      colorIdx: hashString(title.toLowerCase() || name.toLowerCase()) % AVATAR_PALETTE_SIZE,
    };
  }

  function preloadAvatar(url) {
    const cached = avatarImageCache.get(url);
    if (cached === "ok") return Promise.resolve(true);
    if (cached === "fail") return Promise.resolve(false);
    if (cached && typeof cached.then === "function") return cached;

    const p = new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        avatarImageCache.set(url, "ok");
        resolve(true);
      };
      img.onerror = () => {
        avatarImageCache.set(url, "fail");
        resolve(false);
      };
      img.src = url;
    });
    avatarImageCache.set(url, p);
    return p;
  }

  function applyAvatar(row) {
    const avatarEl = row.querySelector(".ll-av__img_lock");
    if (!avatarEl) return;

    const rowKey =
      (row.getAttribute("data-id") || "") +
      "|" +
      (row.querySelector(".ll-crpt")?.textContent || "");

    const { initial, colorIdx } = extractSenderInitial(row);
    const alreadyForRow = avatarEl.dataset.mrRowKey === rowKey;

    if (alreadyForRow && avatarEl.dataset.mrAvatar === "img") {
      const savedUrl = avatarEl.dataset.mrAvatarUrl || "";
      if (savedUrl) {
        const cssVal = `url("${savedUrl.replace(/"/g, '\\"')}")`;
        if (avatarEl.style.getPropertyValue("--mr-av-img") !== cssVal) {
          avatarEl.style.setProperty("--mr-av-img", cssVal);
        }
      }
      return;
    }

    // Сразу показываем цветной кружок с буквой отправителя (убираем замочек мгновенно)
    avatarEl.dataset.mrRowKey = rowKey;
    avatarEl.dataset.mrInitial = initial;
    avatarEl.dataset.mrAvIdx = String(colorIdx);
    if (avatarEl.dataset.mrAvatar !== "initial") {
      avatarEl.dataset.mrAvatar = "initial";
    }

    // Если в React-данных письма есть реальный URL аватара (filin.mail.ru) — подгружаем его
    const realUrl = extractAvatarUrlFromReact(avatarEl, row);
    if (!realUrl) return;

    preloadAvatar(realUrl).then((ok) => {
      if (!ok || !avatarEl.isConnected || avatarEl.dataset.mrRowKey !== rowKey) {
        return;
      }
      avatarEl.dataset.mrAvatarUrl = realUrl;
      avatarEl.style.setProperty(
        "--mr-av-img",
        `url("${realUrl.replace(/"/g, '\\"')}")`
      );
      avatarEl.dataset.mrAvatar = "img";
    });
  }

  function getRowUrl(row) {
    const rawId = (row.getAttribute("data-id") || "").trim();
    if (!rawId) {
      const reactId = getReactNumericId(row);
      return reactId ? `/message/${encodeURIComponent(reactId)}/` : null;
    }

    if (/^\d{8,}$/.test(rawId)) {
      return `/message/${encodeURIComponent(rawId)}/`;
    }

    const reactId = getReactNumericId(row);
    if (reactId) {
      return `/message/${encodeURIComponent(reactId)}/`;
    }
    if (rawId.includes(":")) {
      const parts = rawId.split(":");
      const fid = /^\d+$/.test(parts[parts.length - 1])
        ? parts[parts.length - 1]
        : /^\d+$/.test(parts[0])
          ? parts[0]
          : "0";
      return `/${encodeURIComponent(fid)}/${encodeURIComponent(rawId)}/`;
    }

    return `/message/${encodeURIComponent(rawId)}/`;
  }

  function unlockRow(row) {
    const url = getRowUrl(row);
    if (url && row.getAttribute("href") !== url) {
      row.setAttribute("href", url);
    }
    if (row.getAttribute("title") === "Просмотр недоступен") {
      row.removeAttribute("title");
    }
    const lockTooltip = row.querySelector(
      '.ll-av__img_lock [title="Просмотр недоступен"]'
    );
    if (lockTooltip) {
      lockTooltip.removeAttribute("title");
    }
    applyAvatar(row);
  }

  function unlockAll() {
    const rows = document.querySelectorAll(LOCKED_SELECTOR);
    for (const row of rows) {
      unlockRow(row);
    }
  }

  let rafPending = false;
  function scheduleUnlock() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      unlockAll();
    });
  }

  function isSubControl(target, row) {
    if (!(target instanceof Element)) return false;
    const ctrl = target.closest(
      '.llc__read-status, aside, .llc__avatar, .ll-av, .llc__item_flag, .ll-fs, input, button, label, [role="checkbox"], [role="button"]'
    );
    return Boolean(ctrl && ctrl !== row && row.contains(ctrl));
  }

  function openLockedRow(row, newTab) {
    const path = getRowUrl(row);
    if (!path) return;
    const fullUrl = new URL(path, location.origin).href;
    if (newTab) {
      window.open(fullUrl, "_blank", "noopener");
    } else {
      window.location.assign(fullUrl);
    }
  }

  // Левый клик по заблокированной строке
  document.addEventListener(
    "click",
    (e) => {
      if (e.button !== 0 || !(e.target instanceof Element)) return;
      const row = e.target.closest(LOCKED_SELECTOR);
      if (!row || isSubControl(e.target, row)) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      openLockedRow(row, e.ctrlKey || e.metaKey || e.shiftKey);
    },
    true
  );

  // Средняя кнопка мыши — открыть в новой вкладке
  document.addEventListener(
    "auxclick",
    (e) => {
      if (e.button !== 1 || !(e.target instanceof Element)) return;
      const row = e.target.closest(LOCKED_SELECTOR);
      if (!row || isSubControl(e.target, row)) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      openLockedRow(row, true);
    },
    true
  );

  // Открытие по Enter при фокусе на заблокированной строке
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Enter" || !(e.target instanceof Element)) return;
      const row = e.target.closest(LOCKED_SELECTOR);
      if (!row || isSubControl(e.target, row)) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      openLockedRow(row, e.ctrlKey || e.metaKey || e.shiftKey);
    },
    true
  );

  // Подстраховка при наведении (если ReactVirtualized перерисовал строку)
  document.addEventListener(
    "mouseenter",
    (e) => {
      if (!(e.target instanceof Element)) return;
      const row = e.target.closest(LOCKED_SELECTOR);
      if (row) unlockRow(row);
    },
    true
  );

  unlockAll();

  const observer = new MutationObserver(scheduleUnlock);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "href", "title"],
  });
})();
