"use strict";

/* Case Log, server-free edition. Cases live on this device (IndexedDB) and sync, end-to-end
   encrypted, with the friend's other paired devices. No account, no server that can read them. */

import * as L from "./local.js";
import * as Sync from "./sync.js";
import { imaWorkbook } from "./exports.js";
import { CONTACT_EMAIL } from "./config.js";
import { SYLLABI, SYLLABUS_ORDER, roleLabel, columnsFor, addCase as addToCounts, remaining, share, overallShare } from "./syllabi.js";
import qrcode from "./vendor/qrcode.mjs";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const PREFS_KEY = "caselog.prefs.v1";
const coarse = window.matchMedia("(pointer: coarse)").matches;

const state = {
  meta: null,
  catByKey: {},
  procedures: [],
  picked: [],
  mainUid: null, // set when the user overrides which marked procedure the operation counts as
  forced: [], // where several procedures count per operation: the ones the user chose to count
  role: "primary",
  date: "today",
  sort: "syllabus",
  view: "log",
  progress: null,
  progressStale: true,
  cases: { q: "", incomplete: false, category: "", sort: "date", dir: "desc", items: [], total: 0, stale: true },
  editing: null,
  editRole: "primary",
  resultIndex: -1,
};

/* ------------------------------------------------------------------- api */

// The NAS version talked to a server; here the same calls go to this device's own data.
async function api(path, { method = "GET", body } = {}) {
  const url = new URL(path, location.href);
  const p = url.searchParams;
  const m = url.pathname.match(/\/api\/cases\/([^/]+)$/);
  if (url.pathname.endsWith("/api/meta")) return L.meta();
  if (url.pathname.endsWith("/api/progress")) return L.progress();
  if (url.pathname.endsWith("/api/settings")) return L.saveSettings(body);
  if (url.pathname.endsWith("/api/cases") && method === "GET") {
    return L.listCases({ q: p.get("q") || "", incomplete: p.get("incomplete") === "1", category: p.get("category") || "",
      sort: p.get("sort") || "date", dir: p.get("dir") || "desc",
      limit: +(p.get("limit") || 100), offset: +(p.get("offset") || 0) });
  }
  if (url.pathname.endsWith("/api/cases") && method === "POST") return L.createCase(body);
  if (m && method === "PUT") return L.updateCase(decodeURIComponent(m[1]), body);
  if (m && method === "DELETE") return L.deleteCase(decodeURIComponent(m[1]));
  throw new Error(`Unknown request ${method} ${path}`);
}

async function loadMeta() {
  state.meta = await api("/api/meta");
  applyMeta();
}

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function he(text) {
  return h("span", { class: "he", lang: "he", dir: "rtl" }, text);
}

function newId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function store(key, value) {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (_) { /* private mode or storage blocked */ }
}

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (_) {
    return fallback;
  }
}

function isoLocal(d) {
  const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return z.toISOString().slice(0, 10);
}

const todayISO = () => isoLocal(new Date());

function yesterdayISO() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return isoLocal(d);
}

function caseDate() {
  if (state.date === "today") return todayISO();
  if (state.date === "yesterday") return yesterdayISO();
  return state.date;
}

function formatDay(iso) {
  const d = new Date(iso + "T12:00:00");
  if (iso === todayISO()) return "Today";
  if (iso === yesterdayISO()) return "Yesterday";
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

let toastTimer = null;

function toast(text, actionLabel, action) {
  const box = $("#toast");
  $("#toast-text").textContent = text;
  const btn = $("#toast-action");
  btn.hidden = !actionLabel;
  btn.textContent = actionLabel || "";
  btn.onclick = () => {
    box.hidden = true;
    if (action) action();
  };
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), actionLabel ? 8000 : 4500);
}

function applyMeta() {
  const m = state.meta;
  const syl = m.syllabus;
  state.catByKey = Object.fromEntries(syl.categories.map((c) => [c.key, c]));
  const byName = new Map();
  for (const p of syl.presets) byName.set(p.name.toLowerCase(), p);
  for (const p of m.custom_procedures) if (!byName.has(p.name.toLowerCase())) byName.set(p.name.toLowerCase(), p);
  state.procedures = [...byName.values()].filter((p) => state.catByKey[p.category]);
  state.procByName = new Map(state.procedures.map((p) => [p.name.toLowerCase(), p]));

  renderQuickPicks();
  renderAttendingChips();
  fillDatalist("#attending-list", m.attendings);
  fillDatalist("#site-list", m.sites);
  fillDatalist("#all-procedures", state.procedures.map((p) => p.name));
  if (!$("#f-site").value) $("#f-site").value = load(PREFS_KEY, {}).site || m.sites[0] || "";

  const sel = $("#e-category");
  sel.replaceChildren(...categoryOptions());
  if (state.syllabusId !== m.syllabus_id) {
    // The syllabus changed (here or on a paired device): start the form over with its roles.
    state.syllabusId = m.syllabus_id;
    state.picked = [];
    state.forced = [];
    state.mainUid = null;
    if (!syl.roles.some((r) => r.key === state.role)) state.role = "primary";
  }
  renderRoles();
  renderSyllabusPanel();
  $("#picked-hint").textContent = syl.per_operation > 1
    ? `Up to ${syl.per_operation} different procedures in one operation each count, as they're reported in the IMA ` +
      "system; each is saved as its own line. Others are listed with them."
    : "One operation, logged once. It counts as the most significant procedure whose syllabus target isn't met " +
      "yet; the others are listed with it.";
  $("#syllabus-name").textContent = syl.name;
  $("#set-name").value = m.settings.resident_name || "";
  $("#about-text").textContent = aboutText(syl);
}

function aboutText(syl) {
  const where = "Your cases are stored on this device (and on your other devices once you pair them); the sync " +
    "service only ever sees them encrypted.";
  if (syl.id === "uro2022") {
    return `Targets come from the appendix to the IMA ${syl.name.toLowerCase()}. "In children" counts patients under ` +
      `${syl.child_age_limit}. Laparoscopic and robotic kidney or adrenal cases count toward the minimally invasive ` +
      "target. When an operation has several procedures, it counts as the most significant one whose targets aren't " +
      `met yet. ${where}`;
  }
  if (syl.id === "gs2022") {
    return "Targets come from appendix A (the operations syllabus) of the IMA general surgery syllabus 2022. " +
      "Resident-instructor cases count in the primary surgeon column and toward the 60 instructor cases. Up to 3 " +
      "different procedures in one operation each count. Laparoscopic and open targets, and the complex and basic " +
      "laparoscopic totals, count primary surgeon and instructor cases; robotic counts as laparoscopic. Set your " +
      `residency start date in More to see the yearly targets. ${where}`;
  }
  return "Targets come from the detailed list in the IMA general surgery syllabus 2008, version 1.0. The list for " +
    "the specialist title has operations as first surgeon and as first assistant-instructor; \"participation\" " +
    "targets count first assistant and first assistant-instructor cases. Recurrent hernias and acute or trauma " +
    "laparotomies count when you log them under those procedure names. When an operation has several procedures, " +
    `it counts as the most significant one whose targets aren't met yet. ${where}`;
}

function roleButtons(container) {
  container.replaceChildren(...state.meta.syllabus.roles.map((r) =>
    h("button", { type: "button", "data-role": r.key, title: r.long, "aria-pressed": "false" }, r.en)));
}

function renderRoles() {
  roleButtons($("#role-seg"));
  roleButtons($("#e-role"));
  setRole(state.role, false);
}

function renderSyllabusPanel() {
  const syl = state.meta.syllabus;
  $("#syl-current").textContent = syl.name;
  $("#start-row").hidden = !syl.per_year;
  $("#set-start").value = state.meta.settings.residency_start || "";
}

function categoryOptions(withBlank = false) {
  const syl = state.meta.syllabus;
  const out = [];
  if (withBlank) out.push(h("option", { value: "" }, "Choose syllabus category"));
  for (const [gkey, g] of Object.entries(syl.groups)) {
    const og = h("optgroup", { label: g.en });
    for (const c of syl.categories.filter((c) => c.group === gkey)) og.append(h("option", { value: c.key }, c.en));
    out.push(og);
  }
  return out;
}

function fillDatalist(sel, values) {
  $(sel).replaceChildren(...values.map((v) => h("option", { value: v })));
}

function renderQuickPicks() {
  const box = $("#quick-picks");
  box.classList.add("grid");
  box.replaceChildren(
    ...state.meta.quick_picks
      .filter((p) => state.catByKey[p.category])
      .map((p) =>
        h("button", {
          type: "button",
          class: "chip",
          "aria-pressed": String(state.picked.some((x) => x.name === p.name)),
          onclick: () => togglePick(p),
        }, p.name)
      )
  );
}

// Every attending you've logged, most recent first. "Edit list" lets you hide names you no
// longer need (and bring them back); hidden names sync to your other devices.
async function setAttendingHidden(name, hidden) {
  const cur = state.meta.hidden_attendings.filter((x) => x !== name);
  if (hidden) cur.push(name);
  try {
    await api("/api/settings", { method: "PUT", body: { hidden_attendings: cur } });
  } catch (ex) {
    toast(ex.message);
    return;
  }
  state.meta.hidden_attendings = cur;
  renderAttendingChips();
}

const attendingNames = (v) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean);

function renderAttendingChips() {
  const current = attendingNames($("#f-attending").value);
  const hidden = new Set(state.meta.hidden_attendings);
  const all = state.meta.attendings;
  const editing = state.editAttendings && all.length > 0;
  const chips = [];
  for (const n of all) {
    const isHidden = hidden.has(n);
    if (isHidden && !editing) continue;
    if (editing) {
      chips.push(h("button", {
        type: "button",
        class: `chip chip-edit${isHidden ? " chip-hidden" : ""}`,
        "aria-label": isHidden ? `Show ${n} again` : `Hide ${n}`,
        onclick: () => setAttendingHidden(n, !isHidden),
      }, h("bdi", {}, n), h("span", { class: "chip-x", "aria-hidden": "true" }, isHidden ? "+" : "×")));
    } else {
      chips.push(h("button", {
        type: "button",
        class: "chip",
        "aria-pressed": String(current.includes(n)),
        onclick: () => {
          // Tap to add this attending to the case, tap again to take them off.
          const now = attendingNames($("#f-attending").value);
          $("#f-attending").value = (now.includes(n) ? now.filter((x) => x !== n) : [...now, n]).join(", ");
          renderAttendingChips();
        },
      }, n));
    }
  }
  $("#attending-chips").replaceChildren(...chips);
  const btn = $("#attending-edit");
  btn.hidden = !all.length;
  btn.textContent = editing ? "Done" : "Edit list";
  $("#attending-edit-hint").hidden = !editing;
}

function togglePick(p) {
  const existing = state.picked.find((x) => x.name === p.name);
  if (existing) removePick(existing, false);
  else addPick(p, false);
  renderPicked();
}

// Mark a procedure. `parent` is set when it's marked automatically as part of another one.
function addPick(p, render = true, parent = null) {
  const pick = {
    uid: newId(), name: p.name, category: p.category || "", approach: p.approach || "",
    auto: !!parent, parents: parent ? [parent.uid] : [],
  };
  if (!parent && pick.category) {
    // Marking a procedure yourself replaces one marked automatically in the same category,
    // e.g. tapping "Cystoscopy + retrograde pyelogram" after TURBT replaces "Cystoscopy, rigid".
    state.picked = state.picked.filter((x) => !(x.auto && x.category === pick.category));
    if (!state.picked.some((x) => x.uid === state.mainUid)) state.mainUid = null;
  }
  state.picked.push(pick);
  if (!parent) addCompanions(pick);
  if (render) renderPicked();
  return pick;
}

// Also mark the procedures that are part of this one almost every time (TURBT -> cystoscopy),
// unless something in the same syllabus category is marked already.
function addCompanions(pick) {
  const names = (state.meta.syllabus.companions || {})[pick.name] || [];
  for (const name of names) {
    const comp = state.procByName.get(name.toLowerCase());
    if (!comp) continue;
    const same = state.picked.find((x) => x !== pick &&
      (x.name.toLowerCase() === name.toLowerCase() || x.category === comp.category));
    if (same) {
      if (same.auto && !same.parents.includes(pick.uid)) same.parents.push(pick.uid);
      continue;
    }
    addPick(comp, false, pick);
  }
}

// Unmark a procedure, and any procedure that was marked automatically only because of it.
function removePick(p, render = true) {
  state.picked = state.picked.filter((x) => x !== p);
  state.forced = state.forced.filter((u) => u !== p.uid);
  for (const x of state.picked) x.parents = x.parents.filter((u) => u !== p.uid);
  state.picked = state.picked.filter((x) => !(x.auto && !x.parents.length));
  if (!state.picked.some((x) => x.uid === state.mainUid)) state.mainUid = null;
  if (render) renderPicked();
}

// How "major" a procedure is. Presets carry their own weight; anything else gets its category's.
function weightOf(p) {
  if (!p.category) return -1;
  const known = state.procByName && state.procByName.get(p.name.toLowerCase());
  if (known && known.weight !== undefined && known.category === p.category) return known.weight;
  return state.catByKey[p.category].weight;
}

const cloneCounts = (p) => ({ cols: { ...p.cols }, sub: p.sub.map((x) => ({ ...x })) });

// Would logging this procedure, with this role and patient age, bring its syllabus targets
// closer? False once those targets are met: an assistant case when only primary-surgeon cases
// are missing, or an adult case when only the children quota is left, also counts as met.
function stillNeeded(pick, counts, role, age) {
  const cat = state.catByKey[pick.category];
  const before = cat && counts[pick.category];
  if (!before) return false;
  const after = cloneCounts(before);
  addToCounts(state.meta.syllabus, { [pick.category]: after },
    { category: pick.category, role, age, approach: pick.approach, procedure: pick.name });
  return remaining(cat, after) < remaining(cat, before);
}

function formAge() {
  const v = $("#f-age").value.trim().replace(",", ".");
  return /^\d{1,3}(\.\d)?$/.test(v) ? Number(v) : null;
}

// Marked procedures, most significant first (the first marked wins a tie), each flagged with
// whether its category still needs this case. Before progress has loaded, every one counts as needed.
function rankPicks() {
  const counts = currentCounts();
  const age = formAge();
  return state.picked
    .map((p, i) => ({ p, i, w: weightOf(p), needed: counts ? stillNeeded(p, counts, state.role, age) : !!p.category }))
    .sort((a, b) => b.w - a.w || a.i - b.i);
}

// The procedure an operation counts as: the user's choice if they made one, otherwise the most
// significant marked procedure whose syllabus targets aren't met yet (TURBT + cystoscopy -> TURBT,
// or cystoscopy once the TURBT targets are met). If every one is met, the most significant.
// Where several procedures count per operation (general surgery 2022: up to 3), the ones that
// count: those the user chose, then the most significant ones still needed, then the rest.
function countedPicks(ranked = rankPicks()) {
  const k = state.meta.syllabus.per_operation || 1;
  if (k === 1) {
    const m = mainPick(ranked);
    return m ? [m] : [];
  }
  const withCat = ranked.filter((r) => r.p.category);
  const forced = state.forced.map((u) => state.picked.find((p) => p.uid === u)).filter(Boolean);
  const order = [...forced, ...withCat.filter((r) => r.needed).map((r) => r.p), ...withCat.map((r) => r.p)];
  return [...new Set(order)].slice(0, k);
}

function mainPick(ranked = rankPicks()) {
  const chosen = state.picked.find((p) => p.uid === state.mainUid);
  if (chosen) return chosen;
  if (!ranked.length) return null;
  return (ranked.find((r) => r.needed) || ranked[0]).p;
}

function pickItem(p, kind, needed) {
  const cat = state.catByKey[p.category];
  const full = needed === false && state.progress;
  let sub;
  if (!cat) sub = "New procedure";
  else if (kind === "main") sub = `Counts as ${cat.en}${full ? ". Target already met" : ""}`;
  else if (kind === "extra") sub = full ? "Target met, not counted" : "Included, not counted";
  else sub = `${cat.en}${full ? ". Target already met" : ""}`;
  const parents = p.auto ? state.picked.filter((x) => p.parents.includes(x.uid)).map((x) => x.name) : [];
  if (parents.length) sub = `Added with ${parents.join(" and ")}. ${sub}`;
  const li = h("li", { class: `pick${kind === "extra" ? " extra" : ""}` },
    h("div", {},
      h("span", { class: "pick-name" }, p.name),
      h("span", { class: "pick-cat" }, sub)),
    kind === "extra" && cat
      ? h("button", {
        type: "button",
        class: "count-this",
        "aria-label": `Count this operation as ${p.name} instead`,
        onclick: () => {
          if ((state.meta.syllabus.per_operation || 1) > 1) {
            state.forced = [p.uid, ...state.forced.filter((u) => u !== p.uid)].slice(0, state.meta.syllabus.per_operation);
          } else state.mainUid = p.uid;
          renderPicked();
        },
      }, "Count this")
      : h("span", {}),
    h("button", {
      type: "button",
      class: "remove",
      "aria-label": `Remove ${p.name}`,
      onclick: () => removePick(p),
    }, "×"));
  if (!cat) {
    const sel = h("select", { "aria-label": `Syllabus category for ${p.name}` }, ...categoryOptions(true));
    sel.addEventListener("change", () => {
      p.category = sel.value;
      renderPicked();
    });
    li.append(sel);
  } else if (cat.ask_approach && kind !== "extra") {
    const opts = [["open", "Open"], ["lap", "Laparoscopic"], ["robotic", "Robotic"]];
    li.append(h("div", { class: "seg", role: "group", "aria-label": `Approach for ${p.name}` },
      ...opts.map(([v, label]) => h("button", {
        type: "button",
        "aria-pressed": String(p.approach === v),
        onclick: () => {
          p.approach = v;
          renderPicked();
        },
      }, label))));
  }
  return li;
}

function renderPicked() {
  const list = $("#picked");
  const ranked = rankPicks();
  const needed = new Map(ranked.map((r) => [r.p, r.needed]));
  const counted = countedPicks(ranked);
  if (state.picked.length < 2) {
    list.replaceChildren(...state.picked.map((p) => pickItem(p, "single", needed.get(p))));
  } else {
    list.replaceChildren(
      ...counted.map((p) => pickItem(p, "main", needed.get(p))),
      ...ranked.filter((r) => !counted.includes(r.p)).map((r) => pickItem(r.p, "extra", r.needed)));
  }
  $("#picked-hint").hidden = state.picked.length < 2;
  renderQuickPicks();
}

function setRole(role, render = true) {
  state.role = role;
  $$("#role-seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.role === role)));
  if (render) renderPicked();
}

function setDate(mode) {
  if (mode === todayISO()) mode = "today";
  if (mode === yesterdayISO()) mode = "yesterday";
  state.date = mode;
  $$("#date-seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.date === mode)));
  const other = mode !== "today" && mode !== "yesterday";
  $("#date-other").classList.toggle("on", other);
  $("#date-other").setAttribute("aria-pressed", String(other));
  $("#date-other-text").textContent = other
    ? new Date(mode + "T12:00:00").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short",
      ...(mode.slice(0, 4) === todayISO().slice(0, 4) ? {} : { year: "numeric" }) })
    : "Other day";
}

/* date picker: year, then month, then day */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DP_YEARS_BACK = 6; // a residency; older years and future dates are behind "Earlier years or a future date"
const dp = { year: 0, month: 0, picked: "", wide: false, resolve: null };

// Opens the picker on `iso` (or today). Resolves with the chosen date, or null if cancelled.
function pickDate(iso) {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(iso || "") ? iso : todayISO();
  const nowYear = Number(todayISO().slice(0, 4));
  dp.picked = /^\d{4}-\d{2}-\d{2}$/.test(iso || "") ? iso : "";
  dp.year = Number(start.slice(0, 4));
  dp.month = Number(start.slice(5, 7));
  dp.wide = dp.year > nowYear || dp.year < nowYear - DP_YEARS_BACK || start > todayISO();
  renderDatePicker();
  const d = $("#date-dialog");
  return new Promise((resolve) => {
    dp.resolve = (v) => {
      dp.resolve = null;
      d.onclose = null;
      if (d.open) d.close();
      resolve(v);
    };
    d.onclose = () => dp.resolve && dp.resolve(null);
    d.showModal();
    $("#date-title").focus();
  });
}

function renderDatePicker() {
  const today = todayISO();
  const nowYear = Number(today.slice(0, 4));
  const nowMonth = Number(today.slice(5, 7));
  const years = [];
  if (dp.wide) years.push(nowYear + 1);
  for (let y = nowYear; y >= nowYear - (dp.wide ? 40 : DP_YEARS_BACK); y--) years.push(y);
  $("#dp-years").replaceChildren(...years.map((y) => h("button", {
    type: "button", class: "chip", "aria-pressed": String(y === dp.year),
    onclick: () => {
      dp.year = y;
      if (!dp.wide && y === nowYear && dp.month > nowMonth) dp.month = nowMonth;
      renderDatePicker();
    },
  }, y)));
  $("#dp-more").hidden = dp.wide;
  $("#dp-months").replaceChildren(...MONTHS.map((name, i) => {
    const future = !dp.wide && dp.year === nowYear && i + 1 > nowMonth;
    return h("button", {
      type: "button", class: "chip", "aria-pressed": String(i + 1 === dp.month), disabled: future,
      onclick: () => {
        dp.month = i + 1;
        renderDatePicker();
      },
    }, name);
  }));
  const pad = (n) => String(n).padStart(2, "0");
  const first = new Date(dp.year, dp.month - 1, 1).getDay(); // week starts on Sunday
  const count = new Date(dp.year, dp.month, 0).getDate();
  const cells = ["S", "M", "T", "W", "T", "F", "S"].map((d) => h("span", { class: "dp-wd", "aria-hidden": "true" }, d));
  for (let i = 0; i < first; i++) cells.push(h("span", {}));
  for (let day = 1; day <= count; day++) {
    const iso = `${dp.year}-${pad(dp.month)}-${pad(day)}`;
    cells.push(h("button", {
      type: "button", class: `dp-day${iso === today ? " today" : ""}`, "aria-pressed": String(iso === dp.picked),
      disabled: !dp.wide && iso > today,
      "aria-label": `${day} ${MONTHS[dp.month - 1]} ${dp.year}`,
      onclick: () => dp.resolve && dp.resolve(iso),
    }, day));
  }
  $("#dp-days").replaceChildren(...cells);
}

function setEditDate(iso) {
  const b = $("#e-date");
  b.value = iso;
  b.textContent = new Date(iso + "T12:00:00").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}

/* search */

// Search results: best matches first, and among equally good matches the ones you use most.
function searchProcedures(raw) {
  const q = raw.trim().toLowerCase();
  if (!q) return [];
  const words = q.split(/\s+/);
  const usage = new Map(Object.entries(state.meta.usage || {}).map(([n, v]) => [n.toLowerCase(), v]));
  const used = (p) => usage.get(p.name.toLowerCase()) || 0;
  return state.procedures
    .map((p) => {
      const cat = state.catByKey[p.category];
      const name = p.name.toLowerCase();
      const hay = `${name} ${cat.en.toLowerCase()} ${cat.he}`;
      if (!words.every((w) => hay.includes(w))) return null;
      let score = 0;
      if (name.startsWith(q)) score += 4;
      else if (name.includes(q)) score += 2;
      if (name.split(/[\s,()+/-]+/).some((t) => t.startsWith(words[0]))) score += 1;
      return { p, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || used(b.p) - used(a.p) || a.p.name.localeCompare(b.p.name))
    .slice(0, 12)
    .map((x) => x.p);
}

function renderResults() {
  const input = $("#proc-search");
  const list = $("#proc-results");
  const q = input.value.trim();
  if (!q) {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    return;
  }
  const found = searchProcedures(q);
  const items = found.map((p) => ({ p, label: p.name, sub: state.catByKey[p.category].en }));
  if (!found.some((p) => p.name.toLowerCase() === q.toLowerCase())) {
    items.push({ p: { name: q, category: "", approach: "" }, label: `Add "${q}" as a new procedure`, sub: "You'll choose its syllabus category", add: true });
  }
  state.resultIndex = Math.min(state.resultIndex, items.length - 1);
  list.replaceChildren(
    ...items.map((it, i) =>
      h("li", {
        role: "option",
        id: `res-${i}`,
        class: it.add ? "add-new" : null,
        "aria-selected": String(i === state.resultIndex),
        onmousedown: (e) => e.preventDefault(),
        onclick: () => chooseResult(it.p),
      }, h("span", {}, it.label), h("small", {}, it.sub))
    )
  );
  list._items = items;
  list.hidden = false;
  input.setAttribute("aria-expanded", "true");
  if (state.resultIndex >= 0) input.setAttribute("aria-activedescendant", `res-${state.resultIndex}`);
  else input.removeAttribute("aria-activedescendant");
}

function chooseResult(p) {
  addPick(p);
  const input = $("#proc-search");
  input.value = "";
  state.resultIndex = -1;
  renderResults();
  if (coarse) input.blur();
  else input.focus();
}

function searchKeys(e) {
  const list = $("#proc-results");
  const items = list._items || [];
  if (e.key === "ArrowDown") {
    e.preventDefault();
    state.resultIndex = Math.min(state.resultIndex + 1, items.length - 1);
    renderResults();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    state.resultIndex = Math.max(state.resultIndex - 1, 0);
    renderResults();
  } else if (e.key === "Enter") {
    e.preventDefault();
    const it = items[state.resultIndex >= 0 ? state.resultIndex : 0];
    if (it && !list.hidden) chooseResult(it.p);
  } else if (e.key === "Escape") {
    $("#proc-search").value = "";
    renderResults();
  }
}

/* save */

function readPatient() {
  return {
    record_no: $("#f-record").value.trim(),
    initials: $("#f-initials").value.trim().toUpperCase(),
    age: $("#f-age").value.trim().replace(",", "."),
  };
}

function fillPatient(p) {
  $("#f-record").value = p.record_no || "";
  $("#f-initials").value = p.initials || "";
  $("#f-age").value = p.age || "";
}

// Clear the form for the next case. Every new case starts as primary surgeon.
function resetLogForm() {
  state.picked = [];
  state.mainUid = null;
  state.forced = [];
  setRole("primary");
  fillPatient({});
  $("#f-attending").value = ""; // each case starts with no attending chosen
  renderAttendingChips();
  $("#f-notes").value = "";
  setDate("today");
}

function categoryRow(cat, p) {
  const syl = state.meta.syllabus;
  const left = remaining(cat, p);
  const sh = share(cat, p);
  const optional = !sh.need;
  const t = cat.targets;
  const bar = h("div", { class: "bar", role: "img" });
  const all = h("i", { class: "bar-all" });
  const prim = h("i", { class: "bar-primary" });
  bar.append(all, prim);
  let countText;
  if (t.total) {
    // Urology: every case toward the total, primary-surgeon cases darker, a tick at the primary target.
    bar.setAttribute("aria-label", `${p.cols.total} of ${t.total} logged` +
      (t.primary ? `, ${p.cols.primary} of ${t.primary} as primary surgeon` : ""));
    if (t.primary && t.primary < t.total) {
      const tick = h("i", { class: "bar-target" });
      tick.style.left = `calc(${(t.primary / t.total) * 100}% - 1px)`;
      bar.append(tick);
    }
    requestAnimationFrame(() => {
      all.style.width = `${Math.min(100, (p.cols.total / t.total) * 100)}%`;
      prim.style.width = `${Math.min(100, (p.cols.primary / t.total) * 100)}%`;
    });
    countText = [h("b", {}, p.cols.total), h("span", {}, ` / ${t.total}`)];
  } else if (!optional) {
    // Several role columns: cases toward the role targets (laparoscopic / open split them, so they
    // don't add to the count), and a bar for the share of all this category's targets met.
    let got = 0;
    let need = 0;
    for (const [k, n] of Object.entries(t)) {
      got += Math.min(p.cols[k] || 0, n);
      need += n;
    }
    bar.setAttribute("aria-label", `${got} of ${need} target cases done`);
    requestAnimationFrame(() => (prim.style.width = `${Math.min(100, (sh.got / sh.need) * 100)}%`));
    countText = [h("b", {}, got), h("span", {}, ` / ${need}`)];
  } else {
    countText = [h("b", {}, p.cols.total), h("span", {}, " logged")];
  }

  // A slim bar for each extra requirement inside the category (in children, laparoscopic...).
  const subBars = p.sub.map((s) => {
    const fill = h("i", {});
    requestAnimationFrame(() => (fill.style.width = `${Math.min(100, (s.done / s.n) * 100)}%`));
    return h("div", { class: `subtrack${s.done >= s.n ? " ok" : ""}` },
      h("span", { class: "subtrack-label" }, capitalize(s.en)),
      h("div", { class: "subbar", role: "img", "aria-label": `${s.en}: ${s.done} of ${s.n}` }, fill),
      h("span", { class: "subtrack-count" }, h("b", {}, s.done), ` / ${s.n}`));
  });

  const meta = [];
  for (const col of syl.columns) {
    const n = t[col.key];
    if (!n || col.key === "total") continue;
    const done = p.cols[col.key] || 0;
    meta.push(h("span", { class: done >= n ? "ok" : "short" }, `${col.short} ${done} of ${n}`));
  }
  if (optional) meta.push(h("span", {}, "Not required"));
  else meta.push(h("span", { class: left ? null : "ok" }, left ? `${plural(left, "more case", "more cases")} needed` : "Target met"));

  return h("button", {
    type: "button",
    class: `cat${left || optional ? "" : " done"}${optional ? " optional" : ""}`,
    onclick: () => openCategory(cat, p),
  },
  h("div", { class: "cat-head" },
    h("span", { class: "cat-name" }, cat.no ? `${cat.no}. ${cat.en}` : cat.en, he(cat.he)),
    h("span", { class: "cat-count" }, ...countText)),
  optional ? null : bar,
  ...subBars,
  h("p", { class: "cat-meta" }, ...meta));
}

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

async function loadCases(append = false) {
  const c = state.cases;
  const params = new URLSearchParams({ limit: "100", offset: String(append ? c.items.length : 0) });
  if (c.q) params.set("q", c.q);
  if (c.incomplete) params.set("incomplete", "1");
  if (c.category) params.set("category", c.category);
  params.set("sort", c.sort);
  params.set("dir", c.dir);
  try {
    const r = await api(`/api/cases?${params}`);
    c.items = append ? c.items.concat(r.cases) : r.cases;
    c.total = r.total;
    c.stale = false;
  } catch (ex) {
    toast(ex.message);
  }
  renderCases();
}

function caseRow(c) {
  const cat = state.catByKey[c.category];
  const noAge = c.age === null || c.age === undefined || c.age === "";
  const parts = [];
  if (c.record_no) parts.push(`Rec. ${c.record_no}`);
  if (c.initials) parts.push(c.initials);
  if (!noAge) parts.push(`age ${Number(c.age)}`);
  if (c.attending) parts.push(`with ${c.attending}`);
  const line2 = capitalize(parts.join(", "));
  const dupe = state.dupes && state.dupes.has(c.uid);
  const warn = [];
  if (!(cat && cat.no_patient)) {
    if (!c.record_no && !c.initials) warn.push("record no. or initials");
    if (noAge) warn.push("age");
  }
  return h("li", {},
    h("button", {
      type: "button",
      class: `case${warn.length ? " incomplete" : ""}${dupe ? " dupe" : ""}`,
      onclick: () => openEdit(c),
    },
    h("span", { class: "case-title" }, c.procedure),
    h("span", { class: `case-role ${caseAsPrimary(c) ? "primary" : c.role}` }, roleLabel(state.meta.syllabus, c.role)),
    h("span", { class: "case-sub" }, cat ? cat.en : c.category),
    alsoNames(c).length ? h("span", { class: "case-sub" }, `Also: ${alsoNames(c).join(", ")}`) : null,
    h("span", { class: "case-sub" }, line2,
      warn.length ? h("span", { class: "warn" }, `${line2 ? ". " : ""}Missing ${warn.join(" and ")}`) : null),
    dupe ? h("span", { class: "case-sub dupe-note" }, "Possible duplicate: same day, procedure and patient as another case") : null));
}

function caseAsPrimary(c) {
  const cat = state.catByKey[c.category];
  return c.role === "primary" || (!!cat && columnsFor(state.meta.syllabus, cat, c.role).includes("primary"));
}

function alsoNames(c) {
  return (c.also || []).map((a) => (typeof a === "string" ? a : a.procedure));
}

function renderCases() {
  const c = state.cases;
  state.dupes = L.duplicateUids();
  const box = $("#cases-list");
  box.replaceChildren();
  $("#cases-count").textContent = `${plural(c.total, "case", "cases")}${c.q || c.incomplete || c.category ? " match" : " logged"}`;
  if (!c.items.length) {
    box.append(h("p", { class: "empty" },
      c.q || c.incomplete || c.category ? "No cases match." : "No cases yet. Log your first one from the Log tab."));
  }
  // A heading for each group: the day, the procedure, the category, the role or the attending.
  const syl = state.meta.syllabus;
  const group = {
    date: (x) => formatDay(x.date),
    procedure: (x) => x.procedure,
    category: (x) => {
      const cat = state.catByKey[x.category];
      return cat ? (cat.no ? `${cat.no}. ${cat.en}` : cat.en) : "Not in this syllabus";
    },
    role: (x) => (syl.roles.find((r) => r.key === x.role) || { long: x.role }).long,
    attending: (x) => x.attending || "No attending",
  }[c.sort] || ((x) => formatDay(x.date));
  let head = null;
  let list = null;
  for (const x of c.items) {
    const g = group(x);
    if (g !== head) {
      head = g;
      box.append(h("h2", { class: "day" }, g));
      list = h("ol", { class: "case-list" });
      box.append(list);
    }
    list.append(caseRow(x));
  }
  $("#cases-more").hidden = c.items.length >= c.total;
  const cat = state.catByKey[c.category];
  $("#cases-cat-filter").hidden = !cat;
  $("#cases-cat-label").textContent = cat ? `Only ${cat.en}` : "";
}

const SORT_LABELS = { date: "Date", procedure: "Procedure", category: "Category", role: "Role", attending: "Attending" };
const SORT_DIRS = {
  date: { asc: "oldest first", desc: "newest first" },
  procedure: { asc: "A to Z", desc: "Z to A" },
  category: { asc: "in syllabus order", desc: "in reverse syllabus order" },
  role: { asc: "primary first", desc: "assistant first" },
  attending: { asc: "A to Z", desc: "Z to A" },
};

function renderSortRow() {
  const c = state.cases;
  for (const b of $$("#cases-sort button[data-sort]")) {
    const on = b.dataset.sort === c.sort;
    b.setAttribute("aria-pressed", String(on));
    b.replaceChildren(SORT_LABELS[b.dataset.sort], on ? h("span", { class: "sort-arrow", "aria-hidden": "true" }, c.dir === "asc" ? "↑" : "↓") : "");
    b.setAttribute("aria-label", `Sort by ${SORT_LABELS[b.dataset.sort].toLowerCase()}` +
      (on ? `, ${SORT_DIRS[b.dataset.sort][c.dir]}. Tap to reverse.` : ""));
  }
}

// What the syllabus says about a category: its text, the targets, and which procedures count.
function openCategory(cat, p) {
  const syl = state.meta.syllabus;
  $("#cat-title").replaceChildren(cat.no ? `${cat.no}. ${cat.en}` : cat.en);
  const rows = [];
  for (const col of syl.columns) {
    const n = cat.targets[col.key];
    if (n) rows.push([col.en, p.cols[col.key] || 0, n]);
  }
  for (const s of p.sub) rows.push([`Of which ${s.en}${s.primary_only ? " (as primary)" : ""}`, s.done, s.n]);
  const procs = state.procedures.filter((x) => x.category === cat.key).map((x) => x.name);
  const notes = [];
  if (p.sub.some((s) => s.kind === "children")) notes.push(`"In children" counts patients under ${syl.child_age_limit}, so it needs the age.`);
  if (p.sub.some((s) => s.kind === "minimally_invasive")) notes.push("Laparoscopic and robotic cases count as minimally invasive.");
  if (p.sub.some((s) => s.kind === "lap")) notes.push("Robotic cases count as laparoscopic.");
  if (p.sub.some((s) => s.kind === "tag")) notes.push("Recurrent, acute or trauma cases count when logged under those procedure names.");
  $("#cat-body").replaceChildren(
    h("p", { class: "cat-he", lang: "he", dir: "rtl" }, cat.he),
    cat.detail ? h("div", {}, h("h3", {}, "From the syllabus"), h("p", { lang: "he", dir: "rtl" }, cat.detail)) : null,
    h("div", {}, h("h3", {}, "Required"),
      rows.length
        ? h("table", {}, h("tbody", {}, ...rows.map(([label, done, n]) => h("tr", { class: done >= n ? "ok" : null },
          h("th", { scope: "row" }, label), h("td", {}, `${done} / ${n}`)))))
        : h("p", {}, "Not required. Cases here are listed but have no target."),
      ...notes.map((n) => h("p", { class: "muted" }, n))),
    h("div", {}, h("h3", {}, "Procedures that count here"),
      procs.length ? h("ul", {}, ...procs.map((n) => h("li", {}, n))) : h("p", {}, "None listed."),
      h("p", { class: "muted" }, "Anything else you log under this category counts too: choose the category when you add a new procedure name.")));
  $("#cat-cases").textContent = p.cols.total ? `Show my ${plural(p.cols.total, "case", "cases")}` : "No cases yet";
  $("#cat-cases").disabled = !p.cols.total;
  $("#cat-cases").onclick = () => {
    $("#cat-dialog").close();
    showCasesFor(cat.key);
  };
  $("#cat-dialog").showModal();
  $("#cat-title").focus();
}

function showCasesFor(key) {
  state.cases.category = key;
  state.cases.incomplete = false;
  state.cases.q = "";
  $("#cases-q").value = "";
  $("#cases-incomplete").checked = false;
  state.cases.stale = true;
  go("cases");
}

/* edit */

function openEdit(c) {
  state.editing = c;
  setEditDate(c.date);
  $("#e-procedure").value = c.procedure;
  $("#e-category").value = c.category;
  $("#e-also").value = alsoNames(c).join("\n");
  setEditRole(c.role);
  $("#e-approach").value = c.approach || "";
  $("#e-record").value = c.record_no || "";
  $("#e-initials").value = c.initials || "";
  $("#e-age").value = c.age === null || c.age === undefined ? "" : String(Number(c.age));
  $("#e-attending").value = c.attending || "";
  $("#e-site").value = c.site || "";
  $("#e-notes").value = c.notes || "";
  $("#edit-error").textContent = "";
  state.editProcDirty = false;
  renderEditProcResults();
  renderEditAttendingChips();
  $("#edit-dialog").showModal();
  // Most edits fill in a missing patient detail, so start there.
  if (!c.record_no && !c.initials) $("#e-record").focus();
  else if (c.age === null || c.age === undefined) $("#e-age").focus();
  else $("#edit-title").focus();
}

// Edit dialog: attending buttons, like on the Log screen (tap to add or take off).
function renderEditAttendingChips() {
  const current = attendingNames($("#e-attending").value);
  const hidden = new Set(state.meta.hidden_attendings);
  const names = state.meta.attendings.filter((n) => !hidden.has(n) || current.includes(n));
  $("#e-attending-chips").replaceChildren(...names.map((n) => h("button", {
    type: "button",
    class: "chip",
    "aria-pressed": String(current.includes(n)),
    onclick: () => {
      const now = attendingNames($("#e-attending").value);
      $("#e-attending").value = (now.includes(n) ? now.filter((x) => x !== n) : [...now, n]).join(", ");
      renderEditAttendingChips();
    },
  }, n)));
}

// Edit dialog: procedure search. Picking a result also sets its category and approach.
function renderEditProcResults() {
  const input = $("#e-procedure");
  const list = $("#e-proc-results");
  const found = state.editProcDirty ? searchProcedures(input.value) : [];
  list.replaceChildren(...found.map((p) => h("li", {
    role: "option",
    onmousedown: (e) => e.preventDefault(), // keep the keyboard open
    onclick: () => {
      input.value = p.name;
      $("#e-category").value = p.category;
      if (p.approach) $("#e-approach").value = p.approach;
      state.editProcDirty = false;
      renderEditProcResults();
    },
  }, h("span", {}, p.name), h("small", {}, state.catByKey[p.category].en))));
  list.hidden = !found.length;
  input.setAttribute("aria-expanded", String(found.length > 0));
}

function setEditRole(role) {
  state.editRole = role;
  $$("#e-role button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.role === role)));
}

async function saveEdit(e) {
  e.preventDefault();
  const c = state.editing;
  const body = {
    date: $("#e-date").value,
    procedure: $("#e-procedure").value.trim(),
    category: $("#e-category").value,
    also: $("#e-also").value.split("\n").map((x) => x.trim()).filter(Boolean),
    role: state.editRole,
    approach: $("#e-approach").value,
    record_no: $("#e-record").value.trim(),
    initials: $("#e-initials").value.trim().toUpperCase(),
    age: $("#e-age").value.trim().replace(",", "."),
    attending: $("#e-attending").value.trim(),
    site: $("#e-site").value.trim(),
    notes: $("#e-notes").value.trim(),
  };
  if (!body.procedure) return ($("#edit-error").textContent = "Enter the procedure name.");
  try {
    await api(`/api/cases/${c.id}`, { method: "PUT", body });
    $("#edit-dialog").close();
    toast("Changes saved.");
    afterChange(true);
    loadCases();
  } catch (ex) {
    $("#edit-error").textContent = ex.message;
  }
}

async function deleteCase() {
  const c = state.editing;
  if (!window.confirm(`Delete ${c.procedure} on ${formatDay(c.date)}? This can't be undone, and it's deleted on your other devices too.`)) return;
  try {
    await api(`/api/cases/${c.id}`, { method: "DELETE" });
    $("#edit-dialog").close();
    toast("Case deleted.");
    afterChange(true);
    loadCases();
  } catch (ex) {
    $("#edit-error").textContent = ex.message;
  }
}

async function importCsv() {
  const file = $("#import-file").files[0];
  if (!file) return;
  const out = $("#import-result");
  out.textContent = "Importing…";
  try {
    const r = await L.importCsv(await file.text());
    let msg = `Imported ${plural(r.imported, "case", "cases")}.`;
    if (r.skipped) msg += ` Skipped ${r.skipped} already in the log.`;
    if (r.error_count) msg += ` ${plural(r.error_count, "row", "rows")} had problems: ${r.errors.slice(0, 3).join(" ")}`;
    out.textContent = msg;
    afterChange(true);
  } catch (ex) {
    out.textContent = ex.message;
  } finally {
    $("#import-file").value = "";
  }
}

async function saveName() {
  try {
    await api("/api/settings", { method: "PUT", body: { resident_name: $("#set-name").value.trim() } });
    toast("Name saved.");
  } catch (ex) {
    toast(ex.message);
  }
}

const VIEWS = ["log", "progress", "cases", "more", "guide", "setup"];

function go(view) {
  if (location.hash !== `#${view}`) location.hash = view;
  else route();
}

function route() {
  let view = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "log";
  // Nothing to count against until a syllabus is chosen.
  if (!state.meta.syllabus_id && ["log", "progress", "cases"].includes(view)) {
    history.replaceState(null, "", `${location.pathname}#setup`);
    view = "setup";
  }
  if (view === "setup") renderSetup();
  state.view = view;
  for (const v of VIEWS) $(`#view-${v}`).hidden = v !== view;
  $$(".tabs button").forEach((b) => {
    if (b.dataset.view === view) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  window.scrollTo({ top: 0 });
  if (view === "progress") {
    if (state.progressStale || !state.progress) loadProgress();
    else renderProgress();
  }
  if (view === "more") renderSync();
  if (view === "cases") {
    if (state.cases.stale) loadCases();
    else renderCases();
  }
}

function savePrefs(patch) {
  store(PREFS_KEY, { ...load(PREFS_KEY, {}), ...patch });
}

// Counts per syllabus category, from this device's cases.
function currentCounts() {
  if (!state.progress) return null;
  return Object.fromEntries(state.progress.categories.map((c) => [c.key, cloneCounts(c)]));
}

// Ask before saving. Resolves true for "save anyway".
function ask(title, text, backLabel) {
  const d = $("#confirm-dialog");
  $("#confirm-title").textContent = title;
  $("#confirm-text").textContent = text;
  $("#confirm-no").textContent = backLabel;
  return new Promise((resolve) => {
    const done = (v) => {
      $("#confirm-yes").onclick = $("#confirm-no").onclick = d.onclose = null;
      if (d.open) d.close();
      resolve(v);
    };
    $("#confirm-yes").onclick = () => done(true);
    $("#confirm-no").onclick = () => done(false);
    d.onclose = () => done(false);
    d.showModal();
    $("#confirm-no").focus();
  });
}

const confirmMissing = (lacks) => ask("Save without patient details?",
  `This case has no ${lacks.join(" and no ")}. The IMA list needs a record number or initials, plus the age. ` +
  "You can add them later in Cases, where the case stays marked in red until you do.", "Go back and add");

async function saveCase(e) {
  e.preventDefault();
  if (!state.picked.length) {
    toast("Pick at least one procedure.");
    $("#proc-search").focus();
    return;
  }
  const noCat = state.picked.find((p) => !p.category);
  if (noCat) {
    toast(`Choose a syllabus category for ${noCat.name}.`);
    return;
  }
  const patient = readPatient();
  if (patient.age && !/^\d{1,3}(\.\d)?$/.test(patient.age)) {
    toast("Age should be in years, like 64 or 0.5.");
    $("#f-age").focus();
    return;
  }
  const date = caseDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    toast("Choose a date.");
    return;
  }
  // The IMA list needs a record number or initials, plus age: ask before saving without them.
  const lacks = [];
  if (!patient.record_no && !patient.initials) lacks.push("record number or initials");
  if (!patient.age) lacks.push("age");
  const patientNeeded = countedPicks().some((p) => !(state.catByKey[p.category] || {}).no_patient);
  if (lacks.length && patientNeeded && !(await confirmMissing(lacks))) {
    $(!patient.record_no && !patient.initials ? "#f-record" : "#f-age").focus();
    return;
  }
  // The same operation logged twice? Same day, same procedure, same patient.
  const dupes = countedPicks().filter((p) => L.findDuplicates({ date, procedure: p.name, ...patient }).length);
  if (dupes.length) {
    const who = patient.record_no ? `record no. ${patient.record_no}` : `patient ${patient.initials}`;
    const day = formatDay(date);
    const when = /^(today|yesterday)$/i.test(day) ? day.toLowerCase() : `on ${day}`;
    const ok = await ask("Already logged?",
      `You already logged ${dupes.map((p) => p.name).join(" and ")} ${when} for ${who}. ` +
      "If this is the same operation, don't save it again.", "Don't save");
    if (!ok) return;
  }
  const counted = countedPicks();
  const main = counted[0];
  const others = state.picked.filter((p) => !counted.includes(p));
  const site = $("#f-site").value.trim();
  const base = {
    date,
    ...patient,
    role: state.role,
    attending: $("#f-attending").value.trim(),
    site,
    notes: $("#f-notes").value.trim(),
  };
  // One line per counted procedure; the procedures that don't count are listed on the first.
  const payloads = counted.map((p, i) => ({
    ...base,
    client_uid: L.randomId(),
    procedure: p.name,
    category: p.category,
    approach: p.approach,
    also: i ? [] : others.map((o) => ({ procedure: o.name, category: o.category, approach: o.approach })),
  }));
  try {
    for (const body of payloads) await api("/api/cases", { method: "POST", body });
  } catch (ex) {
    toast(ex.message);
    return;
  }
  const used = attendingNames(base.attending);
  if (used.some((n) => state.meta.hidden_attendings.includes(n))) {
    await api("/api/settings", { method: "PUT", body: { hidden_attendings: state.meta.hidden_attendings.filter((x) => !used.includes(x)) } }).catch(() => {});
  }
  savePrefs({ site });
  resetLogForm();
  window.scrollTo({ top: 0 });
  const needsPatient = counted.some((p) => !(state.catByKey[p.category] || {}).no_patient);
  const missing = needsPatient && ((!patient.record_no && !patient.initials) || !patient.age);
  const what = counted.length > 1
    ? `${counted.slice(0, -1).map((p) => p.name).join(", ")} and ${counted[counted.length - 1].name}, each counted` +
      (others.length ? `, with ${others.map((p) => p.name).join(", ")}` : "")
    : main.name + (others.length ? ` with ${others.map((p) => p.name).join(", ")}` : "");
  toast(`Saved ${what}.` + (missing ? " Add the missing patient details in Cases." : ""), "Same patient", () => {
    fillPatient(patient);
    $("#f-attending").value = base.attending; // same patient, same team
    renderAttendingChips();
    $("#proc-search").focus();
  });
  afterChange();
}

// Something changed (here, or arriving from another device): refresh what's on screen.
async function afterChange() {
  state.cases.stale = true;
  await loadMeta(); // first: the syllabus itself may have changed on another device
  loadProgress();
  if (state.view === "cases") loadCases();
}

function loadProgress() {
  if (!state.meta || state.meta.syllabus !== L.syllabus()) return loadMeta().then(loadProgress);
  state.progress = L.progress();
  state.progressStale = false;
  renderProgress();
  renderPicked();
}

function renderProgress() {
  const pr = state.progress;
  const syl = state.meta.syllabus;
  const byKey = currentCounts();
  $("#overall-pct").textContent = `${Math.floor(overallShare(syl, byKey, pr.overall_targets) * 100)}%`;
  $("#legend").hidden = !syl.categories.some((c) => c.targets.total);
  $("#overall-cases").textContent = `${plural(pr.total_cases, "procedure", "procedures")} logged`;
  const notice = $("#incomplete-notice");
  notice.hidden = !pr.incomplete;
  notice.textContent = `${plural(pr.incomplete, "case is", "cases are")} missing a record no., initials or age`;
  const board = $("#board");
  board.replaceChildren();
  for (const [gkey, g] of Object.entries(syl.groups)) {
    let cats = syl.categories.filter((c) => c.group === gkey);
    if (state.sort === "todo") {
      const frac = (c) => {
        const x = share(c, byKey[c.key]);
        return x.need ? (x.need - x.got) / x.need : -1;
      };
      cats = cats.slice().sort((a, b) => frac(b) - frac(a));
    }
    board.append(h("h2", { class: "group-title" }, g.en, he(g.he)));
    for (const cat of cats) board.append(categoryRow(cat, byKey[cat.key]));
  }
  renderOverallTargets(pr);
}

// Targets across the whole syllabus, and per residency year (general surgery 2022).
function renderOverallTargets(pr) {
  const syl = state.meta.syllabus;
  const box = $("#overall-targets");
  box.replaceChildren();
  if (!pr.overall_targets.length && !syl.per_year) return;
  box.append(h("h2", { class: "group-title" }, "Across the syllabus", he("סיכום כללי")));
  for (const o of pr.overall_targets) {
    const ok = o.done >= o.n;
    const bar = h("div", { class: "bar", role: "img", "aria-label": `${o.done} of ${o.n}` }, h("i", { class: "bar-all" }));
    requestAnimationFrame(() => (bar.firstChild.style.width = `${Math.min(100, (o.done / o.n) * 100)}%`));
    box.append(h("div", { class: `cat static${ok ? " done" : ""}` },
      h("div", { class: "cat-head" },
        h("span", { class: "cat-name" }, o.en, he(o.he)),
        h("span", { class: "cat-count" }, h("b", {}, o.done), h("span", {}, ` / ${o.n}`))),
      bar,
      h("p", { class: "cat-meta" }, o.note ? h("span", {}, o.note) : null,
        h("span", { class: ok ? "ok" : null }, ok ? "Target met" : `${plural(o.n - o.done, "more case", "more cases")} needed`))));
  }
  if (!syl.per_year) return;
  if (!pr.years) {
    box.append(h("p", { class: "muted year-hint" }, "Add your residency start date in More to see the targets for each residency year."));
    return;
  }
  const roman = ["I", "II", "III", "IV", "V", "VI"];
  const rows = pr.years.map((y) => h("tr", { class: y.done >= y.n ? "ok" : null },
    h("th", { scope: "row" }, roman[y.year - 1]),
    h("td", {}, `${y.done} / ${y.n}`),
    h("td", {}, y.instructor_n ? `${y.instructor} / ${y.instructor_n}` : y.instructor ? String(y.instructor) : "-")));
  box.append(h("div", { class: "years" },
    h("h3", {}, "By residency year"),
    h("p", { class: "muted" }, "Cases as primary surgeon, instructor or first assistant; and as resident-instructor."),
    h("table", {},
      h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Year"), h("th", { scope: "col" }, "Primary + 1st asst"),
        h("th", { scope: "col" }, "Instructor"))),
      h("tbody", {}, ...rows))));
}

/* ---------------------------------------------------------------- files */

// Save a file. Phones offer their share sheet (email, Drive, WhatsApp); computers download it.
async function saveFile(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (coarse && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return;
    } catch (e) {
      if (e.name === "AbortError") return;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function exportIma() {
  // "All cases" unless "Between dates" is chosen; an empty date there means no limit on that side.
  const dated = $("#exp-range button[data-range='dates']").getAttribute("aria-pressed") === "true";
  const from = (dated && $("#exp-from").value) || undefined;
  const to = (dated && $("#exp-to").value) || undefined;
  if (dated && from && to && from > to) {
    toast("The From date is after the To date.");
    return;
  }
  const rows = L.rowsForExport({ from, to });
  const blob = imaWorkbook(L.syllabus(), rows, L.progress({ from, to }), L.getKv("resident_name", ""), from, to);
  saveFile(blob, `case-log-IMA-${todayISO()}.xlsx`);
}

function exportCsv() {
  saveFile(new Blob([L.exportCsv()], { type: "text/csv" }), `case-log-backup-${todayISO()}.csv`);
}

/* ----------------------------------------------------------------- sync */

const ago = (t) => {
  if (!t) return "never";
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
};

function renderSync() {
  const st = Sync.getStatus();
  const ready = Sync.relayReady();
  $("#sync-off").hidden = st.paired || !ready;
  $("#sync-on").hidden = !st.paired;
  $("#sync-unset").hidden = ready || st.paired;
  if (st.paired) {
    $("#sync-state").textContent = st.state === "syncing" ? "Syncing…"
      : st.state === "error" ? st.error : `Paired. Last synced ${ago(st.last_ok)}.`;
    $("#sync-state").classList.toggle("error", st.state === "error");
  }
  updateBanner(st);
}

// A sync problem that lasts shows at the top of every screen.
function updateBanner(st = Sync.getStatus()) {
  const b = $("#sync-banner");
  const stale = st.paired && st.state === "error" && (!st.last_ok || Date.now() - st.last_ok > 3 * 86400000);
  b.hidden = !stale;
  if (stale) b.textContent = `Not synced since ${ago(st.last_ok)}. ${st.error} Tap to try again.`;
}

function drawQr(canvas, text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 4;
  const size = 264;
  const cell = Math.floor(size / (n + quiet * 2));
  canvas.width = canvas.height = cell * (n + quiet * 2);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#000";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
}

function showPairing() {
  const link = Sync.pairingLink();
  drawQr($("#qr-canvas"), link);
  $("#pair-code").value = link;
  $("#show-dialog").showModal();
}

async function startSync() {
  if (!window.confirm("Turn on sync for this device? Then pair your other device by scanning the code shown next.")) return;
  const r = await Sync.createPairing();
  renderSync();
  if (r && r.error) toast(r.error);
  showPairing();
}

let scanStream = null;
let scanTimer = null;

function stopScan() {
  clearInterval(scanTimer);
  if (scanStream) scanStream.getTracks().forEach((t) => t.stop());
  scanStream = null;
}

async function openJoin() {
  $("#join-error").textContent = "";
  $("#join-input").value = "";
  $("#join-dialog").showModal();
  const video = $("#scan-video");
  $("#scan-box").hidden = true;
  if (!navigator.mediaDevices || !window.jsQR) return;
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
  } catch (_) {
    $("#join-error").textContent = "No camera access. Paste the code instead.";
    return;
  }
  video.srcObject = scanStream;
  $("#scan-box").hidden = false;
  await video.play().catch(() => {});
  const canvas = document.createElement("canvas");
  scanTimer = setInterval(() => {
    if (!video.videoWidth) return;
    const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
    if (code && Sync.parsePairing(code.data)) {
      stopScan();
      join(code.data);
    }
  }, 250);
}

async function join(input) {
  if (!Sync.parsePairing(input)) {
    $("#join-error").textContent = "That isn't a Case Log pairing code. Copy the whole code, or scan the QR code again.";
    return;
  }
  stopScan();
  $("#join-dialog").close();
  toast("Paired. Syncing…");
  const r = await Sync.joinPairing(input);
  renderSync();
  afterChange();
  toast(r && r.error ? r.error : `Synced. ${plural(r.received || 0, "case", "cases")} received from your other device.`);
}

async function unpair() {
  if (!window.confirm("Stop syncing on this device? Its cases stay here; your other device keeps its own.")) return;
  await Sync.unpair();
  renderSync();
  toast("Sync is off on this device.");
}

// Opened from a pairing link (Android camera apps open these straight in the browser).
async function pairFromLink() {
  const p = Sync.parsePairing(location.hash);
  if (!p) return;
  history.replaceState(null, "", location.pathname + "#log");
  if (Sync.isPaired()) {
    toast("This device is already paired.");
    return;
  }
  if (window.confirm("Pair this device with your other device and sync your cases?")) await join(`#pair=${p.code}&relay=${encodeURIComponent(p.relay)}`);
}

/* ------------------------------------------------------------------- setup */

function renderSetup() {
  const current = state.meta.syllabus_id;
  $("#syllabus-options").replaceChildren(...SYLLABUS_ORDER.map((id) => {
    const syl = SYLLABI[id];
    return h("button", {
      type: "button",
      class: `syllabus-option${id === current ? " current" : ""}`,
      "aria-pressed": String(id === current),
      onclick: () => chooseSyllabus(id),
    },
    h("span", { class: "opt-name" }, syl.pick_en, he(syl.short_he)),
    h("span", { class: "opt-note" }, syl.pick_note));
  }));
  $(".setup-pair").hidden = Sync.isPaired();
}

async function chooseSyllabus(id) {
  const prev = state.meta.syllabus_id;
  if (prev && prev !== id) {
    const n = L.listCases({ limit: 1 }).total;
    if (n && !window.confirm(`Switch to ${SYLLABI[id].short_en}? Your ${plural(n, "case stays", "cases stay")} in the ` +
      `log, but cases from ${SYLLABI[prev].short_en} won't count toward the new syllabus. ` +
      (Sync.isPaired() ? "Your paired devices switch too." : ""))) return;
  }
  try {
    await L.chooseSyllabus(id);
  } catch (ex) {
    toast(ex.message);
    return;
  }
  await loadMeta();
  loadProgress();
  state.cases.stale = true;
  toast(`Syllabus: ${SYLLABI[id].short_en}.`);
  go("log");
}

/* ------------------------------------------------------------------- guide */

const GUIDE_LANG_KEY = "caselog.guideLang";

function setGuideLang(lang) {
  $("#guide-en").hidden = lang !== "en";
  $("#guide-he").hidden = lang !== "he";
  $("#view-guide").setAttribute("aria-labelledby", `guide-title-${lang}`);
  $$(".guide-lang button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.lang === lang)));
  store(GUIDE_LANG_KEY, lang);
}

function initialGuideLang() {
  const saved = load(GUIDE_LANG_KEY, "");
  if (saved === "en" || saved === "he") return saved;
  return (navigator.languages || [navigator.language]).some((l) => /^(he|iw)\b/i.test(l || "")) ? "he" : "en";
}

// Opening the bare link in a browser shows the guide to someone new. The installed app, and anyone
// already using Case Log on this device, goes straight to the log.
function firstView() {
  const installed = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const inUse = Sync.isPaired() || L.allRecords().some((r) => !r.deleted);
  return installed || inUse ? "log" : "guide";
}

/* -------------------------------------------------------------------- boot */

function bind() {
  $("#log-form").addEventListener("submit", saveCase);
  $("#role-seg").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-role]");
    if (b) setRole(b.dataset.role);
  });
  $$("#date-seg button[data-date='today'], #date-seg button[data-date='yesterday']")
    .forEach((b) => b.addEventListener("click", () => setDate(b.dataset.date)));
  $("#date-other").addEventListener("click", async () => {
    const iso = await pickDate(state.date === "today" || state.date === "yesterday" ? "" : state.date);
    if (iso) setDate(iso);
  });
  $("#e-date").addEventListener("click", async () => {
    const iso = await pickDate($("#e-date").value);
    if (iso) setEditDate(iso);
  });
  $("#dp-cancel").addEventListener("click", () => dp.resolve && dp.resolve(null));
  $("#dp-more").addEventListener("click", () => {
    dp.wide = true;
    renderDatePicker();
  });
  const search = $("#proc-search");
  search.addEventListener("input", () => {
    state.resultIndex = -1;
    renderResults();
  });
  search.addEventListener("keydown", searchKeys);
  search.addEventListener("blur", () => setTimeout(() => {
    if (document.activeElement !== search) {
      $("#proc-results").hidden = true;
      search.setAttribute("aria-expanded", "false");
    }
  }, 150));
  search.addEventListener("focus", renderResults);
  $("#f-attending").addEventListener("input", renderAttendingChips);
  $("#f-age").addEventListener("input", () => {
    if (state.picked.length) renderPicked(); // the children quota depends on age
  });
  $("#f-initials").addEventListener("input", (e) => {
    const pos = e.target.selectionStart;
    e.target.value = e.target.value.toUpperCase();
    e.target.setSelectionRange(pos, pos);
  });

  $$(".tabs button").forEach((b) => b.addEventListener("click", () => go(b.dataset.view)));
  $$(".contact-email").forEach((a) => {
    a.textContent = CONTACT_EMAIL;
    a.href = `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent("Case Log")}`;
  });
  $$(".guide-lang button").forEach((b) => b.addEventListener("click", () => setGuideLang(b.dataset.lang)));
  $$(".guide-start").forEach((b) => b.addEventListener("click", () => go("log")));
  $("#open-guide").addEventListener("click", () => go("guide"));
  window.addEventListener("hashchange", () => (/[#&]pair=/.test(location.hash) ? pairFromLink() : route()));

  $$("#sort-seg button").forEach((b) => b.addEventListener("click", () => {
    state.sort = b.dataset.sort;
    savePrefs({ sort: state.sort });
    $$("#sort-seg button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    if (state.progress) renderProgress();
  }));
  $("#incomplete-notice").addEventListener("click", () => {
    state.cases.incomplete = true;
    state.cases.category = "";
    $("#cases-incomplete").checked = true;
    state.cases.stale = true;
    go("cases");
  });

  let qTimer = null;
  $("#cases-q").addEventListener("input", (e) => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      state.cases.q = e.target.value.trim();
      loadCases();
    }, 250);
  });
  const savedSort = load("caselog.casesSort", null);
  if (savedSort && L.SORTS.includes(savedSort.sort)) Object.assign(state.cases, { sort: savedSort.sort, dir: savedSort.dir });
  renderSortRow();
  $("#cases-sort").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-sort]");
    if (!b) return;
    const c = state.cases;
    // Tap the active one to flip it; a new one starts newest first for dates, A to Z otherwise.
    if (b.dataset.sort === c.sort) c.dir = c.dir === "asc" ? "desc" : "asc";
    else Object.assign(c, { sort: b.dataset.sort, dir: b.dataset.sort === "date" ? "desc" : "asc" });
    store("caselog.casesSort", { sort: c.sort, dir: c.dir });
    renderSortRow();
    loadCases();
  });
  $("#exp-range").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-range]");
    if (!b) return;
    $$("#exp-range button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    $("#exp-dates").hidden = b.dataset.range !== "dates";
    if (b.dataset.range === "dates") $("#exp-from").focus();
  });
  $("#attending-edit").addEventListener("click", () => {
    state.editAttendings = !state.editAttendings;
    renderAttendingChips();
  });
  $("#cases-incomplete").addEventListener("change", (e) => {
    state.cases.incomplete = e.target.checked;
    loadCases();
  });
  $("#cases-cat-clear").addEventListener("click", () => {
    state.cases.category = "";
    loadCases();
  });
  $("#cases-more").addEventListener("click", () => loadCases(true));

  $("#edit-form").addEventListener("submit", saveEdit);
  $("#e-cancel").addEventListener("click", () => $("#edit-dialog").close());
  $("#e-delete").addEventListener("click", deleteCase);
  $("#e-role").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-role]");
    if (b) setEditRole(b.dataset.role);
  });
  $("#change-syllabus").addEventListener("click", () => go("setup"));
  $("#setup-pair").addEventListener("click", () => {
    go("more");
    openJoin();
  });
  $("#set-start-save").addEventListener("click", async () => {
    try {
      await api("/api/settings", { method: "PUT", body: { residency_start: $("#set-start").value } });
      toast($("#set-start").value ? "Residency start date saved." : "Residency start date cleared.");
      afterChange();
    } catch (ex) {
      toast(ex.message);
    }
  });
  $("#e-procedure").addEventListener("focus", (e) => e.target.select()); // typing replaces the old name
  $("#e-procedure").addEventListener("input", () => {
    state.editProcDirty = true;
    renderEditProcResults();
  });
  $("#e-procedure").addEventListener("blur", () => setTimeout(() => {
    state.editProcDirty = false;
    renderEditProcResults();
  }, 150));
  $("#e-attending").addEventListener("input", renderEditAttendingChips);
  $("#e-procedure").addEventListener("change", (e) => {
    const p = state.procedures.find((x) => x.name.toLowerCase() === e.target.value.trim().toLowerCase());
    if (p) {
      $("#e-category").value = p.category;
      $("#e-approach").value = p.approach || "";
    }
  });

  $("#exp-ima").addEventListener("click", exportIma);
  $("#exp-csv").addEventListener("click", exportCsv);
  $("#import-file").addEventListener("change", importCsv);
  $("#set-name-save").addEventListener("click", saveName);

  $("#sync-start").addEventListener("click", startSync);
  $("#sync-join").addEventListener("click", openJoin);
  $("#sync-show").addEventListener("click", showPairing);
  $("#sync-now").addEventListener("click", async () => {
    const r = await Sync.syncNow();
    toast(r && r.error ? r.error : "Synced.");
  });
  $("#sync-unpair").addEventListener("click", unpair);
  $("#sync-banner").addEventListener("click", () => Sync.syncNow());
  $("#copy-code").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("#pair-code").value);
      toast("Code copied. Paste it into Case Log on your other device.");
    } catch (_) {
      $("#pair-code").select();
    }
  });
  // The app's own address, without any pairing code, for opening it on the other device.
  const appUrl = location.origin + location.pathname;
  $("#app-link").href = appUrl;
  $("#app-link").textContent = appUrl.replace(/^https?:\/\//, "");
  $("#copy-link").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(appUrl);
      toast("Link copied. Send it to your other device.");
    } catch (_) {
      toast(appUrl);
    }
  });
  $("#show-close").addEventListener("click", () => $("#show-dialog").close());
  $("#cat-close").addEventListener("click", () => $("#cat-dialog").close());
  $("#join-form").addEventListener("submit", (e) => {
    e.preventDefault();
    join($("#join-input").value);
  });
  $("#join-cancel").addEventListener("click", () => {
    stopScan();
    $("#join-dialog").close();
  });
  $("#join-dialog").addEventListener("close", stopScan);
}

async function init() {
  const prefs = load(PREFS_KEY, {});
  state.sort = prefs.sort === "todo" ? "todo" : "syllabus";
  bind();
  $$("#sort-seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sort === state.sort)));
  if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("sw.js").catch(() => {});
  try {
    await L.open();
  } catch (ex) {
    $("#boot").textContent = `Case Log can't store data in this browser: ${ex.message}`;
    return;
  }
  $("#boot").hidden = true;
  $("#shell").hidden = false;
  await loadMeta();
  loadProgress();
  setGuideLang(initialGuideLang());
  if (!location.hash || location.hash === "#") history.replaceState(null, "", `${location.pathname}#${firstView()}`);
  route();
  Sync.onStatus(() => {
    if (state.view === "more") renderSync();
    else updateBanner();
  });
  L.onChange(({ local }) => {
    if (!local) afterChange(); // cases arrived from another device
  });
  Sync.start();
  if (/[#&]pair=/.test(location.hash)) pairFromLink();
}

init();
