import {
  CURRENCIES, SYMBOLS, parseAmount, parseSignedAmount, parseRate, parseDecimal, formatMinor, formatRate, formatScaled, minorToInput,
  convert, balances, totalIn, goalProgress, expensesByCategory, debtProgress, debtTotals, accountsTotal, applyAccountMove, reviseAccountBalance,
} from "./money.js";
import { fetchRates } from "./rates.js";
import { load, save, uid, hasLocal, idbLoad, normalize, putReceipt, getReceipt, deleteReceipt, allReceipts, replaceReceipts } from "./store.js";
import { createAccountsPdf } from "./report.js";
import { createSync } from "./sync.js";

const REFRESH_MS = 60_000;
const STALE_MS = 15 * 60_000;
const CATEGORIES = {
  income: ["Sueldo", "Freelance", "Ventas", "Remesas", "Cobro de deuda", "Otro"],
  expense: ["Comida", "Transporte", "Servicios", "Vivienda", "Salud", "Ocio", "Deudas", "Otro"],
};
const RATE_CARDS = [
  { key: "bcvUsd", label: "BCV Dólar", sub: "Bs. por 1 USD", icon: "USD" },
  { key: "bcvEur", label: "BCV Euro", sub: "Bs. por 1 EUR", icon: "EUR" },
  { key: "binance", label: "Binance / Paralelo", sub: "Bs. por 1 USDT", icon: "P2P" },
];

const hadLocal = hasLocal();
let state = load();
let sync = null;
let tab = "rates";
let rateErrors = {};
let loading = false;
let chartPeriod = "month";
let debtFilter = "owe";
const CHART_COLORS = ["#0d9488", "#6366f1", "#f59e0b", "#ef4444", "#22c55e", "#a855f7", "#0ea5e9", "#94a3b8"];
const catsFor = (type) => [...new Set([...CATEGORIES[type], ...(state.settings.customCats?.[type] || [])])];
let convertForm = { amount: "100", from: "USD", to: "VES", source: "bcv", custom: "" };

const $ = (s) => document.querySelector(s);
function applyTheme() {
  const chosen = state.settings.theme || "system";
  const dark = chosen === "dark" || (chosen === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const button = document.querySelector(".theme-toggle");
  if (button) button.setAttribute("aria-label", dark ? "Activar modo claro" : "Activar modo oscuro");
}
/** Newest date first; within the same date, the most recently added entry (later in the array) first. */
const newestFirst = (list) => list.map((x, i) => [x, i]).sort(([a, i], [b, j]) => b.date.localeCompare(a.date) || j - i).map(([x]) => x);
const expandedLists = new Set();
const HIST_PREVIEW = 5;
/** Renders newest-first rows; "Ver todos" reveals the rest in a scrollable box. */
function expandableList(key, items, renderRow, wrapStyle = "margin-top:10px", previewCount = HIST_PREVIEW) {
  if (!items.length) return "";
  const open = expandedLists.has(key);
  const shown = open ? items : items.slice(0, previewCount);
  const toggle = items.length > previewCount
    ? `<button class="link" data-act="toggle-list" data-key="${esc(key)}">${open ? "Ver menos" : `Ver todos (${items.length})`}</button>` : "";
  return `<div style="${wrapStyle}"><div ${open ? 'style="max-height:45vh;overflow-y:auto"' : ""}>${shown.map(renderRow).join("")}</div>${toggle}</div>`;
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const persist = () => { const saved = save(state); sync?.changed(); return saved; };
const today = () => new Date().toLocaleDateString("sv-SE"); // YYYY-MM-DD in local time

const receiptFields = (id) => `<label for="f-receipt">Captura del movimiento (opcional)</label>
  <input id="f-receipt" name="receipt" type="file" accept="image/png,image/jpeg,image/webp">
  <p class="muted">PNG, JPG o WebP. Se guarda en este dispositivo, en el respaldo y, si vinculas tu cuenta, en tu espacio privado de sincronización.</p>
  ${id ? `<div class="actions"><button type="button" class="link" data-view-receipt="${esc(id)}">Ver captura actual</button></div>
    <label class="receipt-remove"><input type="checkbox" name="removeReceipt"> Quitar captura actual</label>` : ""}`;
const usedReceiptIds = (data = state) => new Set([
  ...data.transactions.map((t) => t.receiptId),
  ...data.accounts.flatMap((a) => a.history.map((h) => h.receiptId)),
].filter(Boolean));
async function pruneReceipt(id) {
  if (id && !usedReceiptIds().has(id)) await deleteReceipt(id);
}
async function compressReceipt(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 12 * 1024 * 1024) {
    throw new Error("Elige una imagen PNG, JPG o WebP de hasta 12 MB.");
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; });
    const scale = Math.min(1, 1400 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
    if (!blob) throw new Error("No se pudo procesar la captura.");
    return blob;
  } finally { URL.revokeObjectURL(url); }
}
async function selectedReceiptId(currentId, input, remove) {
  if (!input?.size) return remove ? null : currentId || null;
  const blob = await compressReceipt(input);
  const id = uid();
  await putReceipt(id, blob);
  return id;
}
async function showReceipt(id) {
  try {
    const blob = await getReceipt(id);
    if (!blob) throw new Error("La captura no está disponible en este dispositivo.");
    const url = URL.createObjectURL(blob);
    const dlg = $("#dlg");
    if (dlg.open) {
      dlg.querySelector(".receipt-inline")?.remove();
      const preview = document.createElement("img");
      preview.className = "receipt-inline";
      preview.alt = "Captura del movimiento";
      preview.src = url;
      dlg.querySelector('[data-view-receipt]')?.after(preview);
      dlg.addEventListener("close", () => URL.revokeObjectURL(url), { once: true });
      return;
    }
    dlg.innerHTML = `<div class="receipt-view"><img src="${url}" alt="Captura del movimiento"><div class="actions"><button type="button">Cerrar</button></div></div>`;
    dlg.querySelector("button").onclick = () => dlg.close();
    dlg.addEventListener("close", () => URL.revokeObjectURL(url), { once: true });
    dlg.showModal();
  } catch (e) { alert(e.message || "No se pudo abrir la captura."); }
}

/* ---------- rates ---------- */
const rateVal = (key) => (state.rates[key] ? BigInt(state.rates[key].value) : null);

function ageText(ts) {
  if (!ts) return "—";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "hace segundos";
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86400) return `hace ${Math.floor(s / 3600)} h`;
  return `hace ${Math.floor(s / 86400)} d`;
}

/** Rate set {USD, EUR} for a source: 'bcv' | 'binance' | 'custom'. Missing pieces are omitted. */
function rateSet(source, custom) {
  const set = {};
  const usd = source === "binance" ? rateVal("binance") : source === "custom" ? parseRate(custom) : rateVal("bcvUsd");
  if (usd) set.USD = usd;
  const eur = rateVal("bcvEur");
  if (eur) set.EUR = eur;
  return set;
}

async function refreshRates() {
  if (loading) return;
  loading = true;
  renderStatus();
  try {
    const res = await fetchRates({ parallelAdjust: parseDecimal(state.settings.parallelAdjust, 8) ?? 0n });
    rateErrors = {};
    for (const [key, r] of Object.entries(res)) {
      if (r.error) { rateErrors[key] = r.error; continue; }
      if (state.rates[key]?.manual) continue; // manual override wins until cleared
      state.rates[key] = { value: r.value.toString(), updatedAt: r.updatedAt, fetchedAt: Date.now(), source: r.source, approx: !!r.approx };
    }
    persist();
  } finally {
    loading = false;
    render();
  }
}

function renderStatus() {
  const el = $("#status");
  const fetched = Math.max(0, ...Object.values(state.rates).map((r) => r?.fetchedAt || 0));
  el.textContent = loading ? "Actualizando…" : navigator.onLine === false ? "Sin conexión" : fetched ? `Actualizado ${ageText(fetched)}` : "";
}

/* ---------- views ---------- */
function viewRates() {
  const value = (key) => state.rates[key] ? `Bs. ${formatRate(BigInt(state.rates[key].value))}` : "Sin tasa";
  const detail = (key) => {
    const r = state.rates[key];
    if (!r) return "Aún sin datos";
    if (r.manual) return "Tasa manual";
    if (rateErrors[key]) return "Último valor guardado";
    if (Date.now() - (r.fetchedAt || 0) > STALE_MS) return "Puede estar desactualizada";
    return `Actualizada ${ageText(r.updatedAt || r.fetchedAt)}`;
  };
  const edit = (key) => `<button class="rate-edit" data-act="manual" data-key="${key}" aria-label="Editar tasa ${key}">Editar</button>${state.rates[key]?.manual ? `<button class="rate-edit" data-act="auto" data-key="${key}">Auto</button>` : ""}`;
  const bcv = rateVal("bcvUsd"), bin = rateVal("binance");
  const gap = bcv && bin ? ((bin - bcv) * 10000n) / bcv : null;
  return `<section class="rate-feature" aria-label="Tasa BCV del dólar">
    <div class="rate-feature-top"><div class="rate-symbol" aria-hidden="true">$</div><div class="rate-feature-name"><strong>USD (BCV)</strong><span>Dólar oficial de referencia</span></div></div>
    <div class="rate-feature-value">${value("bcvUsd")}</div>
    <div class="rate-feature-meta"><span>${detail("bcvUsd")}</span>${edit("bcvUsd")}</div>
  </section>
  <section class="rate-list" aria-label="Otras tasas">
    <div class="rate-item"><div class="rate-item-symbol" aria-hidden="true">€</div><div class="rate-item-copy"><strong>EUR (BCV)</strong><span>${detail("bcvEur")}</span></div><div class="rate-item-end"><strong>${value("bcvEur")}</strong>${edit("bcvEur")}</div></div>
    <div class="rate-item"><div class="rate-item-symbol" aria-hidden="true">↗</div><div class="rate-item-copy"><strong>Binance / Paralelo</strong><span>Referencia aproximada · ${detail("binance")}</span></div><div class="rate-item-end"><strong>${value("binance")}</strong>${edit("binance")}</div></div>
    ${gap === null ? "" : `<div class="rate-item rate-gap"><div class="rate-item-symbol" aria-hidden="true">%</div><div class="rate-item-copy"><strong>Brecha</strong><span>Paralelo vs. BCV (USD)</span></div><strong class="gap-value">${gap > 0n ? "+" : ""}${formatScaled(gap, 2)}%</strong></div>`}
  </section>
  <button class="primary rate-refresh" data-act="refresh" ${loading ? "disabled" : ""}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.5 9A7 7 0 0 1 18 7l2 5M4 12l2 5a7 7 0 0 0 12.5-2"/></svg>${loading ? "Actualizando…" : "Actualizar tasas"}</button>
  <p class="rate-note"><span class="note-icon" aria-hidden="true">i</span>El dólar y el euro se consultan mediante un servicio comunitario. Binance / Paralelo es una referencia aproximada; verifica la tasa antes de operar.</p>`;
}

function monthKey(d) { return d.slice(0, 7); }

function viewChart(set) {
  const month = chartPeriod === "month" ? monthKey(today()) : null;
  const { rows, total, skipped } = expensesByCategory(state.transactions, set, month);
  const seg = `<div class="seg" style="margin-bottom:12px"><button data-period="month" aria-pressed="${chartPeriod === "month"}">Este mes</button><button data-period="all" aria-pressed="${chartPeriod === "all"}">Todo</button></div>`;
  if (!rows.length || total === 0n) return `<h2>Gastos por categoría</h2><div class="card">${seg}<div class="empty" style="padding:24px 8px">Sin gastos en este período.</div></div>`;
  const top = rows.slice(0, 7);
  const rest = rows.slice(7).reduce((a, r) => a + r.usd, 0n);
  const slices = rest > 0n ? [...top, { category: "Otras", usd: rest }] : top;
  let offset = 0;
  const arcs = slices.map((r, i) => {
    const pct = Number((r.usd * 10000n) / total) / 100;
    const el = `<circle r="15.9155" cx="21" cy="21" fill="none" stroke="${CHART_COLORS[i]}" stroke-width="6" stroke-dasharray="${pct} ${100 - pct}" stroke-dashoffset="${25 - offset}"/>`;
    offset += pct;
    return el;
  }).join("");
  const legend = slices.map((r, i) => {
    const pct = Number((r.usd * 1000n) / total) / 10;
    return `<div class="row legend"><span class="dot" style="background:${CHART_COLORS[i]}"></span><span class="grow">${esc(r.category)}</span><span class="muted">${pct.toFixed(1).replace(".", ",")}%</span><span class="num">${formatMinor(r.usd, "USD")}</span></div>`;
  }).join("");
  return `<h2>Gastos por categoría</h2><div class="card">${seg}
    <div class="donut"><svg viewBox="0 0 42 42" role="img" aria-label="Gastos por categoría">${arcs}</svg>
    <div class="donut-center"><div class="muted">Total</div><div class="num">${formatMinor(total, "USD")}</div></div></div>
    ${legend}${skipped ? `<p class="muted">${skipped} movimiento(s) no incluidos por falta de tasa.</p>` : ""}</div>`;
}

export const APP_VERSION = "2026.12.19-saldos-negativos";
const BACKUP_DAYS = 7;
function backupBanner() {
  if (!state.transactions.length && !state.goals.length && !state.debts.length && !state.accounts.length) return "";
  const last = state.settings.lastBackup;
  if (last && Date.now() - last < BACKUP_DAYS * 86400000) return "";
  return `<div class="card warnbox"><b>Protege tus datos</b><div class="muted">${last ? `Tu último respaldo fue ${ageText(last)}.` : "Aún no has hecho un respaldo."} Guárdalo en Archivos o iCloud Drive.</div>
    <div class="actions"><button class="primary" data-act="backup">Hacer respaldo</button></div></div>`;
}

async function exportBackup({ downloadOnly = false } = {}) {
  const ids = usedReceiptIds();
  const stored = await allReceipts();
  if (ids.size && stored.filter((x) => ids.has(x.id)).length !== ids.size) throw new Error("Faltan capturas; no se creó un respaldo incompleto.");
  const receipts = await Promise.all(stored.filter((x) => ids.has(x.id)).map(async ({ id, blob }) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return { id, mime: blob.type, data: btoa(binary) };
  }));
  const json = JSON.stringify({ ...state, receipts }, null, 2);
  const name = `finanzas-ve-${today()}.json`;
  const file = new File([json], name, { type: "application/json" });
  const download = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  };
  try {
    if (!downloadOnly && navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: "Respaldo Finanzas VE" });
    else download();
  } catch (e) {
    if (e?.name === "AbortError") return false;
    if (e?.name === "NotAllowedError") download();
    else throw e;
  }
  state.settings.lastBackup = Date.now();
  persist();
  return true;
}

async function restoreBackup(raw) {
  const parsed = JSON.parse(raw);
  const next = normalize(parsed);
  const ids = usedReceiptIds(next);
  const receipts = Array.isArray(parsed.receipts) ? parsed.receipts : [];
  const restored = receipts.filter((r) => ids.has(r.id)).map((r) => {
    if (r.mime !== "image/jpeg" || typeof r.data !== "string" || r.data.length > 3_000_000) throw new Error("Captura inválida en el respaldo.");
    const bytes = Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0));
    return { id: r.id, blob: new Blob([bytes], { type: r.mime }) };
  });
  if (ids.size !== new Set(restored.map((r) => r.id)).size) throw new Error("El respaldo no incluye todas las capturas de sus movimientos.");
  if (!confirm("Esto reemplazará todos los datos actuales. ¿Continuar?")) return;
  await replaceReceipts(restored);
  state = next; persist(); $("#dlg").close(); render();
}

function viewTx() {
  const bal = balances(state.transactions);
  const set = rateSet(state.settings.valuation);
  let totalUsd = null;
  try { totalUsd = totalIn("USD", bal, set); } catch { /* missing rate */ }
  const month = monthKey(today());
  let inc = 0n, exp = 0n, partial = false;
  for (const t of state.transactions) {
    if (monthKey(t.date) !== month) continue;
    try {
      const usd = convert(BigInt(t.amountMinor), t.currency, "USD", set);
      if (t.type === "income") inc += usd; else exp += usd;
    } catch { partial = true; }
  }
  const balRows = CURRENCIES.map((c) => `<div class="row"><span class="muted">${c}</span><span class="num">${formatMinor(bal[c], c)}</span></div>`).join("");
  const list = newestFirst(state.transactions);
  const items = list.length
    ? list.map((t) => `<div class="card tx"><div class="row"><span class="chip ${t.type}">${t.type === "income" ? "↓" : "↑"}</span><div class="grow"><b>${esc(t.category)}</b><div class="muted">${esc(t.date)}</div>${t.note ? `<div class="desc">${esc(t.note)}</div>` : ""}</div>
      <div style="text-align:right"><div class="num ${t.type}">${t.type === "income" ? "+" : "−"}${formatMinor(BigInt(t.amountMinor), t.currency)}</div>
      <div class="tx-actions">${t.receiptId ? `<button class="link" data-act="view-receipt" data-rid="${esc(t.receiptId)}">Ver captura</button>` : ""}
      <button class="link" data-act="edit-tx" data-id="${esc(t.id)}">Editar</button><button class="link danger" data-act="del-tx" data-id="${esc(t.id)}">Borrar</button></div></div></div></div>`).join("")
    : '<div class="empty">Aún no hay movimientos.<br>Toca + para registrar un ingreso o egreso.</div>';
  return `${backupBanner()}<div class="card hero"><div class="muted">Balance total (${state.settings.valuation === "binance" ? "tasa Binance" : "tasa BCV"})</div>
    <div class="big">${totalUsd === null ? "—" : formatMinor(totalUsd, "USD")}</div>
    ${totalUsd === null ? '<div class="muted">Faltan tasas para calcular el total.</div>' : ""}
    <div style="margin-top:10px">${balRows}</div></div>
    <div class="card row"><div><div class="muted">Ingresos del mes</div><div class="num income">${formatMinor(inc, "USD")}</div></div>
    <div style="text-align:right"><div class="muted">Egresos del mes</div><div class="num expense">${formatMinor(exp, "USD")}</div></div></div>
    ${partial ? '<p class="muted">Algunos movimientos no se incluyen por falta de tasa.</p>' : ""}
    ${viewChart(set)}
    <button class="primary" style="width:100%" data-act="add-tx">+ Agregar movimiento</button>
    <div class="row"><h2>Historial</h2><span><button class="link" data-act="cats">Categorías</button><button class="link" data-act="settings">Ajustes y respaldo</button></span></div>
    ${items}
`;
}

function conversionOutput(f) {
  const amt = parseAmount(f.amount);
  if (amt === null) return '<div class="muted">Escribe un monto válido.</div>';
  const set = rateSet(f.source, f.custom);
  try {
    const out = convert(amt, f.from, f.to, set);
    return `<div class="muted">${formatMinor(amt, f.from)} =</div><div class="big">${formatMinor(out, f.to)}</div>`;
  } catch {
    return '<div class="muted">Falta la tasa seleccionada. Actualiza las tasas o escribe una personalizada.</div>';
  }
}

function comparison(f) {
  const amt = parseAmount(f.amount);
  if (amt === null) return "";
  const rows = [["bcv", "BCV"], ["binance", "Binance"]].map(([src, name]) => {
    try { return `<div class="row"><span class="muted">${name}</span><span class="num">${formatMinor(convert(amt, f.from, f.to, rateSet(src)), f.to)}</span></div>`; }
    catch { return `<div class="row"><span class="muted">${name}</span><span class="muted">sin tasa</span></div>`; }
  }).join("");
  return `<h2>Comparar fuentes</h2><div class="card">${rows}</div>`;
}

function viewConvert() {
  const f = convertForm;
  const opts = (sel) => CURRENCIES.map((c) => `<option ${c === sel ? "selected" : ""}>${c}</option>`).join("");
  const srcBtn = (v, t) => `<button data-src="${v}" aria-pressed="${f.source === v}">${t}</button>`;
  return `<div class="card">
    <label for="cv-amount">Monto</label><input id="cv-amount" inputmode="decimal" value="${esc(f.amount)}" autocomplete="off">
    <div class="row" style="align-items:flex-end;margin-top:4px">
      <div class="grow"><label for="cv-from">De</label><select id="cv-from">${opts(f.from)}</select></div>
      <button data-act="swap" aria-label="Intercambiar">⇄</button>
      <div class="grow"><label for="cv-to">A</label><select id="cv-to">${opts(f.to)}</select></div></div>
    <label>Tasa del dólar</label>
    <div class="seg">${srcBtn("bcv", "BCV")}${srcBtn("binance", "Binance")}${srcBtn("custom", "Otra")}</div>
    ${f.source === "custom" ? `<label for="cv-custom">Bs. por 1 USD</label><input id="cv-custom" inputmode="decimal" value="${esc(f.custom)}" placeholder="Ej: 45,50">` : ""}
    <div id="cv-out" style="margin-top:16px">${conversionOutput(f)}</div></div>
    <div id="cv-cmp">${comparison(f)}</div>
    <p class="muted">El euro siempre usa la tasa BCV Euro.</p>`;
}

function hist(a) {
  return expandableList("acc:" + a.id, newestFirst(a.history), (h) => `
    <div class="row account-history-row"><div class="grow"><div class="num ${h.kind === "in" ? "income" : "expense"}">${h.kind === "in" ? "+" : "−"}${formatMinor(BigInt(h.amountMinor), a.currency)}</div>
     <div class="muted">${esc(h.date)}${h.note ? " · " + esc(h.note) : ""}</div></div>
     <div class="account-move-actions">${h.receiptId ? `<button class="link" data-act="view-receipt" data-rid="${esc(h.receiptId)}">Captura</button>` : ""}
     <button class="link" data-act="edit-acc-move" data-id="${esc(a.id)}" data-mid="${esc(h.id)}">Editar</button>
     <button class="link danger" data-act="del-acc-move" data-id="${esc(a.id)}" data-mid="${esc(h.id)}">Quitar</button></div></div>`, "margin-top:10px", 2);
}

function viewAccounts() {
  const set = rateSet(state.settings.valuation);
  const { total, skipped } = accountsTotal(state.accounts, set);
  const cards = state.accounts.length ? state.accounts.map((a) => `
    <div class="card"><div class="row"><div class="grow"><b>${esc(a.name)}</b><div class="muted">${a.currency === "VES" ? "Bs." : a.currency} · actualizado ${esc(ageText(a.updatedAt))}</div></div>
      <div class="big ${BigInt(a.balanceMinor) < 0n ? "expense" : ""}" style="font-size:24px">${formatMinor(BigInt(a.balanceMinor), a.currency)}</div></div>
      ${hist(a)}
      <div class="actions"><button class="primary" data-act="acc-move" data-id="${esc(a.id)}">Registrar gasto o depósito</button></div>
      <div class="actions" style="margin-top:8px"><button data-act="set-balance" data-id="${esc(a.id)}">Actualizar saldo</button>
      <button data-act="edit-account" data-id="${esc(a.id)}">Editar</button><button class="danger" data-act="del-account" data-id="${esc(a.id)}">Eliminar</button></div></div>`).join("")
    : '<div class="empty">Agrega tus cuentas (bancos, efectivo, Binance…) y el saldo que tienes en cada una.</div>';
  return `<div class="card hero"><div class="muted">Total en tus cuentas (≈ USD)</div><div class="big">${state.accounts.length ? formatMinor(total, "USD") : "—"}</div>
    <div class="muted" style="margin-top:6px">${state.accounts.length} cuenta${state.accounts.length === 1 ? "" : "s"} · sección independiente, no modifica Movimientos</div>
    ${skipped ? '<div class="muted">Algunas cuentas no se suman por falta de tasa.</div>' : ""}</div>
     <div class="account-toolbar"><button class="primary" data-act="add-account">+ Nueva cuenta</button><button data-act="export-accounts">Exportar PDF</button></div>${cards}`;
}

function chooseAccountsDialog() {
  if (!state.accounts.length) { alert("Agrega una cuenta antes de exportar."); return; }
  const dlg = $("#dlg");
  dlg.innerHTML = `<form id="export-form"><h2>Exportar cuentas</h2>
    <p class="muted">Selecciona las cuentas que quieres incluir en el PDF. Se mostrarán sus saldos y movimientos.</p>
    <div class="export-choices">${state.accounts.map((a) => `<label class="export-choice"><input type="checkbox" name="account" value="${esc(a.id)}" checked>
      <span><b>${esc(a.name)}</b><small>${esc(a.currency)} · ${formatMinor(BigInt(a.balanceMinor), a.currency)}</small></span></label>`).join("")}</div>
    <button type="button" class="link" id="export-toggle">Quitar selección</button>
    <div class="err-text" id="dlg-err" role="alert"></div>
    <div class="actions"><button type="button" data-close>Cancelar</button><button class="primary" type="submit">Crear PDF</button></div></form>`;
  dlg.querySelector("[data-close]").onclick = () => dlg.close();
  const choices = [...dlg.querySelectorAll('[name="account"]')], toggle = dlg.querySelector("#export-toggle");
  const updateToggle = () => { toggle.textContent = choices.every((x) => x.checked) ? "Quitar selección" : "Seleccionar todas"; };
  toggle.onclick = () => { const all = !choices.every((x) => x.checked); choices.forEach((x) => { x.checked = all; }); updateToggle(); };
  choices.forEach((x) => x.onchange = updateToggle);
  dlg.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    const ids = new Set(choices.filter((x) => x.checked).map((x) => x.value));
    if (!ids.size) { dlg.querySelector("#dlg-err").textContent = "Selecciona al menos una cuenta."; return; }
    const button = dlg.querySelector('[type="submit"]'); button.disabled = true;
    try {
      const accounts = state.accounts.filter((a) => ids.has(a.id));
      const { total, skipped } = accountsTotal(accounts, rateSet(state.settings.valuation));
      const label = skipped ? "Total estimado parcial (faltan tasas)" : "Total estimado en USD";
      const receipts = [];
      for (const account of accounts) for (const movement of account.history) if (movement.receiptId) {
        const blob = await getReceipt(movement.receiptId);
        if (!blob) throw new Error("No se encontró una captura de estas cuentas.");
        receipts.push({ account: account.name, date: movement.date, note: movement.note, blob });
      }
      const blob = await createAccountsPdf(accounts, { totalLabel: `${label}: ${formatMinor(total, "USD")}`, receipts });
      const file = new File([blob], `mis-finanzas-cuentas-${today()}.pdf`, { type: "application/pdf" });
      if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: "Mis cuentas - Mis Finanzas VE" });
      else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a"); a.href = url; a.download = file.name; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
      dlg.close();
    } catch (err) {
      if (err?.name !== "AbortError") dlg.querySelector("#dlg-err").textContent = err.message || "No se pudo generar o compartir el PDF.";
    } finally { button.disabled = false; }
  };
  dlg.showModal();
}

function viewDebts() {
  const set = rateSet(state.settings.valuation);
  const t = debtTotals(state.debts, set);
  const list = state.debts.filter((d) => d.type === debtFilter)
    .sort((a, b) => Number(debtProgress(a).settled) - Number(debtProgress(b).settled) || (a.dueDate || "9999").localeCompare(b.dueDate || "9999"));
  const count = (type) => state.debts.filter((d) => d.type === type && !debtProgress(d).settled).length;
  const cards = list.length ? list.map((d) => {
    const p = debtProgress(d);
    const badge = p.settled ? '<span class="badge">pagada</span>' : p.overdue ? '<span class="badge err">vencida</span>' : "";
    const pays = expandableList("debt:" + d.id, newestFirst(d.payments), (x) => `<div class="row muted" style="padding:2px 0"><span>${esc(x.date)} · ${formatMinor(BigInt(x.amountMinor), d.currency)}</span><button class="link danger" data-act="del-pay" data-id="${esc(d.id)}" data-pid="${esc(x.id)}">Quitar</button></div>`, "margin-top:6px");
    return `<div class="card"><div class="row"><div class="grow"><b>${esc(d.person)}</b>${badge}
      <div class="muted">${d.dueDate ? "Vence " + esc(d.dueDate) : "Sin fecha de vencimiento"}</div>${d.note ? `<div class="desc">${esc(d.note)}</div>` : ""}</div>
      <div style="text-align:right"><div class="big" style="font-size:22px">${formatMinor(p.remaining, d.currency)}</div><div class="muted">de ${formatMinor(p.principal, d.currency)}</div></div></div>
      <div class="bar"><i style="width:${p.pct}%"></i></div>
      ${pays}
      <div class="actions">${p.settled ? "" : `<button class="primary" data-act="pay-debt" data-id="${esc(d.id)}">Abonar</button>`}
      <button data-act="edit-debt" data-id="${esc(d.id)}">Editar</button><button class="danger" data-act="del-debt" data-id="${esc(d.id)}">Eliminar</button></div></div>`;
  }).join("") : `<div class="empty">${debtFilter === "owe" ? "No registras deudas tuyas." : "Nadie te debe, o aún no lo has registrado."}</div>`;
  return `<div class="card hero"><div class="muted">Balance neto de deudas (en USD)</div><div class="big">${t.net < 0n ? "−" : ""}${formatMinor(t.net < 0n ? -t.net : t.net, "USD")}</div>
    <div class="row" style="margin-top:10px"><div><div class="muted">Debo</div><div class="num">${formatMinor(t.owe, "USD")}</div></div>
    <div style="text-align:right"><div class="muted">Me deben</div><div class="num">${formatMinor(t.owed, "USD")}</div></div></div>
    ${t.skipped ? '<div class="muted" style="margin-top:6px">Algunas deudas no se suman por falta de tasa.</div>' : ""}</div>
    <div class="seg" style="margin-bottom:12px"><button data-debtf="owe" aria-pressed="${debtFilter === "owe"}">Debo (${count("owe")})</button><button data-debtf="owed" aria-pressed="${debtFilter === "owed"}">Me deben (${count("owed")})</button></div>
    <button class="primary" style="width:100%;margin-bottom:12px" data-act="add-debt">+ Nueva deuda</button>${cards}`;
}

function viewGoals() {
  const cards = state.goals.length
    ? state.goals.map((g) => {
        const p = goalProgress(g);
        const info = p.done ? "¡Meta lograda! 🎉"
          : p.daysLeft !== null && p.daysLeft <= 0 ? "La fecha límite ya pasó"
          : p.perMonthMinor !== null ? `Ahorra ${formatMinor(p.perMonthMinor, "USD")} al mes (${p.daysLeft} días restantes)` : "";
        return `<div class="card"><div class="row"><div class="grow"><b>${esc(g.name)}</b><div class="muted">${g.deadline ? "Para " + esc(g.deadline) : "Sin fecha límite"}</div></div>
          <div class="num">${p.pct.toFixed(0)}%</div></div>
          <div class="bar" role="progressbar" aria-valuenow="${p.pct.toFixed(0)}" aria-valuemin="0" aria-valuemax="100"><i style="width:${p.pct}%"></i></div>
          <div class="row"><span class="num">${formatMinor(p.saved, "USD")}</span><span class="muted">de ${formatMinor(BigInt(g.targetMinor), "USD")}</span></div>
          ${info ? `<div class="muted" style="margin-top:6px">${esc(info)}</div>` : ""}
          <div class="actions"><button class="primary" data-act="contribute" data-id="${esc(g.id)}">Aportar</button>
          <button class="danger" data-act="del-goal" data-id="${esc(g.id)}">Eliminar</button></div></div>`;
      }).join("")
    : '<div class="empty">Crea tu primera meta de ahorro.<br>Ej: Fondo de emergencia, viaje, celular nuevo.</div>';
  return `<button class="primary" style="width:100%;margin-bottom:12px" data-act="add-goal">+ Nueva meta</button>${cards}`;
}

const TITLES = { rates: "Tasas", tx: "Movimientos", convert: "Convertir", accounts: "Cuentas", debts: "Deudas", goals: "Metas de ahorro" };
function render() {
  applyTheme();
  $("#title").textContent = TITLES[tab];
  $("#page-date").textContent = new Intl.DateTimeFormat("es-VE", { day: "numeric", month: "short", year: "numeric" }).format(new Date());
  document.querySelectorAll(".tabs button").forEach((b) => {
    const active = b.dataset.tab === tab;
    if (active) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  const views = { rates: viewRates, tx: viewTx, convert: viewConvert, accounts: viewAccounts, debts: viewDebts, goals: viewGoals };
  const keep = document.activeElement?.id;
  $("#view").innerHTML = localStorage.getItem("vef.sync.link.v1") && (!sync || sync.locked)
    ? `<div class="card"><h2>Datos protegidos</h2><p>Inicia sesión con la cuenta vinculada para ver tus datos en este dispositivo. Los registros locales siguen guardados.</p><button class="primary" data-act="settings">Iniciar sesión</button></div>`
    : views[tab]();
  if (keep && tab === "convert") { const el = document.getElementById(keep); if (el) { el.focus(); if (el.setSelectionRange && el.type !== "number") try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* n/a */ } } }
  renderStatus();
}

/* ---------- dialogs ---------- */
function dialog(html, onSubmit) {
  const dlg = $("#dlg");
  delete dlg.dataset.syncGate;
  dlg.innerHTML = `<form method="dialog" novalidate><div class="dialog-content">${html}<div class="err-text" id="dlg-err" role="alert"></div></div>
    <div class="actions dialog-footer"><button type="button" data-close>Cancelar</button><button class="primary" type="submit">Guardar</button></div></form>`;
  const form = dlg.querySelector("form");
  dlg.querySelector("[data-close]").onclick = () => dlg.close();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const err = await onSubmit(Object.fromEntries(new FormData(form)));
      if (err) { dlg.querySelector("#dlg-err").textContent = err; return; }
      dlg.close();
      persist();
      render();
    } catch (err) {
      dlg.querySelector("#dlg-err").textContent = err.message || "No se pudieron guardar los cambios.";
    } finally { submit.disabled = false; }
  };
  dlg.showModal();
  return dlg;
}

function addTxDialog(existing = null) {
  let type = existing?.type ?? "expense";
  const dlg = dialog(`
    <div class="seg" id="tx-type"><button type="button" data-t="expense">Egreso</button><button type="button" data-t="income">Ingreso</button></div>
    <label for="f-amount">Monto</label><input id="f-amount" name="amount" inputmode="decimal" autocomplete="off" placeholder="0,00" value="${existing ? esc(minorToInput(BigInt(existing.amountMinor))) : ""}">
    <label>Moneda</label><input type="hidden" id="f-cur" name="currency" value="${existing?.currency ?? state.settings.lastCurrency ?? "USD"}">
    <div class="seg" id="tx-cur">${CURRENCIES.map((c) => `<button type="button" data-c="${c}">${c === "VES" ? "Bs." : c}</button>`).join("")}</div>
    <div class="muted" id="f-equiv" style="margin-top:6px;min-height:1.3em"></div>
    <label for="f-cat">Categoría</label><select id="f-cat" name="category"></select>
    <input id="f-newcat" name="newcat" maxlength="30" placeholder="Nombre de la nueva categoría" autocomplete="off" hidden style="margin-top:8px">
    <label for="f-note">Descripción (opcional)</label><input id="f-note" name="note" maxlength="120" autocomplete="off" placeholder="Ej: Mercado de la semana" value="${esc(existing?.note ?? "")}">
     <label for="f-date">Fecha</label><input id="f-date" name="date" type="date" value="${existing?.date ?? today()}">
     ${receiptFields(existing?.receiptId)}`, async (d) => {
    const amountMinor = parseAmount(d.amount);
    if (amountMinor === null || amountMinor <= 0n) return "Escribe un monto mayor que cero.";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date)) return "Fecha inválida.";
    let category = d.category;
    if (category === "__new__") {
      category = (d.newcat || "").trim();
      if (!category) return "Escribe el nombre de la categoría.";
      const known = catsFor(type).find((c) => c.toLowerCase() === category.toLowerCase());
      if (known) category = known;
      else state.settings.customCats[type] = [...(state.settings.customCats[type] || []), category];
    }
    state.settings.lastCurrency = d.currency;
    const oldReceipt = existing?.receiptId;
    const receiptId = await selectedReceiptId(oldReceipt, d.receipt, !!d.removeReceipt);
    const tx = { id: existing?.id ?? uid(), type, amountMinor: amountMinor.toString(), currency: d.currency, category, note: (d.note || "").trim(), date: d.date, receiptId };
    if (existing) Object.assign(existing, tx); else state.transactions.push(tx);
    if (oldReceipt && oldReceipt !== receiptId) void pruneReceipt(oldReceipt);
  });
  const sel = dlg.querySelector("#f-cat"), newcat = dlg.querySelector("#f-newcat");
  const fillCats = (pick) => {
    const cats = catsFor(type);
    if (pick && !cats.includes(pick)) cats.push(pick);
    sel.innerHTML = cats.map((c) => `<option ${c === pick ? "selected" : ""}>${esc(c)}</option>`).join("") + '<option value="__new__">+ Nueva categoría…</option>';
    newcat.hidden = true;
  };
  const paintType = () => dlg.querySelectorAll("#tx-type button").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.t === type)));
  const cur = dlg.querySelector("#f-cur"), amt = dlg.querySelector("#f-amount"), equiv = dlg.querySelector("#f-equiv");
  const paintCur = () => {
    dlg.querySelectorAll("#tx-cur button").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.c === cur.value)));
    const m = parseAmount(amt.value);
    const other = cur.value === "VES" ? "USD" : "VES";
    try { equiv.textContent = m && m > 0n ? `≈ ${formatMinor(convert(m, cur.value, other, rateSet(state.settings.valuation)), other)}` : ""; } catch { equiv.textContent = ""; }
  };
  dlg.querySelectorAll("#tx-cur button").forEach((b) => (b.onclick = () => { cur.value = b.dataset.c; paintCur(); }));
  amt.addEventListener("input", paintCur);
  paintCur();
  fillCats(existing?.category); paintType();
  sel.onchange = () => { newcat.hidden = sel.value !== "__new__"; if (!newcat.hidden) newcat.focus(); };
  dlg.querySelectorAll("#tx-type button").forEach((b) => (b.onclick = () => { type = b.dataset.t; paintType(); fillCats(); }));
}

function debtDialog(existing = null) {
  let type = existing?.type ?? debtFilter;
  const dlg = dialog(`
    <div class="seg" id="d-type"><button type="button" data-t="owe">Yo debo</button><button type="button" data-t="owed">Me deben</button></div>
    <label for="d-person" id="d-person-l"></label><input id="d-person" name="person" maxlength="50" autocomplete="off" value="${esc(existing?.person ?? "")}">
    <label for="d-amt">Monto de la deuda</label><input id="d-amt" name="amount" inputmode="decimal" autocomplete="off" placeholder="0,00" value="${existing ? esc(minorToInput(BigInt(existing.principalMinor))) : ""}">
    <label for="d-cur">Moneda</label><select id="d-cur" name="currency">${CURRENCIES.map((c) => `<option ${existing?.currency === c ? "selected" : ""}>${c}</option>`).join("")}</select>
    <label for="d-due">Fecha de vencimiento (opcional)</label><input id="d-due" name="dueDate" type="date" value="${existing?.dueDate ?? ""}">
    <label for="d-note">Descripción (opcional)</label><input id="d-note" name="note" maxlength="120" autocomplete="off" placeholder="Ej: Préstamo para el carro" value="${esc(existing?.note ?? "")}">`, (d) => {
    const person = (d.person || "").trim();
    const principal = parseAmount(d.amount);
    if (!person) return "Escribe el nombre de la persona o entidad.";
    if (principal === null || principal <= 0n) return "El monto debe ser mayor que cero.";
    if (existing) {
      const paid = existing.payments.reduce((a, p) => a + BigInt(p.amountMinor), 0n);
      if (principal < paid && d.currency === existing.currency) return "El monto no puede ser menor que lo ya abonado.";
      if (d.currency !== existing.currency && existing.payments.length) return "No se puede cambiar la moneda de una deuda con abonos.";
    }
    const rec = { type, person, currency: d.currency, principalMinor: principal.toString(), dueDate: d.dueDate || null, note: (d.note || "").trim() };
    if (existing) Object.assign(existing, rec); else state.debts.push({ id: uid(), ...rec, payments: [] });
    debtFilter = type;
  });
  const paint = () => {
    dlg.querySelectorAll("#d-type button").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.t === type)));
    dlg.querySelector("#d-person-l").textContent = type === "owe" ? "¿A quién le debes?" : "¿Quién te debe?";
  };
  paint();
  dlg.querySelectorAll("#d-type button").forEach((b) => (b.onclick = () => { type = b.dataset.t; paint(); }));
}

function payDebtDialog(id) {
  const debt = state.debts.find((x) => x.id === id);
  if (!debt) return;
  const p = debtProgress(debt);
  const isOwe = debt.type === "owe";
  dialog(`<p>${isOwe ? "Abono a" : "Cobro de"} <b>${esc(debt.person)}</b><br><span class="muted">Pendiente: ${formatMinor(p.remaining, debt.currency)}</span></p>
    <label for="p-amt">Monto (${debt.currency})</label><input id="p-amt" name="amount" inputmode="decimal" autocomplete="off" value="${esc(minorToInput(p.remaining))}">
    <label for="p-date">Fecha</label><input id="p-date" name="date" type="date" value="${today()}">
    <label style="display:flex;gap:10px;align-items:center;font-size:14px;color:var(--text);font-weight:500"><input type="checkbox" name="link" checked style="width:22px;min-height:22px;flex:none"> Registrar también como ${isOwe ? "egreso" : "ingreso"} en Movimientos</label>`, (d) => {
    const m = parseAmount(d.amount);
    if (m === null || m <= 0n) return "Escribe un monto mayor que cero.";
    if (m > p.remaining) return "El monto es mayor que lo que falta por pagar.";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date)) return "Fecha inválida.";
    let txId = null;
    if (d.link) {
      txId = uid();
      state.transactions.push({ id: txId, type: isOwe ? "expense" : "income", amountMinor: m.toString(), currency: debt.currency, category: isOwe ? "Deudas" : "Cobro de deuda", note: `${isOwe ? "Abono a" : "Cobro de"} ${debt.person}`, date: d.date });
    }
    debt.payments.push({ id: uid(), date: d.date, amountMinor: m.toString(), txId });
  });
}

function accountDialog(existing = null) {
  dialog(`
    <label for="a-name">Nombre de la cuenta</label><input id="a-name" name="name" maxlength="40" autocomplete="off" placeholder="Ej: Banesco" value="${esc(existing?.name ?? "")}">
    <label>Moneda</label><input type="hidden" id="a-cur" name="currency" value="${existing?.currency ?? "USD"}">
    <div class="seg" id="a-curseg">${CURRENCIES.map((c) => `<button type="button" data-c="${c}">${c === "VES" ? "Bs." : c}</button>`).join("")}</div>
    <label for="a-bal">Saldo actual</label><input id="a-bal" name="balance" inputmode="decimal" autocomplete="off" placeholder="0,00" value="${existing ? esc(minorToInput(BigInt(existing.balanceMinor))) : ""}">`, (d) => {
    const name = (d.name || "").trim();
    const bal = parseAmount(d.balance);
    if (!name) return "Ponle un nombre a la cuenta.";
    if (bal === null) return "Escribe el saldo (puede ser 0).";
    const changed = !existing || existing.balanceMinor !== bal.toString() || existing.currency !== d.currency;
    const rec = { name, currency: d.currency, balanceMinor: bal.toString() };
    if (existing) Object.assign(existing, rec, changed ? { updatedAt: Date.now() } : {});
    else state.accounts.push({ id: uid(), ...rec, updatedAt: Date.now(), history: [] });
  });
  const dlg = $("#dlg"), cur = dlg.querySelector("#a-cur");
  const paint = () => dlg.querySelectorAll("#a-curseg button").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.c === cur.value)));
  dlg.querySelectorAll("#a-curseg button").forEach((b) => (b.onclick = () => { cur.value = b.dataset.c; paint(); }));
  paint();
}

function accountMoveDialog(id, existing = null) {
  const acc = state.accounts.find((x) => x.id === id);
  if (!acc) return;
  let kind = existing?.kind ?? "out";
  const linked = existing?.txId ? state.transactions.find((t) => t.id === existing.txId) : null;
  const dlg = dialog(`<p><b>${esc(acc.name)}</b><br><span class="muted">Saldo actual: ${formatMinor(BigInt(acc.balanceMinor), acc.currency)}</span></p>
    <div class="seg" id="m-kind"><button type="button" data-k="out">Gasto</button><button type="button" data-k="in">Depósito</button></div>
    <label for="m-amt">Monto (${acc.currency === "VES" ? "Bs." : acc.currency})</label><input id="m-amt" name="amount" inputmode="decimal" autocomplete="off" placeholder="0,00" value="${existing ? esc(minorToInput(BigInt(existing.amountMinor))) : ""}">
    <div class="muted" id="m-after" style="margin-top:6px;min-height:1.3em"></div>
    <label for="m-note">Descripción (opcional)</label><input id="m-note" name="note" maxlength="120" autocomplete="off" placeholder="Ej: Supermercado" value="${esc(existing?.note ?? "")}">
    <label for="m-date">Fecha</label><input id="m-date" name="date" type="date" value="${existing?.date ?? today()}">
    <label class="receipt-remove"><input type="checkbox" id="m-link" name="link" ${existing?.txId ? "checked" : ""}> Registrar también en Movimientos</label>
    <div id="m-catwrap" ${existing?.txId ? "" : "hidden"}><label for="m-cat">Categoría</label><select id="m-cat" name="category"></select></div>
    ${receiptFields(existing?.receiptId)}`, async (d) => {
    const m = parseAmount(d.amount);
    if (m === null || m <= 0n) return "Escribe un monto mayor que cero.";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date)) return "Fecha inválida.";
    const next = reviseAccountBalance(acc.balanceMinor, existing, kind, m);
    if (next === null) return "El cambio dejaría el saldo de la cuenta negativo. Ajusta el monto.";
    const oldReceipt = existing?.receiptId;
    const receiptId = await selectedReceiptId(oldReceipt, d.receipt, !!d.removeReceipt);
    let txId = existing?.txId ?? null;
    if (d.link) {
      txId ||= uid();
      const tx = { id: txId, type: kind === "in" ? "income" : "expense", amountMinor: m.toString(), currency: acc.currency, category: d.category, note: (d.note || "").trim() || acc.name, date: d.date, receiptId };
      if (linked) Object.assign(linked, tx); else state.transactions.push(tx);
    } else if (txId) {
      state.transactions = state.transactions.filter((t) => t.id !== txId);
      txId = null;
    }
    const movement = { id: existing?.id ?? uid(), kind, amountMinor: m.toString(), note: (d.note || "").trim(), date: d.date, txId, receiptId };
    if (existing) Object.assign(existing, movement); else acc.history.push(movement);
    acc.balanceMinor = next.toString();
    acc.updatedAt = Date.now();
    if (oldReceipt && oldReceipt !== receiptId) void pruneReceipt(oldReceipt);
  });
  const amt = dlg.querySelector("#m-amt"), after = dlg.querySelector("#m-after"), link = dlg.querySelector("#m-link"), cat = dlg.querySelector("#m-cat"), wrap = dlg.querySelector("#m-catwrap");
  const paint = () => {
    dlg.querySelectorAll("#m-kind button").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.k === kind)));
    cat.innerHTML = catsFor(kind === "in" ? "income" : "expense").map((c) => `<option ${c === linked?.category ? "selected" : ""}>${esc(c)}</option>`).join("");
    const m = parseAmount(amt.value);
    const next = m && m > 0n ? reviseAccountBalance(acc.balanceMinor, existing, kind, m) : undefined;
    after.textContent = next === undefined ? "" : next === null ? "El saldo quedaría negativo." : `Saldo después: ${formatMinor(next, acc.currency)}`;
  };
  dlg.querySelectorAll("#m-kind button").forEach((b) => (b.onclick = () => { kind = b.dataset.k; paint(); }));
  amt.addEventListener("input", paint);
  link.onchange = () => { wrap.hidden = !link.checked; };
  paint();
  amt.focus();
}

function balanceDialog(id) {
  const acc = state.accounts.find((x) => x.id === id);
  if (!acc) return;
  dialog(`<p>Saldo de <b>${esc(acc.name)}</b><br><span class="muted">Anterior: ${formatMinor(BigInt(acc.balanceMinor), acc.currency)}</span></p>
    <label for="b-bal">Nuevo saldo (${acc.currency === "VES" ? "Bs." : acc.currency})</label><input id="b-bal" name="balance" inputmode="decimal" autocomplete="off" value="${esc(minorToInput(BigInt(acc.balanceMinor)))}">`, (d) => {
    const bal = parseAmount(d.balance);
    if (bal === null) return "Escribe un saldo válido (puede ser 0).";
    acc.balanceMinor = bal.toString();
    acc.updatedAt = Date.now();
  });
  const inp = $("#b-bal"); inp.focus(); inp.select();
}

function addGoalDialog() {
  dialog(`
    <label for="g-name">Nombre de la meta</label><input id="g-name" name="name" maxlength="50" autocomplete="off" placeholder="Fondo de emergencia">
    <label for="g-target">Monto objetivo (USD)</label><input id="g-target" name="target" inputmode="decimal" autocomplete="off" placeholder="1.000">
    <label for="g-date">Fecha límite (opcional)</label><input id="g-date" name="deadline" type="date" min="${today()}">`, (d) => {
    const name = (d.name || "").trim();
    const target = parseAmount(d.target);
    if (!name) return "Ponle un nombre a la meta.";
    if (target === null || target <= 0n) return "El objetivo debe ser mayor que cero.";
    state.goals.push({ id: uid(), name, targetMinor: target.toString(), deadline: d.deadline || null, contributions: [] });
  });
}

function contributeDialog(id) {
  const g = state.goals.find((x) => x.id === id);
  if (!g) return;
  dialog(`<p>Aportar a <b>${esc(g.name)}</b></p>
    <label for="c-amt">Monto (USD)</label><input id="c-amt" name="amount" inputmode="decimal" autocomplete="off" placeholder="0,00">
    <label for="c-date">Fecha</label><input id="c-date" name="date" type="date" value="${today()}">`, (d) => {
    const m = parseAmount(d.amount);
    if (m === null || m <= 0n) return "Escribe un monto mayor que cero.";
    g.contributions.push({ id: uid(), date: d.date || today(), amountMinor: m.toString() });
  });
}

function manualRateDialog(key) {
  const card = RATE_CARDS.find((c) => c.key === key);
  const cur = state.rates[key];
  dialog(`<p>Tasa manual: <b>${card.label}</b></p>
    <label for="m-rate">${card.sub}</label><input id="m-rate" name="rate" inputmode="decimal" autocomplete="off" value="${cur ? esc(formatScaled(BigInt(cur.value), 8, 2, 4).replace(/\./g, "")) : ""}">
    <p class="muted">Se usará en lugar de la automática hasta que toques "Auto".</p>`, (d) => {
    const r = parseRate(d.rate);
    if (r === null) return "Tasa inválida.";
    state.rates[key] = { value: r.toString(), updatedAt: Date.now(), fetchedAt: Date.now(), source: "Manual", manual: true };
  });
}

function categoriesDialog(type = "expense") {
  const dlg = $("#dlg");
  const paint = () => {
    const custom = state.settings.customCats[type] || [];
    const rows = catsFor(type).map((c) => {
      const isCustom = custom.includes(c);
      return `<div class="row legend"><span class="grow">${esc(c)}</span>${isCustom ? `<button type="button" class="link danger" data-del="${esc(c)}">Quitar</button>` : '<span class="muted">base</span>'}</div>`;
    }).join("");
    dlg.innerHTML = `<div class="seg"><button type="button" data-t="expense" aria-pressed="${type === "expense"}">Egresos</button><button type="button" data-t="income" aria-pressed="${type === "income"}">Ingresos</button></div>
      <div style="margin:12px 0;max-height:38vh;overflow:auto">${rows}</div>
      <form id="cat-form" class="row"><input id="cat-new" maxlength="30" placeholder="Nueva categoría" autocomplete="off"><button class="primary" type="submit">Agregar</button></form>
      <div class="err-text" id="dlg-err" role="alert"></div>
      <p class="muted">Quitar una categoría no borra los movimientos que ya la usan.</p>
      <div class="actions"><button type="button" id="cat-done" class="primary">Listo</button></div>`;
    dlg.querySelectorAll(".seg button").forEach((b) => (b.onclick = () => { type = b.dataset.t; paint(); }));
    dlg.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => {
      state.settings.customCats[type] = custom.filter((c) => c !== b.dataset.del);
      persist(); render(); paint();
    }));
    dlg.querySelector("#cat-form").onsubmit = (e) => {
      e.preventDefault();
      const name = dlg.querySelector("#cat-new").value.trim();
      if (!name) return;
      if (catsFor(type).some((c) => c.toLowerCase() === name.toLowerCase())) { dlg.querySelector("#dlg-err").textContent = "Esa categoría ya existe."; return; }
      state.settings.customCats[type] = [...custom, name];
      persist(); render(); paint();
      dlg.querySelector("#cat-new").focus();
    };
    dlg.querySelector("#cat-done").onclick = () => dlg.close();
  };
  paint();
  dlg.showModal();
}

function settingsDialog() {
  if (localStorage.getItem("vef.sync.link.v1") && (!sync || sync.locked)) {
    const restoring = !sync?.authReady;
    const dlg = dialog(`<h2>Datos protegidos</h2>
      <p class="muted">${restoring ? 'Recuperando tu sesión…' : 'Inicia sesión con la cuenta vinculada para volver a ver tus datos. Permanecen guardados en este dispositivo.'}</p>
      ${sync?.available && !restoring ? '<button type="button" id="s-login">Iniciar sesión</button>' : !sync?.available ? '<p>La configuración de nube no está disponible.</p>' : ''}`, () => {});
    dlg.dataset.syncGate = "1";
    dlg.querySelector('button[type="submit"]').hidden = true;
    dlg.querySelector("#s-login")?.addEventListener("click", () => signInDialog(false));
    return;
  }
  const dlg = dialog(`
    <h2>Cuenta y sincronización</h2>
    <p class="muted">${sync?.status || "Preparando sincronización"}${sync?.email ? ` · ${esc(sync.email)}` : ""}</p>
      <p class="err-text" id="s-sync-error" role="alert" hidden></p>
    ${sync?.available ? `<div class="actions sync-actions" style="margin-top:0">
      ${sync.signedIn ? `<button type="button" id="s-link" ${sync.linked ? "disabled" : ""}>Vincular este dispositivo</button><button type="button" id="s-verify">Ya verifiqué mi correo</button><button type="button" id="s-resend">Reenviar enlace</button><button type="button" id="s-out">Cerrar sesión</button>` :
      '<button type="button" id="s-login">Iniciar sesión</button><button type="button" id="s-register">Crear cuenta</button>'}
      ${sync.linked && sync.status.startsWith("Conflicto") ? '<button type="button" id="s-cloud">Usar versión de la nube</button>' : ""}
    </div>
    <p class="muted">Vincula primero el dispositivo que tiene tus registros. En el segundo, inicia sesión con la misma cuenta. Si ambos contienen registros, guarda un respaldo antes de combinarlos.</p>` :
      '<p class="muted">La sincronización aún no está configurada. Tus datos locales permanecen disponibles.</p>'}
    <label for="s-theme">Apariencia</label>
    <select id="s-theme" name="theme"><option value="system" ${(state.settings.theme || "system") === "system" ? "selected" : ""}>Según el teléfono</option><option value="light" ${state.settings.theme === "light" ? "selected" : ""}>Claro</option><option value="dark" ${state.settings.theme === "dark" ? "selected" : ""}>Oscuro</option></select>
    <label for="s-val">Valorar el balance con</label>
    <select id="s-val" name="valuation"><option value="bcv" ${state.settings.valuation === "bcv" ? "selected" : ""}>Tasa BCV</option><option value="binance" ${state.settings.valuation === "binance" ? "selected" : ""}>Tasa Binance</option></select>
    <h2>Tasa Binance</h2>
    <label for="s-adj">Ajuste sobre la tasa paralelo (Bs.)</label>
    <input id="s-adj" name="adjust" inputmode="decimal" autocomplete="off" placeholder="0" value="${esc(state.settings.parallelAdjust)}">
    <p class="muted">Se suma a la tasa de referencia para acercarla al precio que ves en Binance. Ej: 3</p>
    <h2>Respaldo</h2>
    <p class="muted">Tus datos se guardan en este dispositivo con doble copia interna. Último respaldo: ${state.settings.lastBackup ? ageText(state.settings.lastBackup) : "nunca"}. Guarda un respaldo fuera de la app para poder recuperarlos si borras sus datos.</p>
    <div class="actions" style="margin-top:0"><button type="button" id="s-exp">Exportar</button><button type="button" id="s-imp">Importar</button></div>
    <input type="file" id="s-file" accept="application/json" hidden>
    <p class="muted" style="margin-top:14px">Versión ${APP_VERSION}</p>`, (d) => {
    const raw = (d.adjust || "").trim();
    if (raw && parseDecimal(raw, 8) === null) return "El ajuste debe ser un número.";
    state.settings.valuation = d.valuation;
    state.settings.theme = d.theme;
    if (raw !== state.settings.parallelAdjust) { state.settings.parallelAdjust = raw; setTimeout(refreshRates, 0); }
  });
  dlg.querySelector("#s-exp").onclick = () => exportBackup().then((ok) => ok && render()).catch(() => { dlg.querySelector("#dlg-err").textContent = "No se pudo crear el respaldo."; });
  dlg.querySelector("#s-login")?.addEventListener("click", () => signInDialog(false));
  dlg.querySelector("#s-register")?.addEventListener("click", () => signInDialog(true));
  dlg.querySelector("#s-verify")?.addEventListener("click", async () => {
    try { await sync.verify(); dlg.close(); settingsDialog(); }
    catch (err) { dlg.querySelector("#dlg-err").textContent = err.message; }
  });
  dlg.querySelector("#s-resend")?.addEventListener("click", async () => {
    try { await sync.resendVerification(); dlg.querySelector("#dlg-err").textContent = "Revisa tu correo."; }
    catch (err) { dlg.querySelector("#dlg-err").textContent = err.message; }
  });
  dlg.querySelector("#s-link")?.addEventListener("click", async () => {
    const button = dlg.querySelector("#s-link");
    button.disabled = true;
    button.textContent = "Vinculando…";
    try {
      const hasLocalData = state.transactions.length || state.accounts.length || state.debts.length || state.goals.length;
      if (hasLocalData) {
        if (!(await exportBackup({ downloadOnly: true }))) return;
        if (!confirm("Se inició la descarga del respaldo. Comprueba que se guardó el archivo antes de vincular. ¿Continuar?")) return;
      }
      await sync.connect(hasLocalData);
      dlg.close(); render();
    }
    catch (err) {
      const message = dlg.querySelector("#s-sync-error");
      message.hidden = false;
      message.textContent = err.message || "No se pudo vincular.";
      dlg.querySelector(".dialog-content").scrollTop = 0;
    } finally {
      button.disabled = sync.linked;
      button.textContent = "Vincular este dispositivo";
    }
  });
  dlg.querySelector("#s-out")?.addEventListener("click", async () => {
    await sync.logout(); dlg.close(); render();
  });
  dlg.querySelector("#s-cloud")?.addEventListener("click", async () => {
    try {
      const ok = await exportBackup();
      if (!ok) return;
      if (!confirm("Se guardó una copia de este dispositivo. ¿Usar ahora la versión de la nube?")) return;
      await sync.resolveByCloud(); dlg.close(); render();
    } catch (err) { dlg.querySelector("#dlg-err").textContent = err.message || "No se pudo recuperar la nube."; }
  });
  const file = dlg.querySelector("#s-file");
  dlg.querySelector("#s-imp").onclick = () => file.click();
  file.onchange = async () => {
    try {
      await restoreBackup(await file.files[0].text());
    } catch (err) { dlg.querySelector("#dlg-err").textContent = err.message || "Archivo de respaldo inválido."; }
  };
}

function signInDialog(create) {
  $("#dlg").close();
  const dlg = dialog(`<h2>${create ? "Crear cuenta" : "Iniciar sesión"}</h2>
    <label for="auth-email">Correo electrónico</label><input id="auth-email" name="email" type="email" autocomplete="username" required>
    <label for="auth-password">Contraseña</label><input id="auth-password" name="password" type="password" autocomplete="${create ? "new-password" : "current-password"}" required minlength="${create ? 12 : 1}">
    <p class="muted">Usa la misma cuenta en tus dispositivos. La contraseña nunca se guarda en el código de la app.</p>`, async ({ email, password }) => {
    if (!email || !password) return "Escribe tu correo y contraseña.";
    await sync.login(email.trim(), password, create);
  });
  dlg.querySelector('button[type="submit"]').textContent = create ? "Crear cuenta" : "Entrar";
  if (!create) {
    const reset = document.createElement("button");
    reset.type = "button"; reset.className = "link"; reset.textContent = "Recuperar contraseña";
    reset.onclick = async () => {
      try {
        await sync.resetPassword(dlg.querySelector("#auth-email").value.trim());
        dlg.querySelector("#dlg-err").textContent = "Si el correo existe, recibirás un enlace para restablecer la contraseña.";
      } catch (err) { dlg.querySelector("#dlg-err").textContent = err.message; }
    };
    dlg.querySelector("#auth-password").after(reset);
  }
}

/* ---------- events ---------- */
document.addEventListener("click", (e) => {
  const receiptButton = e.target.closest("[data-view-receipt]");
  if (receiptButton) { void showReceipt(receiptButton.dataset.viewReceipt); return; }
  const tabBtn = e.target.closest("[data-tab]");
  if (tabBtn) { tab = tabBtn.dataset.tab; render(); return; }
  const df = e.target.closest("[data-debtf]");
  if (df) { debtFilter = df.dataset.debtf; render(); return; }
  const per = e.target.closest("[data-period]");
  if (per) { chartPeriod = per.dataset.period; render(); return; }
  const src = e.target.closest("[data-src]");
  if (src) { convertForm.source = src.dataset.src; render(); return; }
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const { act, key, id } = b.dataset;
  if (act === "theme") {
    const dark = document.documentElement.dataset.theme === "dark";
    state.settings.theme = dark ? "light" : "dark";
    persist(); render(); return;
  }
  if (act === "refresh") refreshRates();
  else if (act === "manual") manualRateDialog(key);
  else if (act === "auto") { delete state.rates[key]; persist(); refreshRates(); }
  else if (act === "add-tx") addTxDialog();
  else if (act === "edit-tx") {
    const linkedAccount = state.accounts.find((a) => a.history.some((h) => h.txId === id));
    const linkedMove = linkedAccount?.history.find((h) => h.txId === id);
    if (linkedMove) accountMoveDialog(linkedAccount.id, linkedMove);
    else addTxDialog(state.transactions.find((t) => t.id === id));
  }
  else if (act === "del-tx") {
    const tx = state.transactions.find((t) => t.id === id);
    if (tx && confirm("¿Borrar este movimiento del Registro? El movimiento de la cuenta, si existe, se conservará.")) {
      state.transactions = state.transactions.filter((t) => t.id !== id);
      for (const a of state.accounts) for (const h of a.history) if (h.txId === id) h.txId = null;
      persist(); render(); void pruneReceipt(tx.receiptId);
    }
  }
  else if (act === "view-receipt") void showReceipt(b.dataset.rid);
  else if (act === "add-account") accountDialog();
  else if (act === "export-accounts") chooseAccountsDialog();
  else if (act === "edit-account") accountDialog(state.accounts.find((x) => x.id === id));
  else if (act === "set-balance") balanceDialog(id);
  else if (act === "acc-move") accountMoveDialog(id);
  else if (act === "edit-acc-move") {
    const a = state.accounts.find((x) => x.id === id);
    const h = a?.history.find((x) => x.id === b.dataset.mid);
    if (h) accountMoveDialog(id, h);
  }
  else if (act === "del-acc-move") {
    const a = state.accounts.find((x) => x.id === id);
    const h = a?.history.find((x) => x.id === b.dataset.mid);
    if (h && confirm("¿Quitar este movimiento? El saldo de la cuenta se corrige" + (h.txId ? " y también se quita el de Movimientos." : "."))) {
      const back = applyAccountMove(a.balanceMinor, h.kind === "in" ? "out" : "in", h.amountMinor);
      if (back === null) { alert("No se puede quitar: el saldo quedaría negativo."); return; }
      a.balanceMinor = back.toString(); a.updatedAt = Date.now();
      a.history = a.history.filter((x) => x.id !== h.id);
      if (h.txId) state.transactions = state.transactions.filter((t) => t.id !== h.txId);
      persist(); render(); void pruneReceipt(h.receiptId);
    }
  }
  else if (act === "del-account") {
    if (confirm("¿Eliminar esta cuenta? Tus movimientos y deudas no se modifican.")) {
      const receipts = state.accounts.find((a) => a.id === id)?.history.map((h) => h.receiptId) || [];
      state.accounts = state.accounts.filter((x) => x.id !== id); persist(); render();
      receipts.forEach((rid) => void pruneReceipt(rid));
    }
  }
  else if (act === "add-debt") debtDialog();
  else if (act === "edit-debt") debtDialog(state.debts.find((x) => x.id === id));
  else if (act === "pay-debt") payDebtDialog(id);
  else if (act === "del-debt") {
    const d = state.debts.find((x) => x.id === id);
    if (d && confirm("¿Eliminar esta deuda y sus abonos? Los movimientos ya registrados se conservan.")) { state.debts = state.debts.filter((x) => x.id !== id); persist(); render(); }
  }
  else if (act === "toggle-list") { const k = b.dataset.key; if (expandedLists.has(k)) expandedLists.delete(k); else expandedLists.add(k); render(); }
  else if (act === "del-pay") {
    const d = state.debts.find((x) => x.id === id);
    const pay = d?.payments.find((x) => x.id === b.dataset.pid);
    if (pay && confirm("¿Quitar este abono?" + (pay.txId ? " También se quitará el movimiento que creó." : ""))) {
      const receiptId = state.transactions.find((t) => t.id === pay.txId)?.receiptId;
      d.payments = d.payments.filter((x) => x.id !== pay.id);
      if (pay.txId) state.transactions = state.transactions.filter((t) => t.id !== pay.txId);
      persist(); render(); void pruneReceipt(receiptId);
    }
  }
  else if (act === "add-goal") addGoalDialog();
  else if (act === "contribute") contributeDialog(id);
  else if (act === "del-goal") { if (confirm("¿Eliminar esta meta y sus aportes?")) { state.goals = state.goals.filter((g) => g.id !== id); persist(); render(); } }
  else if (act === "swap") { [convertForm.from, convertForm.to] = [convertForm.to, convertForm.from]; render(); }
  else if (act === "settings") settingsDialog();
  else if (act === "cats") categoriesDialog();
  else if (act === "backup") exportBackup().then((ok) => ok && render()).catch(() => alert("No se pudo crear el respaldo."));
});

matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => { if ((state.settings.theme || "system") === "system") applyTheme(); });

document.addEventListener("input", (e) => {
  const t = e.target;
  if (tab !== "convert") return;
  if (t.id === "cv-amount") convertForm.amount = t.value;
  else if (t.id === "cv-custom") convertForm.custom = t.value;
  else return;
  $("#cv-out").innerHTML = conversionOutput(convertForm); // live update without losing focus
  $("#cv-cmp").innerHTML = comparison(convertForm);
});

document.addEventListener("change", (e) => {
  if (e.target.id === "cv-from") { convertForm.from = e.target.value; render(); }
  else if (e.target.id === "cv-to") { convertForm.to = e.target.value; render(); }
});

setInterval(() => { if (document.visibilityState === "visible") refreshRates(); }, REFRESH_MS);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refreshRates(); });
window.addEventListener("online", refreshRates);
window.addEventListener("offline", renderStatus);

if ("serviceWorker" in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then((reg) => {
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); });
  }).catch(() => {});
  // a new version took over: reload once so the user sees it without reopening the app twice
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController && !reloaded) { reloaded = true; location.reload(); }
  });
}
render();
refreshRates();

// Ask the browser not to evict our storage, and restore from the IndexedDB copy
// if localStorage was wiped while the app still has its second copy.
navigator.storage?.persist?.().catch(() => {});
idbLoad().then((saved) => {
  if (!saved) return;
  const hasData = saved.transactions.length || saved.goals.length || saved.debts.length || saved.accounts.length;
  // localStorage wiped -> restore; both present -> keep whichever copy is newer
  if (hadLocal ? (saved.rev || 0) > (state.rev || 0) : hasData) { state = saved; save(state); render(); }
}).finally(() => {
  sync = createSync({
    getState: () => state,
    replaceState: async (data) => {
      state = normalize({ ...state, ...data, settings: { ...state.settings, ...data.settings },
        rates: { ...Object.fromEntries(Object.entries(state.rates).filter(([, r]) => !r?.manual)), ...data.rates } });
      save(state); render();
    },
    getReceipt, putReceipt, onStatus: () => {
      render();
      const dlg = $("#dlg");
      if (dlg.open && dlg.dataset.syncGate === "1" && sync?.authReady) {
        dlg.close();
        settingsDialog();
      }
    },
  });
  render();
});
