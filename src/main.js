import {
  applyClaudeLoginStatus,
  enabledProviders,
  isUserAway,
  missedRefreshCycle,
  providerObservationMs,
  providerRequestFloor,
  providerRetryDelay,
  resumeGraceDeadline,
  settleProviders,
} from "./polling.js";
import { displayedPercent, usageDisplayLabel } from "./widget-model.js";
const { invoke } = window.__TAURI__.core;
const { emitTo, listen } = window.__TAURI__.event;
const currentWindow = window.__TAURI__?.window?.getCurrentWindow?.();

const PROVIDERS = [
  {
    id: "claude",
    name: "Claude",
    command: "claude_quota",
    setup: "Run Claude Code and sign in once.",
    // Claude's undocumented endpoint is more sensitive than the other sources.
    // Poll conservatively while active; the 429 cooldown itself is owned by the
    // Rust side (claude-rate-limit.json) and arrives as retry_after_seconds.
    pollMs: 360_000,
    pauseWhileAway: true,
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex_quota",
    setup: "Open the Codex app and sign in once.",
  },
  {
    id: "antigravity",
    name: "Antigravity",
    command: "antigravity_quota",
    setup: "Sign in to Google Antigravity App (agy CLI) or Antigravity IDE.",
    // Conservative 10-minute cadence with idle pause to respect subscription usage limits.
    pollMs: 600_000,
    pauseWhileAway: true,
  },
  {
    id: "gemini",
    name: "Gemini",
    command: "gemini_quota",
    setup: "Install the optional Browser Bridge, open Gemini, then click the extension icon once.",
    optional: true,
  },
  {
    id: "grok",
    name: "Grok",
    command: "grok_quota",
    setup: "Install the optional Browser Bridge (recommended), or sign in with Grok Build.",
    optional: true,
  },
  {
    id: "grok_bot",
    name: "Grok Bot",
    mark: "GB",
    command: "grok_bot_quota",
    setup: "Install the Grok Bot desktop app and sign in once.",
  },
];

// Three minutes, matching the sibling Claude tray tool's default. Reading a
// quota costs no quota, so the only cost is request volume against six
// undocumented endpoints — and one of them answers 429 if pushed.
const POLL_MS = 180_000;

// Defensive floor for duplicate lifecycle events or future scheduler changes.
// The visible countdown is the only normal refresh trigger.
const MIN_GAP_MS = 20_000;

// Per provider, and escalating: a failure that repeats usually needs time, not
// another attempt. One rate-limited provider must never slow the others.
const BACKOFF_MS = [60_000, 120_000, 300_000];

// The reference Claude monitor stops all network traffic after five minutes
// without keyboard/mouse input, and immediately on workstation lock.
const IDLE_PAUSE_SECONDS = 5 * 60;

// Let Windows networking and provider apps settle before Claude checks resume.
// This avoids racing Claude Desktop/Code immediately after a long sleep.
const CLAUDE_RESUME_GRACE_MS = 120_000;

// "This account has no such quota" only changes if someone subscribes, so there
// is nothing to gain from asking every three minutes.
const UNAVAILABLE_RECHECK_MS = 1_800_000;

// A few points of slack before calling a window "ahead of pace", so a row does
// not flicker in and out of the warning as the clock ticks.
const PACE_TOLERANCE = 4;

const THEME_KEY = "quota-deck-theme-v3";
const STYLE_KEY = "quota-deck-style-v1";
const UI_STYLES = ["rings", "cells", "matrix"];
const STYLE_LABELS = { rings: "Rings", cells: "Cells", matrix: "Matrix" };

const providersEl = document.getElementById("providers");
const providerControlsEl = document.getElementById("provider-controls");
const updatedEl = document.getElementById("updated");
const countdownEl = document.getElementById("countdown");
const widgetModeEl = document.getElementById("widget-mode");
const stripModeEl = document.getElementById("strip-mode");
const themeEl = document.getElementById("theme");
const styleCycleEl = document.getElementById("style-cycle");
const styleLabelEl = document.getElementById("style-label");
const sourcesToggleEl = document.getElementById("sources-toggle");
const detailDrawerEl = document.getElementById("detail-drawer");
const detailTitleEl = document.getElementById("detail-title");
const detailBodyEl = document.getElementById("detail-body");
const detailCloseEl = document.getElementById("detail-close");

let currentStyle = UI_STYLES.includes(localStorage.getItem(STYLE_KEY))
  ? localStorage.getItem(STYLE_KEY)
  : "rings";
let selectedKey = null;

if (styleLabelEl) styleLabelEl.textContent = STYLE_LABELS[currentStyle];

styleCycleEl?.addEventListener("click", () => {
  const nextIdx = (UI_STYLES.indexOf(currentStyle) + 1) % UI_STYLES.length;
  currentStyle = UI_STYLES[nextIdx];
  localStorage.setItem(STYLE_KEY, currentStyle);
  if (styleLabelEl) styleLabelEl.textContent = STYLE_LABELS[currentStyle];
  closeDetail();
  renderProviderResults();
});

sourcesToggleEl?.addEventListener("click", () => {
  sourcesExpanded = !sourcesExpanded;
  sourcesToggleEl.setAttribute("aria-expanded", sourcesExpanded.toString());
  render();
  if (sourcesExpanded) {
    document.querySelector(".source-toggle input")?.focus();
  }
});

detailCloseEl?.addEventListener("click", () => closeDetail());

// ── Frameless Window Controls ───────────────────────────────────────────────
document.getElementById("win-min")?.addEventListener("click", () => {
  void currentWindow?.minimize?.().catch(() => {});
});
document.getElementById("win-max")?.addEventListener("click", () => {
  void currentWindow?.toggleMaximize?.().catch(() => {});
});
document.getElementById("win-close")?.addEventListener("click", () => {
  void currentWindow?.close?.().catch(() => {});
});
document.querySelector(".deck-head")?.addEventListener("dblclick", (event) => {
  if (event.target.closest("button")) return;
  void currentWindow?.toggleMaximize?.().catch(() => {});
});

function closeDetail() {
  selectedKey = null;
  detailDrawerEl?.classList.remove("show");
  providersEl.querySelectorAll(".selected").forEach((n) => n.classList.remove("selected"));
}

function openDetail(key, title, body, cardEl) {
  if (selectedKey === key && detailDrawerEl?.classList.contains("show")) {
    closeDetail();
    return;
  }
  selectedKey = key;
  providersEl.querySelectorAll(".selected").forEach((n) => n.classList.remove("selected"));
  cardEl?.classList.add("selected");
  if (detailTitleEl) detailTitleEl.textContent = title;
  if (detailBodyEl) detailBodyEl.textContent = body;
  detailDrawerEl?.classList.add("show");
}

let widgetPreferences = {
  visible: false,
  locked: false,
  strip: false,
  hidden_providers: [],
  usage_display: "used",
};

const nowSec = () => Math.floor(Date.now() / 1000);

// ── Theme (Locked dark default unless explicitly toggled by user) ───────────

themeEl.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem(THEME_KEY, next);
  document.documentElement.dataset.theme = next;
  void emitTo("widget", "widget-theme-changed", next).catch(() => {});
});

// ── Companion views ──────────────────────────────────────────────────────────

function applyWidgetPreferences(preferences) {
  widgetPreferences = { ...widgetPreferences, ...preferences };
  const widgetActive = widgetPreferences.visible && !widgetPreferences.strip;
  const stripActive = widgetPreferences.visible && widgetPreferences.strip;
  widgetModeEl.setAttribute("aria-pressed", widgetActive.toString());
  stripModeEl.setAttribute("aria-pressed", stripActive.toString());
  widgetModeEl.title = widgetActive ? "Return to dashboard" : "Show desktop widget";
  stripModeEl.title = stripActive ? "Return to dashboard" : "Show strip";
}

async function setDisplayMode(mode, source) {
  try {
    applyWidgetPreferences(await invoke("set_display_mode", { mode }));
  } catch (error) {
    source.title = `Could not change display mode: ${error}`;
  }
}

widgetModeEl.addEventListener("click", () => {
  const active = widgetPreferences.visible && !widgetPreferences.strip;
  void setDisplayMode(active ? "dashboard" : "widget", widgetModeEl);
});

stripModeEl.addEventListener("click", () => {
  const active = widgetPreferences.visible && widgetPreferences.strip;
  void setDisplayMode(active ? "dashboard" : "strip", stripModeEl);
});

// ── Formatting ──────────────────────────────────────────────────────────────

function duration(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m`;
  return `${seconds}s`;
}

function untilReset(resetsAt) {
  if (!resetsAt) return null;
  const left = resetsAt - nowSec();
  return left <= 0 ? "Resetting now" : `Resets in ${duration(left)}`;
}

function ago(unixSeconds) {
  const past = nowSec() - unixSeconds;
  return past < 60 ? "just now" : `${duration(past)} ago`;
}

function updateAge(date) {
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return "just now";

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;

  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** The provider's own severity wins where it offers one — it knows what "close
 *  to the limit" means for a given plan better than a threshold guessed here.
 *  The 70/90 fallbacks match the sibling extensions. */
function meterVar(percent, severity) {
  if (severity === "critical" || severity === "severe") return "var(--crit)";
  if (severity === "warning") return "var(--warn)";
  if (severity === "normal") return percent >= 90 ? "var(--crit)" : "var(--ok)";
  if (percent >= 90) return "var(--crit)";
  if (percent >= 70) return "var(--warn)";
  return "var(--ok)";
}

/** How far through the window we are, as a percentage. Needs both a duration
 *  and an end; a row lacking either gets no pace mark. */
function pacePercent(window_) {
  const { window_seconds: length, resets_at: end } = window_;
  if (!length || !end) return null;
  const elapsed = (nowSec() - (end - length)) / length;
  return Math.min(100, Math.max(0, elapsed * 100));
}

// ── Rendering ───────────────────────────────────────────────────────────────

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function toneForWindow(window_, idx) {
  const sev = window_.severity;
  if (sev === "critical" || sev === "severe" || window_.percent >= 90) {
    return { tone: "crit", stroke: "#f43f5e", valClass: "tone-crit" };
  }
  if (sev === "warning" || window_.percent >= 70) {
    return { tone: "warn", stroke: "#f59e0b", valClass: "tone-warn" };
  }
  return idx % 2 === 1
    ? { tone: "jade", stroke: "#34d399", valClass: "" }
    : { tone: "plat", stroke: "#f8fafc", valClass: "" };
}

function splitWindowLabel(providerName, rawLabel) {
  const parts = rawLabel.split("·").map((s) => s.trim()).filter(Boolean);
  if (parts.length >= 2) {
    return { name: parts[1], period: parts[0] };
  }
  return { name: providerName, period: rawLabel };
}

function buildDetailText(provider, quota, window_) {
  const bits = [];
  const pct = Math.round(displayedPercent(window_.percent, widgetPreferences.usage_display));
  bits.push(`${pct}% ${usageDisplayLabel(widgetPreferences.usage_display)}`);
  if (quota.plan) bits.push(`Plan: ${quota.plan}`);
  const reset = untilReset(window_.resets_at);
  if (reset) bits.push(reset);
  const pace = pacePercent(window_);
  if (pace !== null && window_.percent > pace + PACE_TOLERANCE) {
    bits.push("Ahead of pace");
  }
  if (quota.breakdown?.length) {
    bits.push(
      quota.breakdown.map((s) => `${s.label} ${Math.round(s.percent)}%`).join(" / "),
    );
  }
  if (quota.stale) {
    const when = quota.stale.observed_at ? ago(quota.stale.observed_at) : "cached";
    bits.push(`Cached (${quota.stale.source}, ${when})`);
    if (quota.stale.reason) bits.push(quota.stale.reason);
  }
  return bits.join(" · ");
}

function renderProviderControls(missingProviders) {
  providerControlsEl.replaceChildren();
  sourcesToggleEl?.setAttribute("aria-expanded", sourcesExpanded.toString());
  if (!sourcesExpanded) return;

  const activeIds = new Set(activeProviders().map(({ id }) => id));
  const panel = el("div", "source-picker");
  panel.id = "source-picker";
  const heading = el("div", "source-picker-head");
  heading.append(
    el("strong", null, "Sources & Display"),
    el("span", null, `${activeIds.size} of ${PROVIDERS.length} active`),
  );
  panel.append(heading);

  const list = el("div", "source-list");
  for (const provider of PROVIDERS) {
    const visible = activeIds.has(provider.id);
    const item = el("label", "source-option");
    item.dataset.source = provider.id;
    if (!visible) item.classList.add("is-hidden");

    const mark = el("span", "source-mark", provider.mark ?? provider.name.slice(0, 1));
    mark.dataset.source = provider.id;
    mark.setAttribute("aria-hidden", "true");

    const details = el("span", "source-copy");
    const name = el("span", "source-name", provider.name);
    if (provider.optional) name.append(el("span", "source-optional", "Bridge"));
    details.append(name, el("span", "source-status", providerStatus(provider, visible)));

    const toggle = el("span", "source-toggle");
    const checkbox = el("input");
    checkbox.type = "checkbox";
    checkbox.checked = visible;
    checkbox.dataset.provider = provider.id;
    checkbox.setAttribute("aria-label", `Show ${provider.name}`);
    checkbox.addEventListener("change", () => {
      void setProviderHidden(provider, !checkbox.checked, checkbox);
    });
    toggle.append(checkbox, el("span", "source-switch"));
    item.append(mark, details, toggle);
    list.append(item);
  }
  panel.append(list);
  panel.append(renderUsageDisplay());
  if (bridgePath && missingProviders.some(({ optional }) => optional)) {
    panel.append(renderBridgeHelp());
  }
  providerControlsEl.append(panel);
}

function renderUsageDisplay() {
  const row = el("div", "usage-display-option");
  const copy = el("span", "usage-display-copy");
  copy.append(
    el("strong", null, "Quota values"),
    el("span", null, "Choose consumed or available allowance."),
  );

  const choices = el("div", "usage-display-choices");
  choices.setAttribute("role", "radiogroup");
  choices.setAttribute("aria-label", "Quota value display");
  for (const [mode, label] of [
    ["used", "Used"],
    ["remaining", "Remaining"],
  ]) {
    const choice = el("label", "usage-display-choice");
    const input = el("input");
    input.type = "radio";
    input.name = "usage-display";
    input.value = mode;
    input.checked = widgetPreferences.usage_display === mode;
    input.dataset.usageDisplay = mode;
    input.addEventListener("change", () => {
      if (input.checked) void setUsageDisplay(mode, input);
    });
    choice.append(input, el("span", null, label));
    choices.append(choice);
  }
  row.append(copy, choices);
  return row;
}

async function setUsageDisplay(mode, input) {
  try {
    applyWidgetPreferences(await invoke("set_usage_display", { mode }));
  } catch (error) {
    input.checked = false;
    const current = document.querySelector(
      `[data-usage-display="${widgetPreferences.usage_display}"]`,
    );
    if (current) current.checked = true;
    input.title = `Could not change quota display: ${error}`;
    input.focus();
    return;
  }
  render();
  document.querySelector(`[data-usage-display="${mode}"]`)?.focus();
}

function providerStatus(provider, visible) {
  if (!visible) return "Hidden · polling paused";
  const quota = results[provider.id];
  if (!quota) return "Checking connection…";
  if (quota.status === "not_configured") return provider.setup;
  if (quota.status === "error") return "Shown · retrying automatically";
  if (quota.status === "action_required") return "Shown · needs attention";
  if (quota.status === "unavailable") return "Shown · no quota available";
  return "Shown on Dashboard, Widget & Strip";
}

async function setProviderHidden(provider, hidden, checkbox) {
  try {
    applyWidgetPreferences(await invoke("set_provider_hidden", { id: provider.id, hidden }));
  } catch (error) {
    checkbox.checked = !hidden;
    checkbox.title = `Could not change provider visibility: ${error}`;
    return;
  }
  render();
  document.querySelector(`[data-provider="${provider.id}"]`)?.focus();
  if (hidden) return;

  // Go through fetchProvider directly rather than refresh([provider]): the
  // cycle-level inFlight guard would silently drop a re-tick made while a
  // cycle is running. The provider's own floor and backoff gates still decide
  // whether a request is actually sent.
  const attempted = await fetchProvider(provider);
  if (attempted) noteProviderObservation(results[provider.id]);
  render();
  document.querySelector(`[data-provider="${provider.id}"]`)?.focus();
}

// The one thing the setup steps cannot be written down without: where the app
// actually staged the bridge. The MSI and NSIS bundles install to different
// roots, so this has to be asked for rather than assumed.
function renderBridgeHelp() {
  const block = el("div", "bridge-help");
  block.append(
    el(
      "p",
      "bridge-step",
      "Browser Bridge: open chrome://extensions, turn on Developer mode, " +
        "click Load unpacked and pick this folder, then click the extension icon once.",
    ),
    el("code", "bridge-path", bridgePath),
  );

  const copy = el("button", "bridge-action", "Copy path");
  copy.type = "button";
  copy.addEventListener("click", async () => {
    let label = "Copied";
    try {
      await navigator.clipboard.writeText(bridgePath);
    } catch {
      label = "Copy failed";
    }
    copy.textContent = label;
    setTimeout(() => (copy.textContent = "Copy path"), 1500);
  });

  const open = el("button", "bridge-action", "Open folder");
  open.type = "button";
  open.addEventListener("click", async () => {
    try {
      await invoke("reveal_bridge_dir");
    } catch {
      open.textContent = "Could not open";
      setTimeout(() => (open.textContent = "Open folder"), 1500);
    }
  });

  const actions = el("div", "bridge-actions");
  actions.append(copy, open);
  block.append(actions);
  return block;
}

// The providers the user has left ticked. Only these are scheduled or drawn;
// a hidden provider keeps its results and schedule slot untouched.
function activeProviders() {
  return enabledProviders(PROVIDERS, widgetPreferences.hidden_providers);
}

function allProvidersChecked() {
  return activeProviders().every(({ id }) => results[id]);
}

function configuredProviders() {
  return activeProviders().filter(
    ({ id }) => results[id] && results[id].status !== "not_configured",
  );
}

function render() {
  renderProviderResults();
  const active = activeProviders();
  const checked = allProvidersChecked();
  const missing = checked
    ? active.filter(({ id }) => results[id].status === "not_configured")
    : [];
  renderProviderControls(missing);
}

function renderEmptyState(checked, allHidden) {
  const section = el("section", "provider-empty");
  if (allHidden) {
    section.append(el("h2", null, "All providers hidden"));
    section.append(el("p", null, "Click Sources above to re-enable a provider."));
    return section;
  }
  section.append(el("h2", null, checked ? "No providers detected" : "Checking providers…"));
  section.append(
    el(
      "p",
      null,
      checked
        ? "Sign in to Antigravity App/IDE, Codex, or Claude Code, or open Sources for Browser Bridge setup."
        : "Reading local quota status…",
    ),
  );
  return section;
}

function groupDotTone(quota) {
  if (!quota || quota.status !== "ok" || !quota.windows?.length) return "muted";
  let worst = "ok";
  for (const w of quota.windows) {
    const t = toneForWindow(w, 0).tone;
    if (t === "crit") return "crit";
    if (t === "warn") worst = "warn";
  }
  return worst;
}

function groupBadgeText(quota) {
  if (!quota) return "";
  const parts = [];
  if (quota.stale) parts.push("cached");
  if (quota.plan) parts.push(quota.plan);
  return parts.join(" · ");
}

function renderProviderResults() {
  const active = activeProviders();
  const checked = allProvidersChecked();
  const configured = configuredProviders();

  if (!configured.length) {
    providersEl.replaceChildren(renderEmptyState(checked, active.length === 0));
    publishWidgetSnapshot();
    return;
  }

  const groupsWrap = el("div", "provider-groups");
  const containerClass =
    currentStyle === "rings"
      ? "rings-grid"
      : currentStyle === "cells"
        ? "cells-stack"
        : "matrix-stack";
  let itemIdx = 0;

  for (const provider of configured) {
    const quota = results[provider.id];
    const groupSection = el("section", "provider-group");

    const head = el("div", "group-head");
    const title = el("span", "group-title");
    title.append(el("span", `group-dot ${groupDotTone(quota)}`), document.createTextNode(provider.name));
    head.append(title, el("span", "group-rule"));
    const badge = groupBadgeText(quota);
    if (badge) head.append(el("span", "group-badge", badge));
    groupSection.append(head);

    if (!quota || quota.status !== "ok" || !quota.windows?.length) {
      const card = el("div", "status-card");
      const msg = quota?.message || (quota ? quota.status : "Reading…");
      card.append(
        el("strong", null, provider.name),
        el("span", null, quota?.status === "error" ? "Needs attention" : msg),
      );
      const key = `${provider.id}::status`;
      if (selectedKey === key) card.classList.add("selected");
      card.addEventListener("click", () => openDetail(key, provider.name, msg, card));
      groupSection.append(card);
      groupsWrap.append(groupSection);
      continue;
    }

    const container = el("div", containerClass);
    for (const window_ of quota.windows) {
      const idx = itemIdx++;
      const pct = Math.max(
        0,
        Math.min(100, Math.round(displayedPercent(window_.percent, widgetPreferences.usage_display))),
      );
      const { tone, stroke, valClass } = toneForWindow(window_, idx);
      const { name, period } = splitWindowLabel(provider.name, window_.label);
      const key = `${provider.id}::${window_.label}`;
      const detailTitle = `${provider.name} · ${name} (${period})`;
      const detailText = buildDetailText(provider, quota, window_);

      if (currentStyle === "rings") {
        const card = el("div", "ring-card");
        if (selectedKey === key) card.classList.add("selected");
        const arcLen = 188.5;
        const offset = (arcLen * (1 - pct / 100)).toFixed(1);
        card.innerHTML = `
          <div class="ring-svg-wrap">
            <svg viewBox="0 0 100 100">
              <circle class="ring-bg" cx="50" cy="50" r="40" stroke-dasharray="188.5 251.3"/>
              <circle class="ring-fg" cx="50" cy="50" r="40" stroke="${stroke}" stroke-dasharray="188.5 251.3" stroke-dashoffset="${offset}" style="filter:drop-shadow(0 0 6px ${stroke}66)"/>
            </svg>
            <div class="ring-center"><div class="ring-val ${valClass}">${pct}<small>%</small></div></div>
          </div>`;
        card.append(el("div", "ring-name", name), el("div", "ring-period", period));
        card.addEventListener("click", () => openDetail(key, detailTitle, detailText, card));
        container.append(card);
      } else if (currentStyle === "cells") {
        const card = el("div", `cell-card ${tone}`);
        if (selectedKey === key) card.classList.add("selected");
        card.style.setProperty("--w", `${pct}%`);
        card.append(el("div", "cell-fill"));
        const row = el("div", "cell-row");
        const meta = el("div", "cell-meta");
        meta.append(el("span", "cell-name", name), el("span", "cell-prov", period));
        const val = el("div", `cell-val ${valClass}`, `${pct}`);
        val.append(el("small", null, "%"));
        row.append(meta, val);
        card.append(row);
        card.addEventListener("click", () => openDetail(key, detailTitle, detailText, card));
        container.append(card);
      } else {
        const card = el("div", "matrix-card");
        if (selectedKey === key) card.classList.add("selected");
        const top = el("div", "matrix-top");
        const meta = el("div", "matrix-meta");
        meta.append(el("span", "matrix-name", name), el("span", "matrix-prov", period));
        const val = el("div", `matrix-val ${valClass}`, `${pct}`);
        val.append(el("small", null, "%"));
        top.append(meta, val);
        const bar = el("div", "matrix-bar");
        const filled = pct === 0 ? 0 : Math.max(1, Math.round((pct / 100) * 20));
        for (let i = 0; i < 20; i++) {
          bar.append(el("div", i < filled ? `seg on ${tone}` : "seg"));
        }
        card.append(top, bar);
        card.addEventListener("click", () => openDetail(key, detailTitle, detailText, card));
        container.append(card);
      }
    }

    groupSection.append(container);
    groupsWrap.append(groupSection);
  }

  providersEl.replaceChildren(groupsWrap);
  publishWidgetSnapshot();
}

function noteProviderObservation(result) {
  const observedAt = providerObservationMs(result);
  if (observedAt == null) return;
  if (!lastUpdatedAt || observedAt > lastUpdatedAt.getTime()) {
    lastUpdatedAt = new Date(observedAt);
  }
}

function publishWidgetSnapshot() {
  const backoffUntil = Object.fromEntries(
    PROVIDERS.map(({ id }) => [id, schedule[id]?.backoffUntil ?? 0]),
  );
  void emitTo("widget", "quota-snapshot", {
    results,
    backoffUntil,
    updatedAt: lastUpdatedAt?.getTime() ?? null,
    theme: document.documentElement.dataset.theme,
  }).catch(() => {});
}

// ── Polling ─────────────────────────────────────────────────────────────────

const results = {};
const schedule = {};
let inFlight = false;
let lastUpdatedAt = null;
let nextRefreshAt = null;
let refreshTimer = null;
let sourcesExpanded = false;
let bridgePath = null;

document.addEventListener("pointermove", (event) => {
  const card = event.target?.closest?.(".ring-card");
  if (!card) return;
  const rect = card.getBoundingClientRect();
  card.style.setProperty("--mx", `${(event.clientX - rect.left).toFixed(1)}px`);
  card.style.setProperty("--my", `${(event.clientY - rect.top).toFixed(1)}px`);
});

document.addEventListener("pointerdown", (event) => {
  if (
    !sourcesExpanded ||
    providerControlsEl.contains(event.target) ||
    sourcesToggleEl?.contains(event.target)
  ) {
    return;
  }
  sourcesExpanded = false;
  render();
});

// ── Antigravity-Inspired Magnetic Spring-Lattice Particle Field ─────────────
(() => {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const bgCanvas = document.getElementById("particles");
  const fxCanvas = document.getElementById("fx-layer");
  const shell = document.getElementById("deck-shell");
  if (!bgCanvas || !fxCanvas || !shell) return;
  const bgCtx = bgCanvas.getContext("2d");
  const fxCtx = fxCanvas.getContext("2d");
  let w = 0;
  let h = 0;
  let dots = [];
  const waves = [];
  const mouse = { x: -999, y: -999, active: false };

  function buildLattice() {
    dots = [];
    const spacing = 22;
    for (let y = 12; y < h; y += spacing) {
      for (let x = 12; x < w; x += spacing) {
        dots.push({ ox: x, oy: y, x, y, vx: 0, vy: 0, phase: x * 0.018 + y * 0.014 });
      }
    }
  }

  function resize() {
    const r = shell.getBoundingClientRect();
    w = bgCanvas.width = fxCanvas.width = r.width;
    h = bgCanvas.height = fxCanvas.height = r.height;
    buildLattice();
  }
  resize();
  new ResizeObserver(resize).observe(shell);

  shell.addEventListener("pointermove", (e) => {
    const r = shell.getBoundingClientRect();
    mouse.x = e.clientX - r.left;
    mouse.y = e.clientY - r.top;
    mouse.active = true;
  });
  shell.addEventListener("pointerleave", () => {
    mouse.active = false;
    mouse.x = mouse.y = -999;
  });
  shell.addEventListener("pointerdown", (e) => {
    const r = shell.getBoundingClientRect();
    waves.push({ x: e.clientX - r.left, y: e.clientY - r.top, radius: 0, speed: 5.2, max: 240, life: 1 });
  });

  let t = 0;
  function tick() {
    if (document.hidden) {
      requestAnimationFrame(tick);
      return;
    }
    t += 0.018;
    bgCtx.clearRect(0, 0, w, h);
    fxCtx.clearRect(0, 0, w, h);
    const isDark = document.documentElement.dataset.theme === "dark";

    for (let i = waves.length - 1; i >= 0; i--) {
      const wv = waves[i];
      wv.radius += wv.speed;
      wv.life = Math.max(0, 1 - wv.radius / wv.max);
      if (wv.life <= 0) waves.splice(i, 1);
    }

    for (const d of dots) {
      let tx = d.ox + Math.sin(t + d.phase) * 1.4;
      let ty = d.oy + Math.cos(t * 0.85 + d.phase) * 1.4;
      let energy = 0;

      if (mouse.active) {
        const dx = d.ox - mouse.x;
        const dy = d.oy - mouse.y;
        const dist = Math.hypot(dx, dy);
        const radius = 115;
        if (dist < radius && dist > 0.5) {
          const f = Math.pow(1 - dist / radius, 2);
          tx += (dx / dist) * f * 12;
          ty += (dy / dist) * f * 12;
          energy = Math.max(energy, f * 0.85);
        }
      }

      for (const wv of waves) {
        const dx = d.ox - wv.x;
        const dy = d.oy - wv.y;
        const dist = Math.hypot(dx, dy);
        const band = Math.abs(dist - wv.radius);
        if (band < 34) {
          const wf = (1 - band / 34) * wv.life;
          if (dist > 0.5) {
            tx += (dx / dist) * wf * 9;
            ty += (dy / dist) * wf * 9;
          }
          energy = Math.max(energy, wf);
        }
      }

      d.vx = (d.vx + (tx - d.x) * 0.14) * 0.78;
      d.vy = (d.vy + (ty - d.y) * 0.14) * 0.78;
      d.x += d.vx;
      d.y += d.vy;

      if (energy > 0.04) {
        fxCtx.beginPath();
        fxCtx.arc(d.x, d.y, 1.0 + energy * 1.45, 0, Math.PI * 2);
        fxCtx.fillStyle = isDark
          ? `rgba(248, 250, 252, ${0.14 + energy * 0.62})`
          : `rgba(15, 23, 42, ${0.12 + energy * 0.45})`;
        fxCtx.fill();
      } else {
        bgCtx.beginPath();
        bgCtx.arc(d.x, d.y, 0.85, 0, Math.PI * 2);
        bgCtx.fillStyle = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(15, 23, 42, 0.08)";
        bgCtx.fill();
      }
    }
    requestAnimationFrame(tick);
  }
  tick();
})();

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !sourcesExpanded) return;
  sourcesExpanded = false;
  render();
  document.querySelector(".sources-trigger")?.focus();
});

function slot(id) {
  return (schedule[id] ??= {
    lastAttempt: 0,
    backoffUntil: 0,
    recheckAfter: 0,
    failures: 0,
    retryingRateLimit: false,
  });
}

async function fetchProvider(provider, { userAway = false } = {}) {
  const state = slot(provider.id);
  const now = Date.now();

  if (provider.pauseWhileAway && userAway) return false;

  if (provider.id === "claude") {
    try {
      const issue = applyClaudeLoginStatus(state, await invoke("claude_login_status"));
      if (issue) {
        results[provider.id] = { status: "action_required", provider: "claude", message: issue };
        return true;
      }
    } catch {
      // A local metadata read failure must not bypass the HTTP cooldown.
    }
  }

  // A provider that asked us to slow down stays untouched until its backoff ends.
  if (now < state.backoffUntil) return false;
  if (now < state.recheckAfter) return false;
  const providerFloor = providerRequestFloor(provider, state.retryingRateLimit, MIN_GAP_MS);
  if (now - state.lastAttempt < providerFloor) return false;
  state.lastAttempt = now;

  try {
    results[provider.id] = await invoke(provider.command);
  } catch (error) {
    // A command that throws is a bug in the deck, not a provider outage; say so
    // rather than blaming the vendor.
    results[provider.id] = {
      status: "error",
      message: `The deck could not run its ${provider.name} check: ${error}`,
    };
  }

  const status = results[provider.id]?.status;
  const retryAfterSeconds = results[provider.id]?.retry_after_seconds;
  const rateLimited =
    typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds);
  state.backoffUntil = 0;
  state.recheckAfter = 0;

  const retryDelay = providerRetryDelay(
    results[provider.id],
    provider,
    state.failures,
    BACKOFF_MS,
  );

  if (retryDelay !== null) {
    state.backoffUntil = Date.now() + retryDelay;
    state.failures += 1;
    state.retryingRateLimit = rateLimited;
  } else {
    // An unavailable quota is a settled answer, not a failure: no escalation,
    // but no point asking again soon either.
    if (status === "unavailable") state.recheckAfter = Date.now() + UNAVAILABLE_RECHECK_MS;
    state.failures = 0;
    state.retryingRateLimit = false;
  }
  return true;
}

function updateRefreshStatus() {
  if (activeProviders().length === 0) {
    updatedEl.textContent = "All providers hidden";
    countdownEl.textContent = "";
    return;
  }

  const checked = allProvidersChecked();
  const hasConfiguredProvider = configuredProviders().length > 0;

  if (checked && !hasConfiguredProvider) {
    updatedEl.textContent = "Waiting for a provider";
    if (inFlight) {
      countdownEl.textContent = "Checking providers…";
      return;
    }
    if (!nextRefreshAt) {
      countdownEl.textContent = "Provider check scheduled";
      return;
    }
    const seconds = Math.max(0, Math.ceil((nextRefreshAt - Date.now()) / 1000));
    countdownEl.textContent = `Checking again in ${duration(seconds)}`;
    return;
  }

  updatedEl.textContent = lastUpdatedAt
    ? `Last updated: ${updateAge(lastUpdatedAt)}`
    : "Last updated: —";

  if (inFlight) {
    countdownEl.textContent = "Refreshing…";
    return;
  }
  if (!nextRefreshAt) {
    countdownEl.textContent = "Refresh scheduled";
    return;
  }
  const seconds = Math.max(0, Math.ceil((nextRefreshAt - Date.now()) / 1000));
  countdownEl.textContent = `Refresh in ${duration(seconds)}`;
}

async function refresh(providers = activeProviders(), { markUpdated = true } = {}) {
  if (inFlight) return;
  inFlight = true;
  updateRefreshStatus();

  const checksActivity = providers.some((provider) => provider.pauseWhileAway);
  const activity = checksActivity ? await invoke("system_activity").catch(() => null) : null;
  const userAway = isUserAway(activity, IDLE_PAUSE_SECONDS);
  await settleProviders(
    providers,
    (provider) => fetchProvider(provider, { userAway }),
    (provider) => {
      if (markUpdated) noteProviderObservation(results[provider.id]);
      renderProviderResults();
      updateRefreshStatus();
    },
  );

  render();
  inFlight = false;
  updateRefreshStatus();
}

function scheduleNextRefresh() {
  clearTimeout(refreshTimer);
  nextRefreshAt = Date.now() + POLL_MS;
  const scheduledAt = nextRefreshAt;
  updateRefreshStatus();
  refreshTimer = setTimeout(async () => {
    if (missedRefreshCycle(Date.now(), scheduledAt, POLL_MS)) deferClaudeAfterResume();
    await refresh();
    scheduleNextRefresh();
  }, POLL_MS);
}

await listen("widget-ready", publishWidgetSnapshot);
await listen("widget-preferences-changed", ({ payload }) => {
  applyWidgetPreferences(payload);
  render();
});
applyWidgetPreferences(await invoke("widget_preferences").catch(() => widgetPreferences));

render();
// Resolved once: the staging path only changes if the user moves their profile.
// A failure here just hides the copy/open shortcuts; the README still has the path.
bridgePath = await invoke("bridge_dir").catch(() => null);

// Rust emits this tick outside the WebView. It recovers an overdue global cycle
// when Chromium throttles the hidden dashboard and still lets Claude retry an
// expired 429 independently between those cycles.
function refreshFromNativeTick() {
  if (inFlight) return;
  if (nextRefreshAt && Date.now() >= nextRefreshAt) {
    void (async () => {
      await refresh();
      scheduleNextRefresh();
    })();
    return;
  }
  const claude = activeProviders().find(({ id }) => id === "claude");
  if (claude) void refresh([claude], { markUpdated: false });
}

function deferClaudeAfterResume() {
  const state = slot("claude");
  state.recheckAfter = resumeGraceDeadline(
    Date.now(),
    state.recheckAfter,
    CLAUDE_RESUME_GRACE_MS,
  );
}

await listen("system-activity-resumed", deferClaudeAfterResume);
await listen("active-refresh-tick", refreshFromNativeTick);

await refresh();
scheduleNextRefresh();
setInterval(updateRefreshStatus, 1000);

// Countdowns and backoff timers are relative, so they go stale between polls
// even when the data does not.
setInterval(() => {
  // A render rebuilds the providers panel, so it would take focus off a
  // checkbox someone is on. Relative times can wait for the next tick.
  if (providerControlsEl.contains(document.activeElement)) return;
  if (Object.keys(results).length) render();
}, 30_000);

// Chromium may throttle this WebView while the tray window is hidden. On
  // reveal, refresh browser-backed caches, notice an Antigravity IDE or Grok
  // Bot sign-in that appeared since, and let Claude catch up after an idle or
  // locked stretch.
// Provider floors and backoff still suppress duplicate calls.
function resumeProviders() {
  return activeProviders().filter(
    ({ id }) =>
      id === "claude" ||
      id === "antigravity" ||
      id === "gemini" ||
      id === "grok" ||
      id === "grok_bot",
  );
}

function refreshAfterReveal() {
  if (document.hidden) return;
  if (missedRefreshCycle(Date.now(), nextRefreshAt, POLL_MS)) deferClaudeAfterResume();
  void refresh(resumeProviders(), { markUpdated: false });
}

document.addEventListener("visibilitychange", refreshAfterReveal);
window.addEventListener("focus", refreshAfterReveal);
