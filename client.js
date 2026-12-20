import { badge, bytes, emptyState, esc, fmtDateTime, fmtTime, icon, openModal, PRINT_STATUS, printStatusBadge, timeAgo, toast, withBusy } from "/js/ui.js";
import { pageHeader } from "/js/views/shared.js";
import { ModelViewer, loadModel } from "/js/stl.js";
import { PRINT_FAILURE_CATEGORIES, PRINT_FAILURE_LABELS } from "/shared/domain.js";

let hostApi = null;
const PLUGIN_PAGE = "/plugins/3d-print";

function ensureStyles(host) {
  if (typeof document === "undefined" || document.querySelector('link[data-plugin-style="3d-print"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = host.assetUrl("print.css");
  link.dataset.pluginStyle = "3d-print";
  document.head.appendChild(link);
}

function proxyPath(path) {
  const value = String(path || "");
  if (!/^\/api\/(prints|printers|filaments)(?=$|\/|\?)/.test(value)) throw new Error("Unerlaubter API-Pfad für 3D-Druck.");
  return "/proxy" + value.slice(4);
}

function proxyFileUrl(path) {
  const value = String(path || "");
  if (!value) return value;
  return `/api/plugins/3d-print${proxyPath(value)}`;
}

const api = {
  get: (path, params, opts) => hostApi.api.get(proxyPath(path), params, opts),
  post: (path, body, opts) => hostApi.api.post(proxyPath(path), body, opts),
  patch: (path, body, opts) => hostApi.api.patch(proxyPath(path), body, opts),
  put: (path, body, opts) => hostApi.api.put(proxyPath(path), body, opts),
  del: (path, body, opts) => hostApi.api.del(proxyPath(path), body, opts),
  upload: (path, formData, opts) => hostApi.api.upload(proxyPath(path), formData, opts)
};

var formatBytes = (n) => bytes(n);
const FAILURE_LABELS = PRINT_FAILURE_LABELS || {};
const EVENT_STATUS_LABELS = { paused: "Pausiert", picked_up: "Abgeholt", printing: "Druckt", completed: "Abgeschlossen", failed: "Fehlgeschlagen", approved: "Genehmigt", queued: "In Warteschlange", rejected: "Abgelehnt", started: "Gestartet" };
const TX_LABELS = { print: "Druck", failed_print: "Fehldruck", refill: "Nachgefüllt" };
function eventStatusLabel(status) {
  return PRINT_STATUS[status]?.[0] || EVENT_STATUS_LABELS[status] || status;
}
function progressBar(job) {
  const pct = Math.max(0, Math.min(100, job.status === "completed" ? 100 : job.progress || 0));
  return `<div class="progress"><div class="progress-bar" style="width:${pct}%"></div></div>
    <div class="row between mt-1"><span class="faint tiny">${job.current_layer ?? 0}/${job.total_layers || "?"} Schichten</span><span class="faint tiny">${Math.round(pct)}%</span></div>`;
}
function swatch(color) {
  return `<span class="swatch" style="background:${esc(color || "#666")}"></span>`;
}
function parseBed(value) {
  const match = String(value || "").match(/(\d+(?:[.,]\d+)?)\s*(?:mm)?\s*[x×*]\s*(\d+(?:[.,]\d+)?)\s*(?:mm)?\s*[x×*]\s*(\d+(?:[.,]\d+)?)/i);
  if (!match) return { x: 250, y: 210, z: 210 };
  const num = (v) => Number(String(v).replace(",", "."));
  return { x: num(match[1]), y: num(match[2]), z: num(match[3]) };
}
function fitsBed(dims, bedText) {
  if (!dims) return true;
  const bed = parseBed(bedText);
  const model = [Number(dims.x) || 0, Number(dims.y) || 0].sort((a, b) => a - b);
  const build = [bed.x, bed.y].sort((a, b) => a - b);
  return model[0] <= build[0] + 0.5 && model[1] <= build[1] + 0.5 && (Number(dims.z) || 0) <= bed.z + 0.5;
}
function printerMeter(label, used, limit, due) {
  const pct = Math.max(0, Math.min(100, limit > 0 ? (used / limit) * 100 : 0));
  return `<div class="mt-2"><div class="row between"><span class="faint tiny">${esc(label)}</span><span class="tiny ${due ? "warn-text" : "muted"}">${Math.round(used * 10) / 10} / ${limit} h</span></div>
    <div class="progress progress--thin mt-1"><div class="progress-bar ${due ? "progress-bar--warn" : ""}" style="width:${pct}%"></div></div></div>`;
}
function openUpload(filaments, ctx) {
  openModal({
    title: "Neue 3D-Druck-Anfrage",
    size: "wide",
    body: `<form id="print-form" class="form-grid">
      <div class="field span-all"><label>Modelldatei *</label><input class="input" type="file" id="print-file" accept=".stl,.obj,.3mf,.gcode" required />
        <div class="hint">STL, OBJ, 3MF oder G-code. Die Datei wird beim Hochladen geprüft (Geometrie, Größe, Dreiecke), bevor sie in die Warteschlange kommt.</div></div>
      <div class="field span-2"><label>Titel *</label><input class="input" id="print-title" placeholder="z. B. Mikroskophalter für Biologie" /></div>
      <div class="field"><label>Filament</label><select class="select" id="print-material">${filaments.map((f) => `<option value="${esc(f.id)}">${esc(f.name)} · ${Math.round(f.remaining_g)} g übrig</option>`).join("")}</select></div>
      <div class="field"><label>Anzahl</label><input class="input" type="number" id="print-copies" min="1" max="10" value="1" /></div>
      <div class="field"><label>Schichthöhe (mm)</label><select class="select" id="print-layer"><option value="0.12">0,12 · fein</option><option value="0.2" selected>0,20 · Standard</option><option value="0.28">0,28 · schnell</option></select></div>
      <div class="field"><label>Füllgrad (%)</label><input class="input" type="number" id="print-infill" min="0" max="100" value="20" /></div>
      <div class="field"><label>Geschätztes Material (g, optional)</label><input class="input" type="number" id="print-grams" min="1" placeholder="automatisch schätzen" />
        <div class="hint">Leer lassen: Schätzung aus Modellgröße, Füllgrad und Anzahl. Der Slicer-Wert bleibt maßgeblich.</div></div>
      <div class="field"><label>Notizen für das Druckteam</label><input class="input" id="print-notes" placeholder="Stützen, Ausrichtung, Farbwünsche …" /></div>
    </form>`,
    footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--primary" id="print-submit">${icon("upload", 16)} Hochladen & prüfen</button>`,
    onMount: (modal, close) => {
      const fileInput = modal.querySelector("#print-file");
      fileInput.addEventListener("change", () => {
        const file = fileInput.files?.[0];
        if (file && !modal.querySelector("#print-title").value) {
          modal.querySelector("#print-title").value = file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ");
        }
      });
      modal.querySelector("#print-submit").addEventListener("click", async (event) => {
        const file = fileInput.files?.[0];
        if (!file) {
          toast("Bitte zuerst eine Modelldatei auswählen.", "warn");
          return;
        }
        const form = new FormData;
        form.append("file", file);
        form.append("title", modal.querySelector("#print-title").value.trim() || file.name.replace(/\.[^.]+$/, ""));
        form.append("material_id", modal.querySelector("#print-material").value);
        form.append("copies", modal.querySelector("#print-copies").value);
        form.append("layer_height", modal.querySelector("#print-layer").value);
        form.append("infill", modal.querySelector("#print-infill").value);
        const gramsValue = modal.querySelector("#print-grams").value.trim();
        if (gramsValue)
          form.append("grams", gramsValue);
        form.append("notes", modal.querySelector("#print-notes").value.trim());
        const button = event.currentTarget;
        await withBusy(button, async () => {
          button.textContent = "Prüfung läuft…";
          try {
            const result = await api.upload("/api/prints", form);
            const estimate = result.validation?.estimate;
            toast(`Druckauftrag ${result.code} eingereicht${estimate ? ` · Schätzung ${Math.round(estimate.grams)} g / ${estimate.minutes} Min.` : ""}`);
            if (result.validation?.any_printer_fits === false) {
              toast("Achtung: Das Modell passt auf keinen konfigurierten Drucker. Bitte Bauraum prüfen.", "warn");
            }
            close();
            location.hash = `#${PLUGIN_PAGE}/${result.id}`;
          } catch (err) {
            toast(err.message, "error");
          } finally {
            button.innerHTML = `${icon("upload", 16)} Hochladen & prüfen`;
          }
        });
      });
    }
  });
}
async function loadJobs(ctx) {
  const tab = ctx.query.get("tab") || "jobs";
  const data = await api.get("/api/prints", { status: ctx.query.get("status") || undefined });
  let stats = null;
  try {
    stats = await api.get("/api/prints/stats/summary");
  } catch {
    stats = null;
  }
  return { ...data, stats, tab, status: ctx.query.get("status") || "" };
}
const printListView = {
  permission: "prints.request",
  title: "3D-Druck",
  refreshOn: ["prints"],
  async load(ctx) {
    return loadJobs(ctx);
  },
  render(data, ctx) {
    const counts = Object.fromEntries((data.counts || []).map((c) => [c.status, c.c]));
    const canConfigure = ctx.has("prints.configure");
    const canManageJobs = Boolean(data.can_manage || ctx.has("prints.manage"));
    const tab = data.tab;
    const jobs = data.jobs || [];
    const filtered = data.status ? jobs.filter((j) => j.status === data.status) : jobs.filter((j) => !["rejected"].includes(j.status));
    const jobsHtml = `<div class="card">
      <div class="card-head">${icon("printer", 17)}<h3>Druckwarteschlange</h3>${data.pickup_ready ? `<span class="badge badge--ok">${data.pickup_ready} abholbereit</span>` : ""}<span class="grow"></span>
        <a class="chip chip--button ${!data.status ? "chip--active" : ""}" href="#/plugins/3d-print">Alle</a>
        ${["queued", "approved", "printing", "completed", "failed"].map((status) => `<a class="chip chip--button ${data.status === status ? "chip--active" : ""}" href="#/plugins/3d-print?status=${status}">${esc(PRINT_STATUS[status]?.[0] || status)} <b>${counts[status] || 0}</b></a>`).join("")}
      </div>
      <div class="card-body card-body--flush">
        ${filtered.length ? `<div class="list" id="print-job-list">${filtered.map((job) => {
          const draggable = canManageJobs && ["queued", "approved"].includes(job.status);
          return `<div class="list-item list-item--link" data-href="#/plugins/3d-print/${esc(job.id)}" data-print-id="${esc(job.id)}" data-print-status="${esc(job.status)}" ${draggable ? `draggable="true" data-print-drag style="cursor:grab"` : ""}>
                  <div class="list-dot" style="color:${esc(job.color_hex || "#5be3a6")}">${icon("layers", 20)}</div>
                  <div class="list-main">
                    <div class="list-title">${esc(job.title)} ${job.copies > 1 ? `<span class="chip">×${job.copies}</span>` : ""}${job.pickup_ready ? ` <span class="badge badge--ok">Abholbereit</span>` : ""}${job.picked_up ? ` <span class="badge badge--neutral">Abgeholt</span>` : ""}</div>
                    <div class="list-sub">${esc(job.code)} · ${esc(job.teacher_name || "")} · ${esc(job.material_name || "kein Filament")} · ${job.actual_grams != null ? `${Math.round(job.actual_grams)} g verbraucht` : `ca. ${Math.round(job.grams || 0)} g`}${job.printer_name ? ` · ${esc(job.printer_name)}` : ""}</div>
                    ${job.status === "paused" && job.pause_reason ? `<div class="list-sub warn-text">Pausiert: ${esc(job.pause_reason)}</div>` : ""}
                    ${job.status === "failed" && job.failure_category ? `<div class="list-sub danger-text">${esc(FAILURE_LABELS[job.failure_category] || job.failure_category)}</div>` : ""}
                    ${job.pickup_ready && job.pickup_code ? `<div class="list-sub"><b>Abholcode ${esc(job.pickup_code)}</b>${job.pickup_location ? ` · ${esc(job.pickup_location)}` : ""}</div>` : ""}
                    ${["printing", "paused", "approved", "queued"].includes(job.status) ? `<div class="mt-1" style="max-width:420px">${progressBar(job)}</div>` : ""}
                  </div>
                  <div class="list-side" style="text-align:right">
                    ${printStatusBadge(job.status)}
                    ${job.queue_position ? `<div class="faint tiny mt-1">Warteschlange #${job.queue_position}</div>` : ""}
                    ${job.eta_at && job.status === "printing" ? `<div class="faint tiny">Voraussichtlich ${esc(fmtTime(job.eta_at))}</div>` : ""}
                    ${draggable ? `<div class="faint tiny mt-1">${icon("list", 12)} ziehen · Alt+↑/↓</div>` : ""}
                  </div>
                </div>`;
        }).join("")}</div>` : emptyState({ iconName: "printer", title: "Keine Druckaufträge", text: "Laden Sie ein Modell hoch; das Druckteam prüft es anschließend.", action: `<button class="btn btn--soft btn--sm" data-open-upload>${icon("upload", 14)} Neuen Druck starten</button>` })}
      </div>
    </div>`;
    const transactions = data.filament_transactions || [];
    const transactionsHtml = `<div class="card"><div class="card-head">${icon("history", 17)}<h3>Verbrauchsverlauf</h3><span class="grow"></span><span class="faint tiny">Buchungen aus abgeschlossenen, fehlgeschlagenen und nachgefüllten Rollen</span></div>
      <div class="card-body card-body--flush">${transactions.length ? `<div class="table-wrap"><table class="table">
        <thead><tr><th>Wann</th><th>Filament</th><th>Auftrag / Notiz</th><th>Art</th><th class="num">Menge</th></tr></thead>
        <tbody>${transactions.map((tx) => `<tr>
          <td class="cell-sub">${esc(fmtDateTime(tx.created_at))}</td>
          <td><div class="row" style="gap:8px">${swatch(tx.color_hex)}<span>${esc(tx.filament_name || "—")}</span></div></td>
          <td class="cell-sub">${esc(tx.job_code || tx.note || "—")}</td>
          <td><span class="chip">${esc(TX_LABELS[tx.kind] || tx.kind)}</span></td>
          <td class="num ${tx.kind === "refill" ? "ok-text" : "muted"}">${tx.kind === "refill" ? "+" : "−"}${Math.round(tx.grams)} g</td></tr>`).join("")}</tbody></table></div>` : emptyState({ iconName: "layers", title: "Noch keine Buchungen", text: "Beim Abschluss eines Drucks wird der gemeldete Verbrauch automatisch vom Bestand abgezogen." })}</div></div>`;
    const filamentsHtml = `<div class="card"><div class="card-head">${icon("layers", 17)}<h3>Filamentbestand</h3><span class="grow"></span>
        ${canConfigure ? `<button class="btn btn--sm btn--primary" id="add-filament">${icon("plus", 14)} Rolle hinzufügen</button>` : ""}</div>
      <div class="card-body card-body--flush"><div class="table-wrap"><table class="table">
        <thead><tr><th>Farbe</th><th>Material</th><th class="num">Bestand</th><th>Füllstand</th><th class="num">Warnschwelle</th><th>Preis</th><th></th></tr></thead>
        <tbody>${(data.filaments || []).map((f) => {
      const pct = Math.max(0, Math.min(100, f.remaining_g / (f.spool_g || 1000) * 100));
      return `<tr><td><div class="row" style="gap:8px">${swatch(f.color_hex)}<b>${esc(f.color)}</b></div></td>
            <td>${esc(f.material)}</td><td class="num">${Math.round(f.remaining_g)} / ${f.spool_g} g</td>
            <td style="min-width:140px"><div class="progress progress--thin"><div class="progress-bar ${f.remaining_g <= f.low_g ? "progress-bar--warn" : ""}" style="width:${pct}%"></div></div>
              ${f.remaining_g <= f.low_g ? `<span class="danger-text tiny">nachbestellen</span>` : ""}</td>
            <td class="num">${f.low_g} g</td><td class="num">${f.price_cents ? (f.price_cents / 100).toFixed(2) + " €" : "—"}</td>
            <td class="right">${canConfigure ? `<button class="btn btn--sm btn--ghost" data-refill="${esc(f.id)}" data-name="${esc(f.name)}">Auffüllen</button>` : ""}</td></tr>`;
    }).join("") || `<tr><td colspan="7"><div class="empty" style="padding:26px"><p class="faint">Keine Filamentrollen konfiguriert.</p></div></td></tr>`}</tbody></table></div></div></div>${transactionsHtml}`;
    const printersHtml = `<div class="grid grid--3">${(data.printers || []).map((printer) => {
      const bed = printer.bed_volume || parseBed(printer.bed);
      const maintLimit = Number(printer.maintenance_interval_hours) || 200;
      const cleanLimit = Number(printer.cleaning_interval_hours) || 50;
      return `<div class="card">
        <div class="card-head">${icon("printer", 17)}<h3>${esc(printer.name)}</h3><span class="grow"></span>${printer.maintenance_due ? badge("Wartung fällig", "warn") : ""}${printer.cleaning_due ? badge("Reinigung fällig", "info") : ""}${badge({ idle: "Bereit", printing: "Druckt", error: "Fehler", offline: "Offline", maintenance: "Wartung" }[printer.status] || printer.status, printer.status === "printing" ? "info" : printer.status === "error" || printer.status === "offline" ? "crit" : "ok")}</div>
        <div class="card-body">
          <div class="row between"><span class="faint small">Modell</span><span class="small">${esc(printer.model || "—")}</span></div>
          <div class="row between mt-1"><span class="faint small">Bauraum</span><span class="small">${bed.x}×${bed.y}×${bed.z} mm</span></div>
          <div class="row between mt-1"><span class="faint small">Betriebsstunden</span><span class="small">${Math.round(printer.hours || 0)} h</span></div>
          <div class="row between mt-1"><span class="faint small">Letztes Lebenszeichen</span><span class="small">${printer.last_seen_at ? esc(timeAgo(printer.last_seen_at)) : "nie"}</span></div>
          ${printerMeter("Seit Wartung", Number(printer.hours_since_maintenance) || 0, maintLimit, Boolean(printer.maintenance_due))}
          ${printerMeter("Seit Reinigung", Number(printer.hours_since_cleaning) || 0, cleanLimit, Boolean(printer.cleaning_due))}
          <div class="faint tiny mt-1">${printer.last_maintenance_at ? `Letzte Wartung ${esc(fmtDateTime(printer.last_maintenance_at))}` : "Noch keine Wartung erfasst"}${printer.nozzle_changed_at ? ` · Düse ${esc(fmtDateTime(printer.nozzle_changed_at))}` : ""}</div>
          ${printer.job_id ? `<div class="divider"></div><a class="card-link" href="#/plugins/3d-print/${esc(printer.job_id)}">${icon("layers", 13)} ${esc(printer.job_title || printer.job_code || "aktueller Auftrag")} · ${Math.round(printer.job_progress || 0)}%</a>` : ""}
          ${canConfigure ? `<div class="divider"></div><div class="row row--wrap" style="gap:6px"><button class="btn btn--sm btn--soft" data-printer-maintenance="${esc(printer.id)}" data-name="${esc(printer.name)}">${icon("wrench", 13)} Wartung erfassen</button><button class="btn btn--sm btn--soft" data-printer-token="${esc(printer.id)}" data-name="${esc(printer.name)}">${icon("key", 13)} Heartbeat-Token</button></div>` : ""}
        </div></div>`;
    }).join("") || emptyState({ iconName: "printer", title: "Keine Drucker", text: "Fügen Sie einen Drucker hinzu, um die Produktionswarteschlange zu starten.", action: canConfigure ? `<button class="btn btn--soft btn--sm" id="add-printer-empty">${icon("plus", 14)} Drucker hinzufügen</button>` : "" })}
      </div>
      ${canConfigure ? `<div class="right"><button class="btn btn--primary" id="add-printer">${icon("plus", 15)} Drucker hinzufügen</button></div>` : ""}
      <div class="note">${icon("info", 15)}<div><b>Druckerintegration:</b> Drucker können ihren Fortschritt an <code>/api/printer/heartbeat</code> mit dem Header <code>x-printer-token</code> und einem JSON-Body wie <code>{ "progress": 42, "layer": 120, "total_layers": 300 }</code> melden. Das Token wird pro Drucker erzeugt. Wartungs- und Reinigungszähler nutzen die Betriebsstunden seit dem letzten Eintrag.</div></div>`;
    const stats = data.stats || null;
    const failureReasons = stats?.failure_reasons || [];
    const maxReason = Math.max(1, ...failureReasons.map((entry) => Number(entry.count) || 0));
    const analysisHtml = stats ? `<div class="widgets">
        <div class="card stat stat--ok w-3"><div class="stat-label">Abgeschlossen</div><div class="stat-value">${stats.completed || 0}</div><div class="stat-foot">in den letzten 30 Tagen</div></div>
        <div class="card stat ${stats.failed ? "stat--warn" : ""} w-3"><div class="stat-label">Fehlgeschlagen</div><div class="stat-value">${stats.failed || 0}</div><div class="stat-foot">${Math.round(stats.failed_grams || 0)} g verworfen</div></div>
        <div class="card stat w-3"><div class="stat-label">Erfolgsquote</div><div class="stat-value">${stats.success_rate == null ? "—" : `${stats.success_rate}%`}</div><div class="stat-foot">abgeschlossen statt fehlgeschlagen</div></div>
        <div class="card stat w-3"><div class="stat-label">Verbrauch</div><div class="stat-value">${Math.round(stats.grams || 0)}<small> g</small></div><div class="stat-foot">${stats.avg_minutes ? `Ø ${stats.avg_minutes} Min. pro Druck` : "keine Laufzeitdaten"}</div></div>
      </div>
      <div class="grid grid--2">
        <div class="card"><div class="card-head">${icon("alert", 17)}<h3>Fehlerursachen</h3><span class="grow"></span><span class="faint tiny">${stats.failed || 0} Fehldrucke</span></div>
          <div class="card-body">${failureReasons.length ? failureReasons.map((entry) => `<div class="mt-2"><div class="row between"><span class="small">${esc(entry.label)}</span><b class="small">${entry.count}</b></div><div class="progress progress--thin mt-1"><div class="progress-bar progress-bar--warn" style="width:${Math.round(((Number(entry.count) || 0) / maxReason) * 100)}%"></div></div></div>`).join("") : emptyState({ iconName: "check", title: "Keine Fehldrucke", text: "In den letzten 30 Tagen wurde kein Fehler gemeldet." })}</div></div>
        <div class="card"><div class="card-head">${icon("printer", 17)}<h3>Druckerqualität</h3></div>
          <div class="card-body card-body--flush">${(stats.by_printer || []).length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Drucker</th><th class="num">Fertig</th><th class="num">Fehler</th><th class="num">Quote</th></tr></thead><tbody>${stats.by_printer.map((printer) => `<tr><td>${esc(printer.name)}</td><td class="num">${printer.completed || 0}</td><td class="num ${printer.failed ? "danger-text" : ""}">${printer.failed || 0}</td><td class="num">${printer.success_rate == null ? "—" : `${printer.success_rate}%`}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty" style="padding:24px"><p class="faint">Noch keine Druckerdaten.</p></div>`}</div></div>
      </div>
      <div class="card"><div class="card-head">${icon("layers", 17)}<h3>Filamentauswertung</h3></div>
        <div class="card-body card-body--flush">${(stats.materials || []).length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Filament</th><th class="num">Aufträge</th><th class="num">Fertig</th><th class="num">Fehler</th><th class="num">Verbrauch</th></tr></thead><tbody>${stats.materials.map((material) => `<tr><td><div class="row" style="gap:8px">${swatch(material.color_hex)}<span>${esc(material.name)}</span></div></td><td class="num">${material.jobs || 0}</td><td class="num">${material.completed || 0}</td><td class="num ${material.failed ? "danger-text" : ""}">${material.failed || 0}</td><td class="num">${Math.round(material.grams || 0)} g</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty" style="padding:24px"><p class="faint">Noch keine Filamentdaten.</p></div>`}</div></div>` : emptyState({ iconName: "chart", title: "Keine Auswertung verfügbar", text: "Sobald Druckaufträge abgeschlossen oder fehlgeschlagen sind, erscheinen hier Quoten und Ursachen.", action: `<button class="btn btn--soft btn--sm" data-retry-stats>${icon("refresh", 14)} Erneut laden</button>` });
    const helpHtml = `<div class="grid grid--2">
      <div class="card"><div class="card-head">${icon("book", 17)}<h3>Slicer-Schnellstart</h3></div><div class="card-body prose">
        <p><b>1. Exportieren.</b> Exportieren Sie in Fusion 360, PrusaSlicer oder Bambu Studio als <code>.stl</code>, <code>.obj</code> oder <code>.3mf</code>. Das Modell darf in keiner Richtung 500 mm überschreiten.</p>
        <p><b>2. Ausrichten.</b> Legen Sie flache Flächen auf das Bett; Stützen nur wo nötig. 0,2 mm Schichthöhe ist ein guter Standard.</p>
        <p><b>3. Material schätzen.</b> Der Slicer zeigt das Filamentgewicht – tragen Sie es ein, damit die Warteschlange den Bestand prüfen kann.</p>
        <p><b>4. Hochladen.</b> Hängen Sie die Datei an, wählen Sie ein Filament und senden Sie den Auftrag ab. Sie werden benachrichtigt, wenn der Druck startet und wenn er fertig ist.</p>
        <p><b>Druck fehlgeschlagen?</b> Öffnen Sie den Auftrag und nutzen Sie „Fehler melden“, damit das Team Drucker oder Material anpassen kann.</p>
      </div></div>
      <div class="card"><div class="card-head">${icon("star", 17)}<h3>Gut zu wissen</h3></div><div class="card-body prose">
        <p>Druckaufträge werden vom TEC-Team geprüft. Große Aufträge können auf mehrere Druckplatten aufgeteilt werden.</p>
        <p>Es können nur von der Administration definierte Filamente ausgewählt werden – so bleiben Bestand und Farben verlässlich.</p>
        <p>Jeder Auftrag führt ein vollständiges Ereignisprotokoll: Prüfung, Freigabe, Start, Schichtfortschritt, Fehler und Abschluss.</p>
        <p><a href="#/kb?category=3D-Druck">Durchsuchen Sie die 3D-Druck-Wissensdatenbank</a> für Materialhinweise und Fehlersuche.</p>
      </div></div>
    </div>`;
    return `<div class="page">
      ${pageHeader({
      title: "3D-Druck",
      sub: "Druckaufträge hochladen, prüfen und vom Auftrag bis zum fertigen Teil verfolgen.",
      actions: `<a class="btn" href="#/kb?category=3D%20printing">${icon("book", 16)} Anleitungen</a><button class="btn btn--primary" id="new-print">${icon("upload", 16)} Neuer Druck</button>`
    })}
      <div class="tabs">${[["jobs", "Druckaufträge", "printer"], ["filament", "Filament", "layers"], ["printers", "Drucker", "cpu"], ["analysis", "Auswertung", "chart"], ["help", "Hilfe & FAQ", "book"]].map(([key, label, iconName]) => `<a class="tab ${tab === key ? "active" : ""}" href="#/plugins/3d-print?tab=${key}">${icon(iconName, 15)} ${label}${key === "jobs" && counts.printing ? `<span class="count">${counts.printing}</span>` : ""}</a>`).join("")}</div>
      ${tab === "jobs" ? jobsHtml : tab === "filament" ? filamentsHtml : tab === "printers" ? printersHtml : tab === "analysis" ? analysisHtml : helpHtml}
    </div>`;
  },
  mount(root, data, ctx) {
    const canConfigure = ctx.has("prints.configure");
    const canManageJobs = Boolean(data.can_manage || ctx.has("prints.manage"));
    root.querySelector("#new-print")?.addEventListener("click", () => openUpload(data.filaments || [], ctx));
    root.querySelector("[data-open-upload]")?.addEventListener("click", () => openUpload(data.filaments || [], ctx));
    root.querySelector("[data-retry-stats]")?.addEventListener("click", () => ctx.refresh());
    if (canManageJobs) {
      const list = root.querySelector("#print-job-list");
      const cards = [...(list?.querySelectorAll("[data-print-drag]") || [])];
      let dragged = null;
      const saveOrder = async () => {
        const ids = [...(list?.querySelectorAll("[data-print-drag]") || [])]
          .map((entry) => entry.getAttribute("data-print-id"))
          .filter(Boolean);
        if (!ids.length) return;
        try {
          await api.post("/api/prints/reorder", { ids });
          toast("Warteschlange sortiert");
          ctx.refresh();
        } catch (err) {
          toast(err.message, "error");
          ctx.refresh();
        }
      };
      cards.forEach((card) => {
        card.setAttribute("aria-label", `${card.querySelector(".list-title")?.textContent?.trim() || "Druckauftrag"} – mit Alt und Pfeil hoch oder runter verschieben`);
        card.addEventListener("keydown", (event) => {
          if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
          if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea")) return;
          const sibling = event.key === "ArrowUp" ? card.previousElementSibling : card.nextElementSibling;
          if (!sibling || !sibling.matches("[data-print-drag]")) return;
          event.preventDefault();
          event.stopPropagation();
          list.insertBefore(card, event.key === "ArrowUp" ? sibling : sibling.nextSibling);
          card.focus();
          void saveOrder();
        });
        card.addEventListener("dragstart", (event) => {
          dragged = card;
          card.style.opacity = "0.5";
          event.dataTransfer?.setData("text/plain", card.getAttribute("data-print-id") || "");
          if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        });
        card.addEventListener("dragend", async () => {
          card.style.opacity = "";
          dragged = null;
          await saveOrder();
        });
        card.addEventListener("dragover", (event) => {
          if (!dragged || dragged === card || !list) return;
          event.preventDefault();
          const rect = card.getBoundingClientRect();
          const after = event.clientY > rect.top + rect.height / 2;
          list.insertBefore(dragged, after ? card.nextSibling : card);
        });
        card.addEventListener("drop", (event) => event.preventDefault());
      });
    }
    root.querySelectorAll("[data-printer-maintenance]").forEach((button) => button.addEventListener("click", () => {
      openModal({
        title: `Wartung erfassen · ${button.getAttribute("data-name")}`,
        size: "narrow",
        body: `<div class="field"><label>Art</label><select class="select" id="maint-type"><option value="maintenance">Wartung (Zähler zurücksetzen)</option><option value="cleaning">Reinigung</option><option value="nozzle">Düsenwechsel</option><option value="all">Wartung + Reinigung + Düse</option></select></div>
          <div class="field mt-1"><label>Notiz</label><textarea class="textarea" id="maint-notes" placeholder="z. B. Düse 0,4 mm gereinigt, Riemen gespannt"></textarea></div>`,
        footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--primary" id="maint-save">Erfassen</button>`,
        onMount: (modal, close) => {
          modal.querySelector("#maint-save").addEventListener("click", async () => {
            try {
              await api.post(`/api/printers/${button.getAttribute("data-printer-maintenance")}/maintenance`, {
                type: modal.querySelector("#maint-type").value,
                notes: modal.querySelector("#maint-notes").value.trim()
              });
              toast("Wartung erfasst");
              close();
              ctx.refresh();
            } catch (err) {
              toast(err.message, "error");
            }
          });
        }
      });
    }));
    root.querySelectorAll("[data-refill]").forEach((button) => button.addEventListener("click", () => {
      openModal({
        title: `Auffüllen · ${button.getAttribute("data-name")}`,
        size: "narrow",
        body: `<div class="field"><label>Hinzugefügte Gramm</label><input class="input" id="refill-grams" type="number" min="1" value="1000" /></div>`,
        footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--primary" id="refill-go">Auffüllen</button>`,
        onMount: (modal, close) => {
          modal.querySelector("#refill-go").addEventListener("click", async () => {
            try {
              await api.post(`/api/filaments/${button.getAttribute("data-refill")}/refill`, {
                grams: Number(modal.querySelector("#refill-grams").value) || 0
              });
              toast("Filamentbestand aktualisiert");
              close();
              ctx.refresh();
            } catch (err) {
              toast(err.message, "error");
            }
          });
        }
      });
    }));
    root.querySelectorAll("[data-printer-token]").forEach((button) => button.addEventListener("click", async () => {
      try {
        const result = await api.post(`/api/printers/${button.getAttribute("data-printer-token")}/token`, {});
        openModal({
          title: "Drucker-Heartbeat-Token",
          size: "narrow",
          body: `<p class="muted small">Hinterlegen Sie dieses Token im Drucker oder Print-Server. Beim Neu-Erzeugen wird das bisherige Token ungültig.</p>
              <div class="token-box">${esc(result.token)}</div>
              <div class="hint">Als Header <code>x-printer-token</code> an <code>POST /api/printer/heartbeat</code> senden.</div>`,
          footer: `<button class="btn" data-close>Schließen</button>`
        });
      } catch (err) {
        toast(err.message, "error");
      }
    }));
    if (canConfigure) {
      root.querySelector("#add-filament")?.addEventListener("click", () => {
        openModal({
          title: "Filamentrolle hinzufügen",
          size: "wide",
          body: `<div class="form-grid" id="filament-form">
            <div class="field"><label>Material</label><select class="select" id="fil-material">${["PLA", "PETG", "ABS", "ASA", "TPU", "Nylon", "PLA-CF"].map((m) => `<option value="${m}">${m}</option>`).join("")}</select></div>
            <div class="field"><label>Farbname</label><input class="input" id="fil-color" placeholder="Signalrot" /></div>
            <div class="field"><label>Farbe (Hex)</label><input class="input" type="color" id="fil-hex" value="#d33a3a" /></div>
            <div class="field"><label>Rollengröße (g)</label><input class="input" id="fil-spool" type="number" value="1000" /></div>
            <div class="field"><label>Restbestand (g)</label><input class="input" id="fil-remaining" type="number" value="1000" /></div>
            <div class="field"><label>Warnschwelle (g)</label><input class="input" id="fil-low" type="number" value="150" /></div>
            <div class="field"><label>Preis (€)</label><input class="input" id="fil-price" type="number" step="0.01" value="25" /></div>
          </div>`,
          footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--primary" id="fil-save">Rolle hinzufügen</button>`,
          onMount: (modal, close) => {
            modal.querySelector("#fil-save").addEventListener("click", async () => {
              const color = modal.querySelector("#fil-color").value.trim();
              if (!color) {
                toast("Bitte der Farbe einen Namen geben.", "warn");
                return;
              }
              try {
                await api.post("/api/filaments", {
                  name: `${modal.querySelector("#fil-material").value} ${color}`,
                  material: modal.querySelector("#fil-material").value,
                  color,
                  color_hex: modal.querySelector("#fil-hex").value,
                  spool_g: Number(modal.querySelector("#fil-spool").value) || 1000,
                  remaining_g: Number(modal.querySelector("#fil-remaining").value) || 0,
                  low_g: Number(modal.querySelector("#fil-low").value) || 150,
                  price_cents: Math.round(Number(modal.querySelector("#fil-price").value || 0) * 100)
                });
                toast("Filamentrolle hinzugefügt");
                close();
                ctx.refresh();
              } catch (err) {
                toast(err.message, "error");
              }
            });
          }
        });
      });
      const openAddPrinter = () => {
        openModal({
          title: "Drucker hinzufügen",
          size: "wide",
          body: `<div class="form-grid"><div class="field span-2"><label>Name</label><input class="input" id="printer-name" placeholder="Prusa MK4 #1" /></div>
            <div class="field span-2"><label>Modell</label><input class="input" id="printer-model" placeholder="Original Prusa MK4" /></div>
            <div class="field"><label>Bauraum (X×Y×Z in mm)</label><input class="input" id="printer-bed" placeholder="250x210x210" value="250x210x210" /><div class="hint">Darauf prüft die Vorprüfung Modelle vor dem Start.</div></div>
            <div class="field"><label>Wartungsintervall (Stunden)</label><input class="input" type="number" id="printer-maint" min="1" value="200" /></div>
            <div class="field"><label>Reinigungsintervall (Stunden)</label><input class="input" type="number" id="printer-clean" min="1" value="50" /></div>
            <div class="field"><label>Notizen</label><input class="input" id="printer-notes" placeholder="Standort, Düse, Besonderheiten" /></div></div>`,
          footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--primary" id="printer-save">Hinzufügen</button>`,
          onMount: (modal, close) => {
            modal.querySelector("#printer-save").addEventListener("click", async () => {
              const name = modal.querySelector("#printer-name").value.trim();
              if (!name) {
                toast("Bitte einen Namen eingeben.", "warn");
                return;
              }
              try {
                await api.post("/api/printers", {
                  name,
                  model: modal.querySelector("#printer-model").value.trim(),
                  bed: modal.querySelector("#printer-bed").value.trim(),
                  maintenance_interval_hours: Number(modal.querySelector("#printer-maint").value) || 200,
                  cleaning_interval_hours: Number(modal.querySelector("#printer-clean").value) || 50,
                  notes: modal.querySelector("#printer-notes").value.trim()
                });
                toast("Drucker hinzugefügt");
                close();
                ctx.refresh();
              } catch (err) {
                toast(err.message, "error");
              }
            });
          }
        });
      };
      root.querySelector("#add-printer")?.addEventListener("click", openAddPrinter);
      root.querySelector("#add-printer-empty")?.addEventListener("click", openAddPrinter);
    }
  }
};
const printDetailView = {
  permission: "prints.request",
  title: "Druckauftrag",
  refreshOn: ["prints"],
  async load(ctx) {
    const data = await api.get(`/api/prints/${ctx.params.id}`);
    if (data?.job?.file_url) data.job.file_url = proxyFileUrl(data.job.file_url);
    return data;
  },
  render(data, ctx) {
    const job = data.job;
    const canManage = data.can_manage || ctx.has("prints.manage");
    const actions = `<a class="btn" href="#/plugins/3d-print">${icon("arrow-left", 15)} Druckwarteschlange</a>
      ${canManage && job.status === "queued" ? `<button class="btn btn--soft" id="approve-job">${icon("check", 15)} Genehmigen</button>` : ""}
      ${canManage && ["queued", "approved", "paused"].includes(job.status) ? `<button class="btn btn--primary" id="start-job">${icon("play", 15)} Auf Drucker starten</button>` : ""}
      ${canManage && job.status === "printing" ? `<button class="btn btn--soft" id="progress-job">${icon("activity", 15)} Fortschritt aktualisieren</button><button class="btn btn--soft" id="pause-job">${icon("pause", 15)} Pausieren</button><button class="btn btn--primary" id="complete-job">${icon("check", 15)} Abschließen</button>` : ""}
      ${["printing", "paused", "approved"].includes(job.status) ? `<button class="btn btn--soft" id="fail-job">${icon("alert", 15)} Fehler melden</button>` : ""}
      ${canManage && job.status === "failed" ? `<button class="btn btn--soft" id="retry-job">${icon("refresh", 15)} Erneut einreihen</button>` : ""}
      ${canManage && job.status === "completed" && !job.picked_up_at ? `<button class="btn btn--primary" id="pickup-job">${icon("check", 15)} Als abgeholt markieren</button>` : ""}`;
    return `<div class="page">
      ${pageHeader({ title: esc(job.title), sub: `${esc(job.code)} · ${esc(job.teacher_name || "")} · ${esc(job.file_format?.toUpperCase() || "")} · ${formatBytes(job.file_size)}`, actions, back: PLUGIN_PAGE })}

      <div class="widgets">
        <div class="card w-8">
          <div class="card-head">${icon("layers", 17)}<h3>Modellvorschau</h3><span class="grow"></span>
            ${job.file_url ? `<a class="card-link" href="${esc(job.file_url)}" target="_blank" rel="noopener">${icon("download", 13)} Herunterladen</a>` : `<span class="card-link faint">Keine Datei angehängt</span>`}</div>
          <div class="card-body">${job.file_url ? `<div class="model-wrap"><canvas id="model-canvas" class="model-canvas"></canvas>
            <div class="model-hint">Ziehen zum Drehen · Scrollen zum Zoomen${job.dims ? ` · ${job.dims.x}×${job.dims.y}×${job.dims.z} mm` : ""}</div></div>` : `<div class="note">${icon("info", 15)}<div>An diesem Auftrag hängt keine Modelldatei. Über das Anfrageformular hochgeladene Aufträge enthalten eine Browservorschau.</div></div>`}</div>
        </div>

        <div class="card w-4">
          <div class="card-head">${icon("activity", 17)}<h3>Status</h3><span class="grow"></span>${printStatusBadge(job.status)}</div>
          <div class="card-body">
            ${["printing", "paused", "approved", "queued"].includes(job.status) ? progressBar(job) : ""}
            <div class="row between mt-2"><span class="faint small">Position in der Warteschlange</span><b>${job.queue_position ? `#${job.queue_position}` : "—"}</b></div>
            <div class="row between mt-1"><span class="faint small">Drucker</span><span class="small">${esc(job.printer_name || "nicht zugewiesen")}</span></div>
            <div class="row between mt-1"><span class="faint small">Gestartet</span><span class="small">${job.started_at ? esc(fmtDateTime(job.started_at)) : "—"}</span></div>
            <div class="row between mt-1"><span class="faint small">Voraussichtlich fertig</span><span class="small">${job.eta_at ? esc(fmtDateTime(job.eta_at)) : "—"}</span></div>
            <div class="row between mt-1"><span class="faint small">Filament</span><span class="small">${esc(job.material_name || "—")}</span></div>
            <div class="row between mt-1"><span class="faint small">Geschätzter Verbrauch</span><span class="small">${Math.round(job.grams || 0)} g</span></div>
            ${job.actual_grams != null ? `<div class="row between mt-1"><span class="faint small">Tatsächlicher Verbrauch</span><span class="small">${Math.round(job.actual_grams)} g</span></div>` : ""}
            <div class="row between mt-1"><span class="faint small">Anzahl</span><span class="small">${job.copies}</span></div>
            ${job.status === "paused" && job.pause_reason ? `<div class="note note--warn mt-2">${icon("pause", 14)}<div><b>Pausiert:</b> ${esc(job.pause_reason)}</div></div>` : ""}
            ${job.status === "completed" ? `<div class="divider"></div><div class="section-title">Abholung</div>
              <div class="row between"><span class="faint small">Abholcode</span><b class="mono">${esc(job.pickup_code || "—")}</b></div>
              <div class="row between mt-1"><span class="faint small">Abholort</span><span class="small">${esc(job.pickup_location || "—")}</span></div>
              ${job.picked_up_at ? `<div class="note mt-2">${icon("check", 14)}<div>Abgeholt am ${esc(fmtDateTime(job.picked_up_at))}.</div></div>` : `<div class="note note--warn mt-2">${icon("clock", 14)}<div>Noch nicht abgeholt. Bitte Abholcode prüfen.</div></div>`}` : ""}
            ${job.fail_reason ? `<div class="note note--danger mt-2">${icon("alert", 14)}<div>${job.failure_category ? `<b>${esc(FAILURE_LABELS[job.failure_category] || job.failure_category)}:</b> ` : ""}${esc(job.fail_reason)}</div></div>` : ""}
            ${job.notes ? `<div class="divider"></div><div class="faint tiny">Notizen</div><div class="small">${esc(job.notes)}</div>` : ""}
          </div>
        </div>

        <div class="card w-7">
          <div class="card-head">${icon("list", 17)}<h3>Ereignisprotokoll</h3></div>
          <div class="card-body"><div class="timeline">${(data.events || []).map((event) => `<div class="timeline-item"><span class="timeline-dot"></span><div>
                <b class="small">${esc(eventStatusLabel(event.status))}</b><div class="faint tiny">${esc(fmtDateTime(event.ts))}${event.progress != null ? ` · ${Math.round(event.progress)}%` : ""}${event.layer ? ` · Schicht ${event.layer}` : ""}</div>
                <div class="small mt-1">${esc(event.message || "")}</div></div></div>`).join("") || `<p class="faint small">Noch keine Ereignisse.</p>`}</div></div>
        </div>

        ${(data.filament_transactions || []).length ? `<div class="card w-5"><div class="card-head">${icon("history", 17)}<h3>Verbrauchsbuchungen</h3></div><div class="card-body">${data.filament_transactions.map((tx) => `<div class="row between" style="padding:4px 0;border-bottom:1px solid var(--border-soft)"><span class="small">${esc(TX_LABELS[tx.kind] || tx.kind)} · ${esc(fmtDateTime(tx.created_at))}</span><b class="small">${tx.kind === "refill" ? "+" : "−"}${Math.round(tx.grams)} g</b></div>`).join("")}</div></div>` : ""}

        <div class="card w-${(data.filament_transactions || []).length ? "7" : "5"}">
          <div class="card-head">${icon("book", 17)}<h3>Hilfe zum Druck</h3></div>
          <div class="card-body">
            <div class="small muted">Filament: ${esc(job.material || "—")} ${esc(job.color || "")}</div>
            <div class="divider"></div>
            ${(data.faq || []).map((entry) => `<a class="card-link" style="display:block;padding:4px 0" href="#/kb/${esc(entry.slug)}">${esc(entry.title)}</a>`).join("") || `<p class="faint small">FAQ-Artikel finden Sie im Hilfe-Center.</p>`}
            <div class="divider"></div>
            <div class="faint tiny">Schichthöhe ${job.layer_height || "—"} mm · Füllgrad ${job.infill ?? "—"}% · ${job.triangles ? `${job.triangles.toLocaleString("de-DE")} Dreiecke` : ""}</div>
          </div>
        </div>
      </div>
    </div>`;
  },
  mount(root, data, ctx) {
    const job = data.job;
    const canManage = data.can_manage || ctx.has("prints.manage");
    const canvas = root.querySelector("#model-canvas");
    let viewer = null;
    if (canvas && job.file_url && ["stl", "obj", "3mf"].includes((job.file_format || "").toLowerCase())) {
      loadModel(job.file_url, `${job.title}.${job.file_format}`).then((geometry) => {
        try {
          const rgb = hexToRgb(job.color_hex || "#6bc79b");
          viewer = new ModelViewer(canvas, geometry, { color: rgb });
        } catch (err) {
          canvas.outerHTML = `<div class="note">${icon("alert", 14)}<div>${esc(err.message)}</div></div>`;
        }
      }).catch((err) => {
        canvas.outerHTML = `<div class="note">${icon("info", 14)}<div>Vorschau nicht verfügbar: ${esc(err.message)}</div></div>`;
      });
    }
    const cleanup = () => {
      viewer?.dispose?.();
      viewer = null;
    };
    root.querySelector("#approve-job")?.addEventListener("click", () => {
      openModal({
        title: `Druckauftrag genehmigen · ${job.code}`,
        size: "narrow",
        body: `<div class="field"><label>Geschätztes Filament (g)</label><input class="input" type="number" id="approve-grams" value="${Math.round(job.grams || 40)}" /></div>
          <div class="field mt-1"><label>Notiz für das Druckteam</label><input class="input" id="approve-note" /></div>`,
        footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--primary" id="approve-go">Genehmigen</button>`,
        onMount: (modal, close) => {
          modal.querySelector("#approve-go").addEventListener("click", async () => {
            try {
              await api.post(`/api/prints/${job.id}/approve`, {
                grams: Number(modal.querySelector("#approve-grams").value) || undefined,
                notes: modal.querySelector("#approve-note").value.trim() || undefined
              });
              toast("Druckauftrag genehmigt");
              close();
              ctx.refresh();
            } catch (err) {
              toast(err.message, "error");
            }
          });
        }
      });
    });
    root.querySelector("#start-job")?.addEventListener("click", () => {
      const printerOptions = (data.printers || []).map((p) => {
        const fits = fitsBed(job.dims, p.bed);
        const disabled = p.status === "printing" || !fits;
        return `<option value="${esc(p.id)}" ${disabled ? "disabled" : ""}>${esc(p.name)} · ${esc(p.bed || "250x210x210")} mm${p.status === "printing" ? " (belegt)" : ""}${!fits ? " (passt nicht)" : ""}</option>`;
      }).join("");
      const anyFit = (data.printers || []).some((p) => p.status !== "printing" && fitsBed(job.dims, p.bed));
      openModal({
        title: job.status === "paused" ? "Druck fortsetzen" : "Druck starten",
        size: "narrow",
        body: `<div class="form-grid"><div class="field span-all"><label>Drucker</label><select class="select" id="start-printer">${printerOptions || `<option value="">Kein Drucker konfiguriert</option>`}</select>
            ${!anyFit && job.dims ? `<div class="note note--danger mt-1">${icon("alert", 14)}<div>Kein freier Drucker hat genug Bauraum für ${job.dims.x}×${job.dims.y}×${job.dims.z} mm.</div></div>` : ""}</div>
          <div class="field"><label>Voraussichtliche Dauer (Minuten)</label><input class="input" type="number" id="start-eta" value="${Math.max(15, Math.round((job.grams || 40) * 2.2))}" /></div>
          <div class="field"><label>Gesamte Schichten</label><input class="input" type="number" id="start-layers" value="${job.total_layers || 250}" /></div></div>`,
        footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--primary" id="start-go">${icon("play", 14)} ${job.status === "paused" ? "Fortsetzen" : "Starten"}</button>`,
        onMount: (modal, close) => {
          modal.querySelector("#start-go").addEventListener("click", async () => {
            try {
              await api.post(`/api/prints/${job.id}/start`, {
                printer_id: modal.querySelector("#start-printer").value,
                eta_minutes: Number(modal.querySelector("#start-eta").value) || undefined,
                total_layers: Number(modal.querySelector("#start-layers").value) || undefined
              });
              toast(job.status === "paused" ? "Druck fortgesetzt" : "Druck gestartet");
              close();
              ctx.refresh();
            } catch (err) {
              toast(err.message, "error");
            }
          });
        }
      });
    });
    root.querySelector("#progress-job")?.addEventListener("click", () => {
      openModal({
        title: "Druckfortschritt aktualisieren",
        size: "narrow",
        body: `<div class="form-grid"><div class="field"><label>Aktuelle Schicht</label><input class="input" type="number" id="prog-layer" value="${job.current_layer || 0}" /></div>
          <div class="field"><label>Gesamte Schichten</label><input class="input" type="number" id="prog-total" value="${job.total_layers || 0}" /></div>
          <div class="field span-all"><label>Meldung</label><input class="input" id="prog-msg" placeholder="optional" /></div></div>`,
        footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--primary" id="prog-go">Speichern</button>`,
        onMount: (modal, close) => {
          modal.querySelector("#prog-go").addEventListener("click", async () => {
            try {
              await api.post(`/api/prints/${job.id}/progress`, {
                layer: Number(modal.querySelector("#prog-layer").value),
                total_layers: Number(modal.querySelector("#prog-total").value),
                message: modal.querySelector("#prog-msg").value.trim() || undefined
              });
              toast("Fortschritt aktualisiert");
              close();
              ctx.refresh();
            } catch (err) {
              toast(err.message, "error");
            }
          });
        }
      });
    });
    root.querySelector("#complete-job")?.addEventListener("click", () => {
      openModal({
        title: "Druck abschließen",
        size: "narrow",
        body: `<p class="muted small">Der gemeldete Verbrauch wird vom Filamentbestand abgezogen. Die Lehrkraft erhält einen Abholcode.</p>
          <div class="field mt-2"><label>Tatsächlicher Verbrauch (g)</label><input class="input" type="number" id="complete-grams" min="0" step="0.1" value="${Number(job.actual_grams ?? job.grams ?? 40)}" /></div>
          <div class="field mt-1"><label>Abholort</label><input class="input" id="complete-location" value="${esc(job.pickup_location || data.pickup_location_default || "TEC-Raum, Regal A")}" /></div>`,
        footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--primary" id="complete-go">${icon("check", 14)} Abschließen</button>`,
        onMount: (modal, close) => {
          modal.querySelector("#complete-go").addEventListener("click", async () => {
            try {
              const result = await api.post(`/api/prints/${job.id}/complete`, {
                actual_grams: Number(modal.querySelector("#complete-grams").value),
                pickup_location: modal.querySelector("#complete-location").value.trim() || undefined
              });
              toast(`Druck abgeschlossen · Abholcode ${result.pickup_code || result.job?.pickup_code || ""}`);
              close();
              ctx.refresh();
            } catch (err) {
              toast(err.message, "error");
            }
          });
        }
      });
    });
    root.querySelector("#pause-job")?.addEventListener("click", () => {
      openModal({
        title: "Druck pausieren",
        size: "narrow",
        body: `<div class="field"><label>Grund</label><input class="input" id="pause-reason" placeholder="z. B. Wartung, Materialwechsel, Feierabend" /></div>`,
        footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--primary" id="pause-go">${icon("pause", 14)} Pausieren</button>`,
        onMount: (modal, close) => {
          modal.querySelector("#pause-go").addEventListener("click", async () => {
            try {
              await api.post(`/api/prints/${job.id}/pause`, {
                reason: modal.querySelector("#pause-reason").value.trim() || undefined
              });
              toast("Druck pausiert");
              close();
              ctx.refresh();
            } catch (err) {
              toast(err.message, "error");
            }
          });
        }
      });
    });
    root.querySelector("#pickup-job")?.addEventListener("click", () => {
      openModal({
        title: "Abholung bestätigen",
        size: "narrow",
        body: `<p class="muted small">Bitte den Abholcode der abholenden Person prüfen. Leer lassen, wenn ohne Code bestätigt wird.</p>
          <div class="field mt-2"><label>Abholcode</label><input class="input mono" id="pickup-code" placeholder="${esc(job.pickup_code || "z. B. ABC123")}" autocomplete="off" /></div>`,
        footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--primary" id="pickup-go">${icon("check", 14)} Abgeholt</button>`,
        onMount: (modal, close) => {
          modal.querySelector("#pickup-go").addEventListener("click", async () => {
            try {
              await api.post(`/api/prints/${job.id}/pickup`, {
                code: modal.querySelector("#pickup-code").value.trim() || undefined
              });
              toast("Abholung bestätigt");
              close();
              ctx.refresh();
            } catch (err) {
              toast(err.message, "error");
            }
          });
        }
      });
    });
    root.querySelector("#fail-job")?.addEventListener("click", () => {
      const categories = data.failure_categories || PRINT_FAILURE_CATEGORIES.map((key) => ({ key, label: FAILURE_LABELS[key] || key }));
      const progressGrams = Math.max(1, Math.round(((Number(job.grams) || 40) * (Number(job.progress) || 0)) / 100));
      openModal({
        title: "Fehlgeschlagenen Druck melden",
        size: "narrow",
        body: `<div class="field"><label>Fehlerart</label><select class="select" id="fail-category">${categories.map((entry) => `<option value="${esc(entry.key)}">${esc(entry.label)}</option>`).join("")}</select></div>
          <div class="field mt-1"><label>Was ist schiefgelaufen?</label><textarea class="textarea" id="fail-reason" placeholder="z. B. Schichtversatz bei 40 %, verstopfte Düse, verheddertes Filament."></textarea></div>
          <div class="field mt-1"><label>Verbrauchtes Filament (g)</label><input class="input" type="number" id="fail-grams" min="0" step="0.1" value="${progressGrams}" /><div class="hint">Wird als verworfen gebucht und vom Bestand abgezogen.</div></div>`,
        footer: `<button class="btn" data-close>Abbrechen</button><button class="btn btn--danger" id="fail-go">Fehler melden</button>`,
        onMount: (modal, close) => {
          modal.querySelector("#fail-go").addEventListener("click", async () => {
            const reason = modal.querySelector("#fail-reason").value.trim();
            if (!reason) {
              toast("Bitte den Fehler beschreiben, damit das Team ihn beheben kann.", "warn");
              return;
            }
            try {
              await api.post(`/api/prints/${job.id}/fail`, {
                reason,
                category: modal.querySelector("#fail-category").value,
                actual_grams: Number(modal.querySelector("#fail-grams").value)
              });
              toast("Fehler gemeldet");
              close();
              ctx.refresh();
            } catch (err) {
              toast(err.message, "error");
            }
          });
        }
      });
    });
    root.querySelector("#retry-job")?.addEventListener("click", async () => {
      try {
        await api.post(`/api/prints/${job.id}/retry`, {});
        toast("Druckauftrag erneut eingereiht");
        ctx.refresh();
      } catch (err) {
        toast(err.message, "error");
      }
    });
    return cleanup;
  }
};

function hexToRgb(hex) {
  const value = hex.replace("#", "");
  const full = value.length === 3 ? value.split("").map((c) => c + c).join("") : value;
  const num = parseInt(full, 16);
  if (Number.isNaN(num))
    return [0.42, 0.78, 0.62];
  return [(num >> 16 & 255) / 255, (num >> 8 & 255) / 255, (num & 255) / 255];
}

export default function register(host) {
  hostApi = host;
  ensureStyles(host);
  host.registerNav({ label: "3D-Druck", icon: "printer", path: PLUGIN_PAGE });
  host.registerPage({ ...printListView, path: PLUGIN_PAGE });
  host.registerPage({ ...printDetailView, path: `${PLUGIN_PAGE}/:id` });
}

export { formatBytes, hexToRgb, loadJobs, openUpload, progressBar, swatch };
