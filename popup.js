// popup.js — Mail.ru Checker UI with single and bulk mark-read operations
const UNREAD_FILTER_URL = "https://e.mail.ru/search/?q_read=1";
const LAST_MESSAGES_KEY = "lastMessages";

document.addEventListener("DOMContentLoaded", async () => {
  initApiProfileDownloadControl();
  await updateCache();
  await refresh();
});

function updateApiDownloadVisibility(hasUpdate) {
  const btn = document.getElementById("apiProfileDownload");
  if (!btn) return;
  btn.hidden = !hasUpdate;
  if (!hasUpdate) {
    btn.classList.remove("step-1", "step-2");
  }
}

function initApiProfileDownloadControl() {
  const btn = document.getElementById("apiProfileDownload");
  if (!btn) return;

  let clickCount = 0;
  let resetTimer = null;

  function resetClicks() {
    clickCount = 0;
    clearTimeout(resetTimer);
    resetTimer = null;
    btn.classList.remove("step-1", "step-2");
  }

  btn.addEventListener("click", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();

    clickCount++;
    clearTimeout(resetTimer);

    if (clickCount === 1) {
      btn.classList.add("step-1");
      btn.classList.remove("step-2");
      resetTimer = setTimeout(resetClicks, 2500);
      return;
    }

    if (clickCount === 2) {
      btn.classList.remove("step-1");
      btn.classList.add("step-2");
      resetTimer = setTimeout(resetClicks, 2500);
      return;
    }

    // 3-й клик — скачиваем обновлённый api_profile.json
    resetClicks();
    try {
      const res = await send({ type: "getLearnedApiProfile" });
      if (!res?.ok || !res.profile) return;

      const jsonText = JSON.stringify(res.profile, null, 2) + "\n";
      const blob = new Blob([jsonText], {
        type: "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "api_profile.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      console.error("Ошибка скачивания api_profile.json:", e);
    }
  });
}

// ---- Основное обновление списка ----
async function refresh() {
  try {
    const state = await send({ type: "getState" });
    updateApiDownloadVisibility(Boolean(state.hasLearnedApiUpdate));

    const cache =
      state.cache || state.lastMessages || state.last_messages || {};
    const accounts = state.accounts || [];

    const list = document.getElementById("list");
    if (!list) {
      console.error("popup: элемент #list не найден в DOM");
      return;
    }
    list.innerHTML = "";

    if (!accounts.length) {
      renderManualAccountForm(list);
      return;
    }

    for (const acc of accounts) {
      const email = typeof acc === "string" ? acc : acc.email || "";
      if (!email) continue;

      const block = document.createElement("div");
      block.className = "acc";

      let msgs = [];
      if (Array.isArray(cache[email])) {
        msgs = cache[email].slice();
      } else {
        const foundKey = Object.keys(cache).find(
          (k) => String(k).toLowerCase() === String(email).toLowerCase()
        );
        if (foundKey && Array.isArray(cache[foundKey])) {
          msgs = cache[foundKey].slice();
        }
      }

      const selectedIndices = new Set();
      const rowEntries = [];
      let lastClickedIndex = null;
      let isBusy = false;

      // Закрепляемая шапка аккаунта: заголовок + ошибки + "Выделить все"
      const stickyHead = document.createElement("div");
      stickyHead.className = "acc-sticky";
      block.appendChild(stickyHead);

      // Заголовок аккаунта: email | [Прочитать выделенное] [Прочитать все] | [счётчик]
      const title = document.createElement("div");
      title.className = "acc-title";

      const emailEl = document.createElement("span");
      emailEl.textContent = email;
      emailEl.className = "acc-email";

      const actions = document.createElement("div");
      actions.className = "acc-actions";

      // Кнопка "Прочитать выделенное"
      const readSelectedBtn = document.createElement("button");
      readSelectedBtn.type = "button";
      readSelectedBtn.textContent = "Прочитать выделенное";
      readSelectedBtn.title = "Пометить выделенные письма как прочитанные";
      readSelectedBtn.className = "read-selected-btn";
      readSelectedBtn.disabled = true;

      // Кнопка "Прочитать все"
      const readAllBtn = document.createElement("button");
      readAllBtn.type = "button";
      readAllBtn.textContent = "Прочитать все";
      readAllBtn.title = "Пометить все непрочитанные как прочитанные";
      readAllBtn.className = "read-all-btn";
      readAllBtn.disabled = !msgs.length;

      // Счётчик непрочитанных — ссылка на фильтр
      const countEl = document.createElement("a");
      countEl.href = UNREAD_FILTER_URL;
      countEl.target = "_blank";
      countEl.rel = "noopener noreferrer";
      countEl.textContent = String(msgs.length || 0);
      countEl.title = "Открыть фильтр непрочитанных";
      countEl.setAttribute("aria-label", `${msgs.length} непрочитанных`);
      countEl.className = "count-link";

      actions.appendChild(readSelectedBtn);
      actions.appendChild(readAllBtn);

      title.appendChild(emailEl);
      title.appendChild(actions);
      title.appendChild(countEl);
      stickyHead.appendChild(title);

      // Встроенный блок ошибок (вместо alert)
      const errorBanner = document.createElement("div");
      errorBanner.className = "error-banner";
      errorBanner.hidden = true;
      stickyHead.appendChild(errorBanner);

      function showError(text) {
        errorBanner.textContent = text;
        errorBanner.hidden = false;
      }

      function clearError() {
        errorBanner.textContent = "";
        errorBanner.hidden = true;
      }

      // Панель "Выделить все" (выровнена по левому столбцу галочек)
      let selectAllCheckbox = null;
      let selectAllLabel = null;

      function updateSelectionUI() {
        const selectedCount = selectedIndices.size;

        if (!isBusy) {
          readSelectedBtn.textContent =
            selectedCount > 0
              ? `Прочитать выделенное (${selectedCount})`
              : "Прочитать выделенное";
          readSelectedBtn.disabled = selectedCount === 0;
        }
        readSelectedBtn.classList.toggle("has-selection", selectedCount > 0);

        const total = rowEntries.length;
        if (selectAllCheckbox) {
          selectAllCheckbox.checked = total > 0 && selectedCount === total;
          selectAllCheckbox.indeterminate =
            selectedCount > 0 && selectedCount < total;
        }
        if (selectAllLabel) {
          selectAllLabel.textContent =
            selectedCount > 0
              ? `Выбрано: ${selectedCount} из ${total}`
              : "Выделить все";
        }
      }

      function syncRowVisuals() {
        rowEntries.forEach(({ row, checkbox }, idx) => {
          const checked = selectedIndices.has(idx);
          checkbox.checked = checked;
          row.classList.toggle("selected", checked);
        });
        updateSelectionUI();
      }

      function setBusy(busy) {
        isBusy = busy;
        block.classList.toggle("busy", busy);
        readAllBtn.disabled = busy || !msgs.length;
        readSelectedBtn.disabled = busy || selectedIndices.size === 0;
        if (selectAllCheckbox) selectAllCheckbox.disabled = busy;
        rowEntries.forEach(({ checkbox }) => {
          checkbox.disabled = busy;
        });
        if (!busy) {
          updateSelectionUI();
        }
      }

      // Обработчик "Прочитать выделенное"
      readSelectedBtn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (isBusy || selectedIndices.size === 0) return;

        clearError();
        const selectedEntries = rowEntries.filter((_, idx) =>
          selectedIndices.has(idx)
        );
        if (!selectedEntries.length) return;

        setBusy(true);
        readSelectedBtn.textContent = "…";
        selectedEntries.forEach(({ row }) => row.classList.add("fading"));

        try {
          const items = selectedEntries.map(({ msg }) => ({
            id: msg.id || composeId(msg),
            fid: msg.fid ?? msg.folder_id ?? msg.folder ?? "",
            href: msg.link || buildMessageLink(msg),
          }));

          const res = await send({ type: "markRead", email, items });
          if (!res?.ok) throw new Error(res?.error || "markRead failed");

          await refresh();
        } catch (e) {
          console.error("Ошибка markRead (выделенные):", e);
          selectedEntries.forEach(({ row }) => row.classList.remove("fading"));
          setBusy(false);
          showError("Не удалось пометить выделенные письма прочитанными.");
        }
      });

      // Обработчик "Прочитать все"
      readAllBtn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (isBusy || !msgs.length) return;

        clearError();
        const prevText = readAllBtn.textContent;
        setBusy(true);
        readAllBtn.textContent = "…";

        rowEntries.forEach(({ row }) => row.classList.add("fading"));

        try {
          const res = await send({ type: "markRead", email });
          if (!res?.ok) throw new Error(res?.error || "markRead failed");

          await refresh();
        } catch (e) {
          console.error("Ошибка markRead (все):", e);
          rowEntries.forEach(({ row }) => row.classList.remove("fading"));
          readAllBtn.textContent = prevText;
          setBusy(false);
          showError("Не удалось пометить все письма прочитанными.");
        }
      });

      // Письма
      if (!msgs.length) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = "Непрочитанных писем нет";
        block.appendChild(empty);
      } else {
        const selectAllRow = document.createElement("div");
        selectAllRow.className = "select-all-row";

        const selectAllId = `select-all-${email.replace(/[^a-z0-9]/gi, "_")}`;

        selectAllCheckbox = document.createElement("input");
        selectAllCheckbox.type = "checkbox";
        selectAllCheckbox.id = selectAllId;
        selectAllCheckbox.className = "select-all-checkbox";
        selectAllCheckbox.title = "Выделить или снять выделение со всех писем";

        selectAllLabel = document.createElement("label");
        selectAllLabel.htmlFor = selectAllId;
        selectAllLabel.className = "select-all-label";
        selectAllLabel.textContent = "Выделить все";

        selectAllCheckbox.addEventListener("change", () => {
          if (isBusy) return;
          if (selectAllCheckbox.checked) {
            for (let i = 0; i < rowEntries.length; i++) selectedIndices.add(i);
          } else {
            selectedIndices.clear();
          }
          lastClickedIndex = null;
          syncRowVisuals();
        });

        selectAllRow.appendChild(selectAllCheckbox);
        selectAllRow.appendChild(selectAllLabel);
        stickyHead.appendChild(selectAllRow);

        msgs.forEach((m) => {
          try {
            const index = rowEntries.length;
            const row = document.createElement("div");
            row.className = "msg-row";

            // ---- 1) Чекбокс для групповых операций ----
            const checkbox = document.createElement("input");
            checkbox.type = "checkbox";
            checkbox.className = "msg-checkbox";
            checkbox.title = "Выделить письмо (Shift+клик — выделить диапазон)";
            checkbox.setAttribute(
              "aria-label",
              `Выделить письмо: ${m.subject || m.subj || "(без темы)"}`
            );

            checkbox.addEventListener("click", (ev) => {
              ev.stopPropagation();
              if (isBusy) {
                ev.preventDefault();
                return;
              }

              const shouldSelect = checkbox.checked;
              if (
                ev.shiftKey &&
                lastClickedIndex !== null &&
                lastClickedIndex !== index
              ) {
                const start = Math.min(lastClickedIndex, index);
                const end = Math.max(lastClickedIndex, index);
                for (let i = start; i <= end; i++) {
                  if (shouldSelect) selectedIndices.add(i);
                  else selectedIndices.delete(i);
                }
              } else {
                if (shouldSelect) selectedIndices.add(index);
                else selectedIndices.delete(index);
              }

              lastClickedIndex = index;
              syncRowVisuals();
            });

            // ---- 2) Точка (быстрая пометка одного письма) ----
            const dot = document.createElement("span");
            dot.textContent = "•";
            dot.title = "Пометить как прочитанное";
            dot.className = "msg-dot";

            dot.addEventListener("click", async (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              if (isBusy) return;

              const id = m.id || composeId(m);
              if (!id) return;

              clearError();
              setBusy(true);
              row.classList.add("fading");

              try {
                const res = await send({
                  type: "markRead",
                  email,
                  fid: m.fid ?? m.folder_id ?? m.folder ?? "",
                  href: m.link || buildMessageLink(m),
                  id,
                });

                if (!res?.ok) throw new Error(res?.error || "markRead failed");

                await refresh();
              } catch (e) {
                console.error("Ошибка пометки:", e);
                row.classList.remove("fading");
                setBusy(false);
                showError("Не удалось пометить письмо прочитанным.");
              }
            });

            // ---- 3) Ссылка ТОЛЬКО на текст ----
            const link = document.createElement("a");
            link.href = m.link || buildMessageLink(m);
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.className = "msg-link";

            // ---- 4) Блок "от кого" ----
            const senderBlock = document.createElement("div");
            senderBlock.className = "msg-sender-block";

            const fromName = document.createElement("div");
            fromName.textContent = normalizeFrom(m);
            fromName.className = "msg-from-name";

            senderBlock.appendChild(fromName);

            // ---- 5) Тема ----
            const subj = document.createElement("div");
            subj.textContent = m.subject || m.subj || "(без темы)";
            subj.className = "msg-subj";

            // ---- сборка ----
            link.appendChild(senderBlock);
            link.appendChild(subj);

            row.appendChild(checkbox);
            row.appendChild(dot);
            row.appendChild(link);

            block.appendChild(row);
            rowEntries.push({ msg: m, row, checkbox, dot });
          } catch (e) {
            console.warn("Ошибка при рендере письма:", e);
          }
        });

        updateSelectionUI();
      }

      list.appendChild(block);
    }
  } catch (e) {
    console.error("Ошибка в refresh():", e);
    const list = document.getElementById("list");
    if (list) {
      list.innerHTML = "";
      const errEl = document.createElement("div");
      errEl.className = "empty";
      errEl.textContent = `Ошибка: ${String(e?.message || e)}`;
      list.appendChild(errEl);
    }
  }
}

function renderManualAccountForm(list) {
  const wrap = document.createElement("div");
  wrap.className = "manual-form";

  const label = document.createElement("div");
  label.className = "empty";
  label.textContent = "Аккаунт не найден. Введите email:";

  const input = document.createElement("input");
  input.type = "email";
  input.id = "manualEmail";
  input.placeholder = "user@mail.ru";

  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = "saveEmail";
  btn.textContent = "Сохранить";

  async function submitEmail() {
    const email = input.value.trim();
    if (!email) return;
    btn.disabled = true;
    await send({ type: "addAccount", email });
    window.close();
  }

  btn.addEventListener("click", submitEmail);
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") submitEmail();
  });

  wrap.appendChild(label);
  wrap.appendChild(input);
  wrap.appendChild(btn);
  list.appendChild(wrap);
}

// ---- Вспомогательные функции ----
function sendOnce(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          const errMsg = chrome.runtime.lastError.message || "runtime error";
          resolve({ ok: false, error: errMsg, __transient: true });
        } else {
          resolve(res || {});
        }
      });
    } catch (e) {
      resolve({ ok: false, error: e.message, __transient: true });
    }
  });
}

async function send(msg) {
  const first = await sendOnce(msg);
  if (first?.__transient) {
    await new Promise((r) => setTimeout(r, 150));
    const retry = await sendOnce(msg);
    if (retry?.__transient) {
      console.error("send() failed after retry:", retry.error);
      return { ok: false, error: retry.error };
    }
    return retry;
  }
  return first;
}

// ----- normalizeFrom: под разные версии данных -----
function normalizeFrom(m) {
  const f = m.correspondents?.from?.[0] || m.from || m.sender;
  if (!f) return "";
  if (typeof f === "string") return f;
  const name = f.name || f.display_name || "";
  const mail = f.email || f.address || "";
  if (name && mail) return `${name} <${mail}>`;
  return mail || name || "";
}

// Прямая ссылка на письмо (fid/id)
function buildMessageLink(m) {
  const fid = String(m.fid ?? m.folder_id ?? m.folder ?? "5");
  const mid = m.id || m.mid || m.message_id || m.msgid || "";
  const direct = m.link || m.url || "";
  if (direct) return direct;
  if (mid && /:/.test(mid))
    return `https://e.mail.ru/${encodeURIComponent(fid)}/${encodeURIComponent(
      mid
    )}/`;
  if (mid)
    return `https://e.mail.ru/message/${encodeURIComponent(mid)}/?back=1`;
  return "https://e.mail.ru/";
}

// Составной ID для пометки (fid:id или как есть)
function composeId(m) {
  const fidRaw = m.fid ?? m.folder_id ?? m.folder ?? "";
  const fid = (fidRaw == null ? "" : String(fidRaw)).trim();
  const id = m.id || m.mid || m.message_id || m.msgid || "";
  const sid = String(id || "").trim();

  if (!sid) {
    console.warn("composeId: пустой ID письма");
    return "";
  }

  if (sid.includes(":")) {
    return sid;
  }

  return fid ? `${fid}:${sid}` : sid;
}

// Применяем normalizeFrom ко всем письмам после загрузки (страховка кэша)
async function updateCache() {
  try {
    const stored = await new Promise((resolve) =>
      chrome.storage.local.get(LAST_MESSAGES_KEY, (res) => resolve(res || {}))
    );
    const cache = stored?.[LAST_MESSAGES_KEY] || {};
    for (const email in cache) {
      const msgs = cache[email] || [];
      for (const m of msgs) {
        try {
          m.from = normalizeFrom(m);
        } catch (_) {}
      }
    }
    try {
      await new Promise((resolve) =>
        chrome.storage.local.set({ [LAST_MESSAGES_KEY]: cache }, resolve)
      );
    } catch (_) {}
  } catch (e) {
    console.warn("updateCache error:", e);
  }
}
