import {
  compactProviderName,
  compactWindowLabel,
  displayedPercent,
  quotaTone,
  usageDisplayLabel,
  visibleProviders,
  WIDGET_PROVIDERS,
  widgetWindows,
} from "./widget-model.js";

const { invoke } = window.__TAURI__.core;
const { emitTo, listen } = window.__TAURI__.event;

const providersEl = document.getElementById("widget-providers");
const statusEl = document.getElementById("widget-status");
const dragHandleEl = document.getElementById("widget-drag-handle");
const widgetEl = document.querySelector(".widget");
const stripLogoEl = document.querySelector(".strip-logo");
const openDashboardEl = document.getElementById("open-dashboard");
const taskbarOverlayEl = document.getElementById("taskbar-overlay");
const lockWidgetEl = document.getElementById("lock-widget");
const hideWidgetEl = document.getElementById("hide-widget");

let snapshot = { results: {}, backoffUntil: {}, updatedAt: null };
let preferences = {
  visible: false,
  locked: false,
  strip: false,
  taskbar_overlay: false,
  hidden_providers: [],
  usage_display: "used",
};
let resizeFrame = null;

const nowSec = () => Math.floor(Date.now() / 1000);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function duration(seconds) {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m`;
  return `${Math.max(0, seconds)}s`;
}

function age(timestampMs) {
  if (!timestampMs) return "Waiting…";
  const seconds = Math.max(0, Math.floor((Date.now() - timestampMs) / 1_000));
  if (seconds < 60) return "just now";
  return `${duration(seconds)} ago`;
}

function staleDetails(providerId, quota) {
  if (!quota?.stale) return null;
  const details = ["Cached data"];
  if (quota.stale.observed_at) {
    details[0] = `Cached · ${duration(Math.max(0, nowSec() - quota.stale.observed_at))} old`;
  }
  if (quota.stale.reason) details.push(quota.stale.reason);
  const waitMs = (snapshot.backoffUntil[providerId] ?? 0) - Date.now();
  if (waitMs > 0) details.push(`Retrying in ${duration(Math.ceil(waitMs / 1_000))}`);
  return details.join(" · ");
}

function renderMetric(window_) {
  const tone = quotaTone(window_.percent, window_.severity);
  const metric = el("div", `widget-metric ${tone}`);
  const percent = Math.max(0, Math.min(100, Math.round(displayedPercent(window_.percent, preferences.usage_display))));
  const displayLabel = usageDisplayLabel(preferences.usage_display);
  const reset = window_.resets_at
    ? window_.resets_at > nowSec()
      ? ` · Resets in ${duration(window_.resets_at - nowSec())}`
      : " · Resetting now"
    : "";
  metric.title = `${window_.label}: ${percent}% ${displayLabel}${reset}`;

  const head = el("div", "metric-head");
  head.append(
    el("span", "metric-dot"),
    el("span", "metric-period", compactWindowLabel(window_)),
    el("span", "metric-value", `${percent}%`),
  );

  const bar = el("div", "metric-bar");
  const fill = el("div", "metric-fill");
  fill.style.width = `${percent}%`;
  bar.append(fill);

  metric.append(head, bar);
  return metric;
}

function renderProvider(provider, quota) {
  const row = el("section", `widget-provider${quota?.stale ? " cached" : ""}`);
  const identity = el("div", "provider-identity");
  const name = el("span", "provider-name", compactProviderName(provider, preferences.strip));
  name.title = quota?.plan ? `${provider.name} · ${quota.plan}` : provider.name;
  identity.append(name);

  const stale = staleDetails(provider.id, quota);
  if (stale) {
    const cached = el("span", "cached-label", "cached");
    cached.title = stale;
    identity.append(cached);
    row.title = stale;
  } else if (quota?.plan) {
    identity.append(el("span", "cached-label", quota.plan));
  }
  row.append(identity);

  const metrics = el("div", "widget-metrics");
  if (!quota) {
    metrics.classList.add("single");
    metrics.append(el("span", "provider-state", "…"));
  } else if (quota.status !== "ok") {
    metrics.classList.add("single");
    const quiet = quota.status === "unavailable" || quota.status === "not_configured";
    const state = el("span", `provider-state${quiet ? "" : " problem"}`, quiet ? "—" : "!");
    if (quota.message) state.title = quota.message;
    metrics.append(state);
  } else {
    const windows = widgetWindows(provider.id, quota.windows);
    if (!windows.length) {
      metrics.classList.add("single");
      const missing = el("div", "widget-metric unavailable");
      missing.title = `${provider.name} does not report a 7-day quota.`;
      const head = el("div", "metric-head");
      head.append(el("span", "metric-period", "7d"), el("span", "metric-value", "—"));
      missing.append(head);
      metrics.append(missing);
    } else {
      if (windows.length === 1) metrics.classList.add("single");
      metrics.append(...windows.map(renderMetric));
    }
  }
  row.append(metrics);
  return row;
}

function scheduleResize() {
  if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(() => {
    resizeFrame = null;
    const width = preferences.strip ? stripContentWidth() : widgetContentWidth();
    const height = preferences.strip
      ? 44
      : Math.ceil(widgetEl.getBoundingClientRect().height + 12);
    void invoke("resize_widget", { width, height }).catch(() => {});
  });
}

function number(value) {
  return Number.parseFloat(value) || 0;
}

function horizontalExtras(node) {
  const style = getComputedStyle(node);
  return (
    number(style.paddingLeft) +
    number(style.paddingRight) +
    number(style.borderLeftWidth) +
    number(style.borderRightWidth)
  );
}

function visibleChildrenWidth(node) {
  const children = [...node.children].filter(
    (child) => getComputedStyle(child).display !== "none",
  );
  const style = getComputedStyle(node);
  const gap = number(style.columnGap || style.gap);
  return children.reduce((total, child) => {
    const childStyle = getComputedStyle(child);
    return (
      total +
      Math.max(child.scrollWidth, child.getBoundingClientRect().width) +
      number(childStyle.marginLeft) +
      number(childStyle.marginRight)
    );
  }, Math.max(0, children.length - 1) * gap);
}

function widgetContentWidth() {
  return 298;
}

function stripContentWidth() {
  const logoW =
    stripLogoEl && getComputedStyle(stripLogoEl).display !== "none"
      ? stripLogoEl.getBoundingClientRect().width +
        number(getComputedStyle(stripLogoEl).marginLeft) +
        number(getComputedStyle(stripLogoEl).marginRight)
      : 0;
  const providerWidth = [...providersEl.querySelectorAll(".widget-provider")].reduce(
    (total, row) => {
      const style = getComputedStyle(row);
      return (
        total +
        horizontalExtras(row) +
        visibleChildrenWidth(row.querySelector(".provider-identity")) +
        number(style.columnGap || style.gap) +
        visibleChildrenWidth(row.querySelector(".widget-metrics"))
      );
    },
    0,
  );
  const controlsWidth = horizontalExtras(dragHandleEl) + visibleChildrenWidth(dragHandleEl);
  return Math.ceil(
    logoW +
      providerWidth +
      controlsWidth +
      horizontalExtras(widgetEl) +
      horizontalExtras(document.body) +
      6,
  );
}

function render() {
  const configured = visibleProviders(
    WIDGET_PROVIDERS,
    snapshot.results,
    preferences.hidden_providers,
  );
  const allHidden = WIDGET_PROVIDERS.every(({ id }) => preferences.hidden_providers.includes(id));
  providersEl.replaceChildren(
    ...(configured.length
      ? configured.map((provider) => renderProvider(provider, snapshot.results[provider.id]))
      : [el("p", "widget-empty", allHidden ? "All providers hidden" : "No providers detected")]),
  );
  statusEl.textContent = age(snapshot.updatedAt);
  scheduleResize();
}

function applyPreferences(next) {
  preferences = { ...preferences, ...next };
  document.documentElement.dataset.locked = preferences.locked.toString();
  document.documentElement.dataset.mode = preferences.strip ? "strip" : "widget";
  document.documentElement.dataset.taskbarOverlay = preferences.taskbar_overlay.toString();
  widgetEl.setAttribute(
    "aria-label",
    preferences.strip ? "AI quota strip" : "AI quota widget",
  );
  lockWidgetEl.title = preferences.locked ? "Unlock widget position" : "Lock widget position";
  lockWidgetEl.setAttribute(
    "aria-label",
    preferences.locked ? "Unlock widget position" : "Lock widget position",
  );
  taskbarOverlayEl.title = preferences.taskbar_overlay
    ? "Stop keeping the strip above the taskbar"
    : "Keep strip above the taskbar";
  taskbarOverlayEl.setAttribute("aria-label", taskbarOverlayEl.title);
  taskbarOverlayEl.setAttribute("aria-pressed", preferences.taskbar_overlay.toString());
  hideWidgetEl.title = preferences.strip ? "Hide strip" : "Hide widget";
  hideWidgetEl.setAttribute("aria-label", hideWidgetEl.title);
  render();
}

widgetEl.addEventListener("pointerdown", (event) => {
  if (
    event.button !== 0 ||
    (!preferences.strip && preferences.locked) ||
    (!preferences.strip && !event.target.closest(".widget-head")) ||
    event.target.closest("button")
  )
    return;
  event.preventDefault();
  void invoke("start_widget_drag").catch(() => {});
});

widgetEl.addEventListener("dblclick", (event) => {
  if (event.target.closest("button")) return;
  if (preferences.strip || !event.target.closest(".widget-head")) return;
  void invoke("open_dashboard");
});

openDashboardEl.addEventListener("click", () => void invoke("open_dashboard"));
hideWidgetEl.addEventListener("click", () => void invoke("hide_companion"));
lockWidgetEl.addEventListener("click", () => {
  void invoke("set_widget_locked", { locked: !preferences.locked });
});

taskbarOverlayEl.addEventListener("click", () => {
  void invoke("set_taskbar_overlay", { enabled: !preferences.taskbar_overlay })
    .then(applyPreferences)
    .catch((error) => {
      taskbarOverlayEl.title = `Could not change taskbar overlay: ${error}`;
    });
});

await listen("quota-snapshot", ({ payload }) => {
  snapshot = payload;
  if (payload.theme) document.documentElement.dataset.theme = payload.theme;
  render();
});
await listen("widget-theme-changed", ({ payload }) => {
  document.documentElement.dataset.theme = payload;
});
await listen("widget-preferences-changed", ({ payload }) => applyPreferences(payload));

applyPreferences(await invoke("widget_preferences").catch(() => preferences));
render();
await emitTo("main", "widget-ready").catch(() => {});
setInterval(() => {
  statusEl.textContent = age(snapshot.updatedAt);
  if (Object.keys(snapshot.results).length) render();
}, 30_000);
