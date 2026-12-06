/* Standalone T9 preview. Classic scripts also work from file://. */
(() => {
  "use strict";
  const root = document.documentElement;
  const art = globalThis.WineFoxLineArt;
  const $ = (selector) => document.querySelector(selector);
  const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
  const params = new URLSearchParams(location.search);
  const allowedThemes = ["light", "dark", "pink"];
  let waiting = true;
  let toastTimer;
  let toastTrigger;
  let dialogTrigger;
  let stackIndex = 0;

  // Reuse the project's existing inline icon paths without loading the app.
  const icons = {
    eye: '<path d="M1.8 8S4 3.5 8 3.5 14.2 8 14.2 8 12 12.5 8 12.5 1.8 8 1.8 8Z" stroke-width="1.4"/><path d="M8 9.8a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6Z" stroke-width="1.3"/>',
    refresh: '<path d="M13.5 4.5A5.5 5.5 0 1 0 14 10M13.5 4.5V1.8M13.5 4.5h-2.7" stroke-width="1.4"/>',
    save: '<path d="M3 2.8h8.5L14.2 5.5V13.2H3V2.8Z" stroke-width="1.4"/><path d="M5 2.8v3.2h6V2.8M5 13.2V9h6v4.2" stroke-width="1.3"/>',
    fav: '<path d="M8 3.2c-1.9-2.3-5.6-1.4-5.9 1.5-.2 2 1.3 3.7 5.9 7 4.6-3.3 6.1-5 5.9-7C13.6 1.8 9.9.9 8 3.2Z" stroke-width="1.5"/>',
    copy: '<path d="M5.5 5.5h7v7h-7z" stroke-width="1.3"/><path d="M8.5 3h5.5v5.5" stroke-width="1.3"/>',
    check: '<path d="m3 8 4 4 7-8" stroke-width="1.8"/>',
    x: '<path d="m4 4 8 8M12 4l-8 8" stroke-width="1.5"/>',
    play: '<path d="M4.5 3 12.5 8 4.5 13Z" stroke-width="1.4"/>',
    pause: '<path d="M5.5 3.5v9M10.5 3.5v9" stroke-width="1.5"/>'
  };
  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("class", "lab-icon");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = icons[name] || icons.eye;
    return svg;
  }
  document.querySelectorAll("[data-icon]").forEach((host) => host.append(icon(host.dataset.icon)));
  art.hydrate(document);
  function reduced() {
    return root.dataset.motion === "reduce" || (root.dataset.motion !== "full" && motionQuery.matches);
  }
  function updateMotion() {
    $("#reduce-motion").checked = reduced();
    art.sync(document);
    if (reduced()) {
      document.querySelectorAll(".wf-bloom,.wf-stack,.wf-develop-mask").forEach((el) => {
        el.classList.remove("wf-bloom", "wf-stack", "wf-develop-mask");
      });
    }
  }
  function setGrain() {
    const levels = root.dataset.theme === "dark" ? [0.045, 0.09, 0.15] : [0.03, 0.065, 0.11];
    const index = Number($("#grain").value);
    const label = ["轻", "适中", "浓"][index];
    root.style.setProperty("--paper-grain-opacity", levels[index]);
    $("#grain-value").value = label;
    $("#grain").setAttribute("aria-valuetext", label);
  }
  function setTheme(theme) {
    if (theme === "light") delete root.dataset.theme;
    else root.dataset.theme = theme;
    document.querySelectorAll("[data-theme-choice]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.themeChoice === theme));
    });
    setGrain();
  }
  document.querySelectorAll("[data-theme-choice]").forEach((button) => {
    button.addEventListener("click", () => setTheme(button.dataset.themeChoice));
  });
  $("#grain").addEventListener("input", setGrain);
  $("#reduce-motion").addEventListener("change", (event) => {
    root.dataset.motion = event.target.checked ? "reduce" : "full";
    updateMotion();
  });
  motionQuery.addEventListener("change", updateMotion);
  document.addEventListener("visibilitychange", () => art.sync(document));

  function replayClass(element, className) {
    element.classList.remove(className);
    if (reduced() || document.hidden) return;
    void element.getBoundingClientRect();
    element.classList.add(className);
  }
  $("#replay-lines").addEventListener("click", () => art.replay($("#line-gallery")));
  document.querySelectorAll("[data-replay-line]").forEach((button) => {
    button.addEventListener("click", () => art.replay(button));
    button.addEventListener("pointerenter", () => art.replay(button));
  });
  $("#lift-glass").addEventListener("click", (event) => {
    const lifted = $(".glass-study").classList.toggle("is-lifted");
    event.currentTarget.setAttribute("aria-pressed", String(lifted));
    event.currentTarget.lastChild.textContent = lifted ? "盖回玻璃" : "查看底稿";
  });
  $("#toggle-wait").addEventListener("click", (event) => {
    waiting = !waiting;
    $("#waiting-art").classList.toggle("wf-line-waiting", waiting);
    $("#waiting-label").textContent = waiting ? "等待画面成形" : "画面已就绪";
    $("#waiting-art").setAttribute("aria-label", waiting ? "正在逐笔绘制的月亮、远山与狐尾" : "月亮、远山与狐尾线稿");
    const label = waiting ? "暂停等待演示" : "开始等待演示";
    event.currentTarget.setAttribute("aria-label", label);
    event.currentTarget.dataset.tooltip = label;
    event.currentTarget.replaceChildren(icon(waiting ? "pause" : "play"));
    art.sync(document);
  });

  function chosenStyles() {
    return [...document.querySelectorAll(".lab-chip[aria-pressed='true']")]
      .map((chip) => chip.firstChild.textContent.trim()).join(" / ") || "未选风格";
  }
  function updateCard() {
    $("#card-title").textContent = $("#sample-title").value.trim() || "未命名稿纸";
    $("#card-format").textContent = `${$("#sample-format").selectedOptions[0].textContent} · ${chosenStyles()}`;
  }
  $("#sample-title").addEventListener("input", updateCard);
  $("#sample-format").addEventListener("change", updateCard);
  document.querySelectorAll(".lab-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const selected = chip.getAttribute("aria-pressed") !== "true";
      chip.setAttribute("aria-pressed", String(selected));
      if (selected) art.replay(chip);
      updateCard();
    });
  });
  $("#keep-draft").addEventListener("change", (event) => {
    if (event.target.checked) art.replay($(".check-face"));
  });
  $("#sample-favorite").addEventListener("click", (event) => {
    const selected = event.currentTarget.getAttribute("aria-pressed") !== "true";
    event.currentTarget.setAttribute("aria-pressed", String(selected));
    event.currentTarget.setAttribute("aria-label", selected ? "取消收藏稿纸" : "收藏稿纸");
    event.currentTarget.dataset.tooltip = selected ? "取消收藏稿纸" : "收藏稿纸";
    showToast(selected ? "已收藏这张稿纸" : "已取消收藏", event.currentTarget);
  });
  $("#sample-progress").addEventListener("input", (event) => {
    $("#progress-value").value = `${event.target.value}%`;
    $("#sample-progress-bar").setAttribute("aria-valuenow", event.target.value);
    $("#sample-progress-bar").style.setProperty("--progress-value", Number(event.target.value) / 100);
  });
  $("#replay-develop").addEventListener("click", () => replayClass($("#reveal-mask"), "wf-develop-mask"));
  $("#sample-stack").addEventListener("click", () => {
    stackIndex++;
    $("#motion-caption").textContent = stackIndex % 2 ? "山间来信" : "月落远山";
    $(".finished-art > span").textContent = stackIndex % 2 ? "新稿" : "酒狐";
    replayClass($("#reveal-stage"), "wf-stack");
  });

  const modal = $("#sample-modal");
  function syncBlurBudget() {
    document.body.classList.toggle("lab-overlay-active", modal.open || $("#toast-region").childElementCount > 0);
  }
  function dismissToast() {
    const region = $("#toast-region");
    const returnFocus = region.contains(document.activeElement) ? toastTrigger : null;
    clearTimeout(toastTimer);
    region.replaceChildren();
    toastTrigger = null;
    syncBlurBudget();
    if (returnFocus?.isConnected) returnFocus.focus();
  }
  function showToast(message, trigger = document.activeElement) {
    const source = $("#toast-region").contains(trigger) ? toastTrigger : trigger;
    dismissToast();
    toastTrigger = source;
    const toast = document.createElement("div");
    toast.className = "sample-toast wf-glass wf-glass-2";
    const check = document.createElement("span");
    check.dataset.lineArt = "check";
    check.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.textContent = message;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "icon-button";
    close.setAttribute("aria-label", "关闭通知");
    close.dataset.tooltip = "关闭通知";
    close.append(icon("x"));
    close.addEventListener("click", dismissToast);
    toast.append(check, text, close);
    $("#toast-region").append(toast);
    art.hydrate(toast);
    syncBlurBudget();
    replayClass(toast, "wf-bloom");
    toastTimer = setTimeout(dismissToast, 4500);
  }
  function openDialog(event) {
    dismissToast();
    dialogTrigger = event.currentTarget;
    $("#dialog-art-title").textContent = $("#card-title").textContent;
    $("#dialog-details").textContent = `${$("#card-format").textContent} · ${$("#keep-draft").checked ? "保留草稿" : "不保留草稿"} · ${$("#sample-enhance").checked ? "精细描绘" : "标准描绘"}`;
    modal.showModal();
    syncBlurBudget();
    replayClass(modal, "wf-bloom");
    $("#dialog-close").focus();
  }
  $("#sample-dialog").addEventListener("click", openDialog);
  $("#sample-card").addEventListener("click", openDialog);
  $("#dialog-close").addEventListener("click", () => modal.close());
  $("#dialog-back").addEventListener("click", () => modal.close());
  modal.addEventListener("keydown", (event) => {
    if (event.key !== "Tab" || event.ctrlKey || event.altKey || event.metaKey) return;
    const buttons = [...modal.querySelectorAll("button:not([disabled])")];
    const first = buttons[0];
    const last = buttons.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  modal.addEventListener("close", () => {
    syncBlurBudget();
    dialogTrigger?.focus();
  });
  $("#dialog-save").addEventListener("click", () => {
    modal.close();
    showToast("稿纸已保存", dialogTrigger);
  });
  $("#sample-save").addEventListener("click", (event) => showToast("稿纸已保存", event.currentTarget));
  $("#sample-toast").addEventListener("click", (event) => showToast("画面已完成", event.currentTarget));

  if (["full", "reduce"].includes(params.get("motion"))) root.dataset.motion = params.get("motion");
  setTheme(allowedThemes.includes(params.get("theme")) ? params.get("theme") : "light");
  updateMotion();
  root.dataset.labReady = "true";
})();
