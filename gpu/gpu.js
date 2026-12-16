/* global cockpit */
"use strict";

const POLL_MS = 2500;
const HISTORY_REFRESH_MS = 30000;
const ROW_H = 52;               // px per hour row, must match .g-hrow in gpu.css
const GAP_S = 60;               // break graphs when samples are further apart than this
let collector = null;
let busy = false;
let lastLive = null;

function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function gib(bytes) {
    return bytes == null ? "-" : (bytes / 1073741824).toFixed(bytes < 10737418240 ? 2 : 1) + " GiB";
}

function mib(bytes) {
    return bytes == null ? "-" : Math.round(bytes / 1048576) + " MiB";
}

function val(v, u, digits) {
    return v == null ? "-" : v.toFixed(digits || 0) + " " + u;
}

function meter(pct, hotAt) {
    const p = Math.max(0, Math.min(100, pct || 0));
    return '<div class="g-track"><div class="g-fill' + (p >= (hotAt || 101) ? " hot" : "") +
        '" data-w="' + p.toFixed(1) + '"></div></div>';
}

// Cockpit's content security policy may block inline style attributes,
// so bar widths are set through the DOM instead.
function applyWidths(root) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll("[data-w]").forEach(el => { el.style.width = el.getAttribute("data-w") + "%"; });
}

function row(label, value, bold) {
    const t = bold ? "b" : "span";
    return '<div class="g-row"><' + t + ">" + label + "</" + t + '><span class="g-small">' + value + "</span></div>";
}

/* ---------------- live cards ---------------- */

// must match UNIT_NAME in gpu-collect.py; checked again here before it goes into a link
const SERVICE_NAME = /^[A-Za-z0-9:_.@-]{1,200}\.service$/;

/* Day files are named by the server's local date, so every date and hour shown
   here is in the server's timezone (hist.off = its UTC offset in seconds), not the
   browser's. Dates are built in UTC so the browser's own timezone never applies. */
const TIME_FMT = { hour: "numeric", minute: "2-digit", timeZone: "UTC" };

function clock(t) {
    return new Date((t + hist.off) * 1000).toLocaleTimeString(undefined, TIME_FMT);
}

// highest value of fn(gpuSample) in today's saved history, or null
function peakToday(gid, fn) {
    const day = hist.days[hist.days.length - 1] || todayIso();
    if (dayLabel(day) !== "Today") return null;
    let best = null;
    samplesFor(day, gid).forEach(g => {
        const v = fn(g);
        if (v != null && (best === null || v > best.v)) best = { v, t: g.t };
    });
    return best;
}

function peakRow(gid, label, fn, fmt) {
    const b = peakToday(gid, fn);
    return b ? row(label, fmt(b.v) + " at " + clock(b.t)) : "";
}

function renderGpu(g) {
    const vramPct = g.vram_total ? (g.vram_used / g.vram_total) * 100 : null;
    const powerPct = g.power_cap && g.power != null ? (g.power / g.power_cap) * 100 : null;

    let html = '<div class="g-title"><span class="g-name">' + esc(g.name) + '</span><span class="g-badge ' +
        esc(g.vendor) + '">' + esc(g.vendor) + "</span>" + '<span class="g-pci">' + esc(g.pci || g.id) + "</span></div>";
    html += '<div class="g-cards">';

    html += '<div class="g-card"><div class="g-card-head"><h2>GPU</h2><span class="g-aside">' + val(g.temp, "°C") + "</span></div>";
    html += row("Utilization", val(g.util, "%"), true) + meter(g.util, 95);
    html += '<div class="g-kv">';
    if (g.freq != null) html += row("Clock", val(g.freq, "MHz"));
    if (g.fan != null) html += row("Fan", val(g.fan, g.fan_unit === "rpm" ? "rpm" : "%"));
    html += peakRow(g.id, "Peak utilization today", x => x.u, v => v.toFixed(0) + " %");
    html += "</div></div>";

    html += '<div class="g-card"><div class="g-card-head"><h2>Memory</h2></div>';
    if (g.vram_total != null) {
        html += row("VRAM", gib(g.vram_total - g.vram_used) + " available", true) + meter(vramPct, 95);
        html += row("Used", gib(g.vram_used) + " of " + gib(g.vram_total));
        html += '<div class="g-kv">' + peakRow(g.id, "Peak memory today", x => (x.vu == null ? null : x.vu * 1048576), v => gib(v)) + "</div>";
    } else {
        html += row("VRAM", "not reported by this driver", true);
    }
    html += "</div>";

    html += '<div class="g-card"><div class="g-card-head"><h2>Power</h2></div>';
    html += row("Draw", g.power_cap ? val(g.power, "W") + " of " + g.power_cap.toFixed(0) + " W" : val(g.power, "W"), true);
    html += g.power_cap ? meter(powerPct, 95) : '<div class="g-track"></div>';
    html += '<div class="g-kv">' + row("Temperature", val(g.temp, "°C")) +
        peakRow(g.id, "Peak power today", x => x.pw, v => v.toFixed(0) + " W") + peakRow(g.id, "Peak temperature today", x => x.tp, v => v.toFixed(0) + " °C") + "</div></div>";

    html += '<div class="g-card"><div class="g-card-head"><h2>Processes</h2></div>';
    if (g.processes.length) {
        html += '<div class="g-list"><div class="g-row g-hd"><span>Process</span><span>Used</span></div>';
        g.processes.slice(0, 6).forEach(p => {
            const name = p.service && SERVICE_NAME.test(p.service.unit)
                ? '<a href="#" class="g-link" data-unit="' + esc(p.service.unit) + '" data-owner="' + esc(p.service.owner) +
                    '" title="PID ' + p.pid + ", service " + esc(p.service.unit) + '">' + esc(p.name) + "</a>"
                : '<span title="PID ' + p.pid + ', not a systemd service">' + esc(p.name) + "</span>";
            html += '<div class="g-row">' + name + '<span class="g-small">' + mib(p.vram) + "</span></div>";
        });
        html += "</div>";
    } else {
        html += '<p class="g-muted">None. Only your own processes are listed.</p>';
    }
    return html + "</div></div>";
}

function uptime(s) {
    if (s == null) return "-";
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d) return d + " d " + h + " h";
    if (h) return h + " h " + m + " min";
    return m ? m + " min" : s + " s";
}

// Local model servers found by process name (llama-server, Ollama, vLLM, ...).
// Every value comes from the collector's cleaned fields, and is escaped again here.
const MIN_AI_VRAM = 64 * 1048576;   // below this a process is not holding a model
let aiConfirm = null;               // { pid, start, sig }: a stop waiting for "yes"
let aiMenu = null;                  // pid whose actions menu is open
let aiNote = "";

// "Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf" -> { name: "Qwen4-35B-A3B", quant: "UD-Q4_K_M", files: 2 }
function modelParts(m) {
    let name = String(m).replace(/\.gguf$/i, ""), quant = null, files = null;
    const colon = name.indexOf(":");
    if (colon > 0) { quant = name.slice(colon + 1); name = name.slice(0, colon); }
    const sh = name.match(/-0*\d+-of-0*(\d+)$/);
    if (sh) { files = Number(sh[1]); name = name.slice(0, sh.index); }
    const q = quant ? null : name.match(/-((?:UD-)?(?:I?Q\d\w*|BF16|F16|F32|MXFP4\w*))$/i);
    if (q) { quant = q[1]; name = name.slice(0, q.index); }
    return { name: name, quant: quant, files: files };
}

// Address of the app that manages a server, on the machine being viewed. Only plain host names
// and addresses are used; anything odd gives no link.
function studioUrl(m) {
    const host = (typeof window !== "undefined" && window.location && window.location.hostname) || "";
    if (!m || !Number.isInteger(m.port) || !/^[A-Za-z0-9.\-\[\]:]{1,100}$/.test(host)) return null;
    return "http://" + host + ":" + m.port + "/";
}

function aiRow(s) {
    const mp = s.model ? modelParts(s.model) : null;
    const managed = s.managed_by || null;
    const canStop = !managed && s.own && Number.isInteger(s.pid) && Number.isInteger(s.start);
    const unloadUrl = managed ? studioUrl(managed) : null;
    const service = s.service && SERVICE_NAME.test(s.service.unit) ? s.service : null;
    let h = '<tr><td><i class="g-live"></i><b>' + esc(s.label) + "</b>" +
        (managed ? '<div class="g-muted g-small">Managed by ' + esc(managed.label) + "</div>" : "") + "</td>";
    // each cell has a label that shows only on a narrow screen, where a row becomes a small card
    let model = "-";
    if (mp) {
        model = esc(mp.name) + (mp.quant ? ' <span class="g-chip">' + esc(mp.quant) + "</span>" : "") +
            (mp.files ? ' <span class="g-chip">' + Number(mp.files) + " files</span>" : "");
    }
    if (s.ctx != null) model += '<div class="g-muted g-small">' + Number(s.ctx).toLocaleString("en-US") + " token context</div>";
    const mem = (s.vram ? "<b>" + gib(s.vram) + "</b>" : "-") +
        (s.vram && s.vram_total ? '<div class="g-muted g-small">' + Math.round(s.vram / s.vram_total * 100) + "% of the card</div>" : "");
    const cell = (label, html) => '<td data-label="' + label + '"><div class="g-v">' + html + "</div></td>";
    h += cell("Model", model) + cell("GPU memory", mem) + cell("Port", s.port == null ? "-" : esc(s.port)) + cell("Running", uptime(s.age)) +
        cell("Owner", esc(s.user == null ? "-" : s.user) + '<div class="g-muted g-small">PID ' + Number(s.pid) + "</div>");
    h += '<td class="g-kebab-wrap">';
    if (canStop || service || unloadUrl) {
        const open = aiMenu === s.pid;
        h += '<button type="button" class="g-kebab" data-act="menu" data-pid="' + Number(s.pid) + '" aria-haspopup="menu" aria-expanded="' + open +
            '" title="Actions for ' + esc(s.label) + '">&#8942;</button><div class="g-menu' + (open ? " open" : "") + '" role="menu">';
        if (unloadUrl) {
            h += '<a href="' + esc(unloadUrl) + '" role="menuitem" target="_blank" rel="noopener">Unload in ' + esc(managed.label) + " &#8599;</a>";
        }
        if (service) {
            h += '<a href="#" role="menuitem" data-unit="' + esc(service.unit) + '" data-owner="' + esc(service.owner) + '">Manage service</a>';
        }
        if (canStop) {
            const at = ' data-pid="' + s.pid + '" data-start="' + s.start + '"';
            if (service || unloadUrl) h += "<hr>";
            h += '<button type="button" role="menuitem" data-act="ask" data-sig="TERM"' + at + ">Stop</button>" +
                '<button type="button" role="menuitem" class="red" data-act="ask" data-sig="KILL"' + at + ">Force stop</button>";
        }
        h += "</div>";
    }
    h += "</td></tr>";

    if (aiConfirm && aiConfirm.pid === s.pid && aiConfirm.start === s.start) {
        const force = aiConfirm.sig === "KILL";
        h += '<tr><td colspan="7"><div class="g-confirm"><span>' + (force ? "Force stop " : "Stop ") + esc(s.label) + " (PID " + Number(s.pid) + ")? " +
            (force ? "It ends at once, without cleaning up. " : "It is asked to shut down. ") +
            (s.vram ? "About " + gib(s.vram) + " of GPU memory is freed. " : "") +
            "If an app started it, that app may still show the model as loaded; unloading it there is cleaner.</span>" +
            '<button type="button" class="g-act danger fill" data-act="go">' + (force ? "Force stop" : "Stop") + "</button>" +
            '<button type="button" class="g-act" data-act="cancel">Cancel</button></div></td></tr>';
    }
    return h;
}

// Apps that are running but hold no model (Unsloth Studio before a model is loaded, an idle Ollama).
function idleRows(idle) {
    return idle.map(s => {
        const url = s.kind === "studio" ? studioUrl({ port: s.port }) : null;
        return '<div class="g-idle-row"><i class="g-idle"></i><span class="g-idle-name"><b>' + esc(s.label) + "</b>" +
            '<span class="g-muted g-small">Running ' + uptime(s.age) + " &middot; PID " + Number(s.pid) + (s.port != null ? " &middot; port " + esc(s.port) : "") + "</span></span>" +
            (url ? '<a href="' + esc(url) + '" class="g-link" target="_blank" rel="noopener">Open ' + esc(s.label) + " &#8599;</a>" : "") + "</div>";
    }).join("");
}

function renderAi(list, gpus) {
    list = list || [];
    const main = list.filter(s => s.model || (s.vram || 0) >= MIN_AI_VRAM);
    const idle = list.filter(s => main.indexOf(s) < 0);
    let html = '<div class="g-title"><span class="g-name">AI servers</span></div>';
    if (aiNote) html += '<div class="g-warn">' + esc(aiNote) + "</div>";
    if (!main.length) {
        const known = (gpus || []).filter(g => g.vram_total != null && g.vram_used != null);
        const free = known.reduce((a, g) => a + g.vram_total - g.vram_used, 0);
        html += '<div class="g-card g-ai-empty"><div class="g-empty-head"><i class="g-idle"></i><b>No model is loaded</b></div>' +
            '<p class="g-muted">' + (known.length ? "The GPU has " + gib(free) + " of memory free. " : "") +
            "A server shows up here when llama-server, Ollama, vLLM or Basalt starts and holds a model.</p>" + idleRows(idle) + "</div>";
        return html;
    }
    html += '<div class="g-card g-ai"><table class="g-aitable"><thead><tr><th>Server</th><th>Model</th><th>GPU memory</th><th>Port</th>' +
        '<th>Running</th><th>Owner</th><th></th></tr></thead><tbody>' + main.map(aiRow).join("") + "</tbody></table></div>";
    if (idle.length) html += '<div class="g-idle-box">' + idleRows(idle) + "</div>";
    return html;
}

// Sends one signal to one process, and only if it is still the process the page showed:
// the pid must still have the same start time. The script is fixed text; the values are
// passed as arguments and checked to be digits (or TERM/KILL) first. It runs as the logged-in
// user, so it can only stop that user's own processes.
const STOP_SCRIPT = 'pid="$1"; start="$2"; sig="$3"; ' +
    'case "$pid$start" in ""|*[!0-9]*) echo "bad process"; exit 2;; esac; ' +
    'case "$sig" in TERM|KILL) ;; *) echo "bad signal"; exit 2;; esac; ' +
    'cur=$(awk \'{ sub(/^.*\\) /, ""); print $20 }\' "/proc/$pid/stat" 2>/dev/null); ' +
    '[ "$cur" = "$start" ] || { echo "That process has already ended or changed."; exit 3; }; ' +
    'kill -"$sig" "$pid"';

function stopProcess(c) {
    return cockpit.spawn(["sh", "-c", STOP_SCRIPT, "sh", String(c.pid), String(c.start), c.sig], { err: "message" });
}

function showAi() {
    if (lastLive) renderLive(lastLive);
}

function onAiClick(ev) {
    const b = ev.target && ev.target.closest ? ev.target.closest("button[data-act]") : null;
    if (!b) return;
    const act = b.getAttribute("data-act");
    if (act === "menu") {
        const pid = Number(b.getAttribute("data-pid"));
        aiMenu = aiMenu === pid ? null : pid;
        showAi();
    } else if (act === "ask") {
        const pid = Number(b.getAttribute("data-pid")), start = Number(b.getAttribute("data-start"));
        const sig = b.getAttribute("data-sig") === "KILL" ? "KILL" : "TERM";
        if (!Number.isInteger(pid) || !Number.isInteger(start)) return;
        aiNote = "";
        aiMenu = null;
        aiConfirm = { pid: pid, start: start, sig: sig };
        showAi();
    } else if (act === "cancel") {
        aiConfirm = null;
        showAi();
    } else if (act === "go" && aiConfirm) {
        const c = aiConfirm;
        aiConfirm = null;
        stopProcess(c).then(() => { aiNote = "Sent " + (c.sig === "KILL" ? "a force stop" : "a stop request") + " to PID " + c.pid + "."; })
                .catch(ex => { aiNote = "Could not stop PID " + c.pid + ": " + ((ex && (ex.message || ex.problem)) || ex); })
                .finally(() => {
                    showAi();
                    setTimeout(() => { aiNote = ""; poll(); }, 3000);
                    poll();
                });
    }
}

function renderLive(data) {
    lastLive = data;
    document.getElementById("notes").innerHTML =
        (data.errors || []).map(e => '<div class="g-warn">' + esc(e) + "</div>").join("");
    const box = document.getElementById("live");
    box.innerHTML = (data.gpus.length
        ? data.gpus.map(renderGpu).join("")
        : '<p class="g-muted">No GPU found. Looked for AMD (amdgpu sysfs), NVIDIA (nvidia-smi) and Intel (i915/xe).</p>') +
        renderAi(data.ai_servers || [], data.gpus);
    applyWidths(box);
    syncGpuChoices(data.gpus);
}

function showError(msg) {
    document.getElementById("notes").innerHTML = '<div class="g-warn">' + esc(msg) + "</div>";
}

function poll() {
    if (busy || !collector) return;
    busy = true;
    // Always runs as the logged-in user. The collector is read from a folder this user
    // can write to, so it must never be run as root (see README, Security).
    const proc = cockpit.spawn(["python3", "-"], { err: "message" });
    proc.input(collector);
    proc.then(out => { renderLive(JSON.parse(out)); })
            .catch(ex => showError("Could not read GPU data: " + (ex.message || ex)))
            .finally(() => { busy = false; });
}

/* ---------------- saved history ---------------- */

const LOGDIR = '"$HOME/.local/share/cockpit-gpu"';

const METRICS = [
    { key: "u", label: "Utilization", sub: "Usage", color: "#9b87d9", limit: 70, max: 100,
      get: s => s.u },
    { key: "mem", label: "Memory", sub: "VRAM", color: "#6cc24a", limit: 90, max: 100,
      get: s => (s.vt ? (s.vu / s.vt) * 100 : null) },
    { key: "pw", label: "Power", sub: "% of limit", color: "#f0ab00", limit: 90, max: 100,
      get: s => (s.pw == null || !s.pc ? null : (s.pw / s.pc) * 100) },
    { key: "tp", label: "Temperature", sub: "0 to 100 °C", color: "#d9534f", limit: 85, max: 100,
      get: s => s.tp },
    // Clock has no spike threshold: it is a graph only. The scale is fixed at 3500 MHz.
    { key: "fq", label: "Clock", sub: "0 to 3500 MHz", color: "#009596", limit: null, max: 3500,
      get: s => s.fq },
];

const hist = {
    days: [],            // ["2026-12-13", ...] oldest first
    day: null,
    samples: {},         // day -> parsed records
    gpu: null,
    visible: loadVisible(),
    expanded: new Set(),   // "day|hour" keys of opened hours
    off: -new Date().getTimezoneOffset() * 60,   // server UTC offset in seconds; browser's until a log says otherwise
};

function loadVisible() {
    try {
        const v = JSON.parse(window.localStorage.getItem("gpu-visible"));
        if (v && typeof v === "object") return v;
    } catch (e) { /* use defaults */ }
    return { u: true, mem: true, pw: true, tp: true };
}

function saveVisible() {
    try { window.localStorage.setItem("gpu-visible", JSON.stringify(hist.visible)); } catch (e) { /* ignore */ }
}

function shell(script, arg) {
    return cockpit.spawn(["sh", "-c", script, "sh", arg || ""], { err: "message" });
}

function loadDays() {
    return shell("ls -1 " + LOGDIR + " 2>/dev/null | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}\\.jsonl$' || true")
            .then(out => {
                const wasLatest = !hist.day || hist.day === hist.days[hist.days.length - 1];
                hist.days = out.split("\n").filter(Boolean).map(f => f.slice(0, 10)).sort();
                // keep following the newest day, so the page moves on at midnight
                if (wasLatest || !hist.days.includes(hist.day)) hist.day = hist.days[hist.days.length - 1] || null;
            });
}

function loadDay(day) {
    if (!day) return Promise.resolve();
    return shell("cat " + LOGDIR + '/"$1".jsonl 2>/dev/null || true', day).then(text => {
        const out = [];
        text.split("\n").forEach(line => {
            if (!line) return;
            try { out.push(JSON.parse(line)); } catch (e) { /* skip a torn last line */ }
        });
        hist.samples[day] = out;
        // the logger records the server's UTC offset with every sample
        const withOffset = out.filter(r => typeof r.o === "number");
        if (withOffset.length) hist.off = withOffset[withOffset.length - 1].o;
    });
}

function parseDay(day) {
    const [y, m, d] = day.split("-").map(Number);
    return Date.UTC(y, m - 1, d) / 1000;     // midnight of that date, as if the server were UTC
}

function dayStart(day) {
    return parseDay(day) - hist.off;         // real epoch seconds of the server's local midnight
}

function isoOf(wallSeconds) {
    const d = new Date(wallSeconds * 1000);
    return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0");
}

function todayIso() {
    return isoOf(Date.now() / 1000 + hist.off);
}

function dayLabel(day) {
    if (day === todayIso()) return "Today";
    if (day === isoOf(Date.now() / 1000 + hist.off - 86400)) return "Yesterday";
    return new Date(parseDay(day) * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function longDate(day) {
    return new Date(parseDay(day) * 1000).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function hourLabel(h) {
    return new Date(Date.UTC(2000, 0, 1, h)).toLocaleTimeString(undefined, TIME_FMT);
}

// Ids a GPU has been logged under: its PCI address, and the card name older logs used.
function idsFor(gid) {
    const live = lastLive && lastLive.gpus.find(g => g.id === gid);
    return live && live.card ? [gid, live.card] : [gid];
}

// samples of one GPU for one day, as {t, ...fields}
function samplesFor(day, gid) {
    const ids = idsFor(gid);
    const out = [];
    (hist.samples[day] || []).forEach(rec => {
        const gs = rec.g || [];
        const g = gid == null ? gs[0] : gs.find(x => ids.includes(x.id));
        if (g) out.push(Object.assign({ t: rec.t }, g));
    });
    return out;
}

function gpuSamples(day) {
    return samplesFor(day, hist.gpu);
}

// Runs of consecutive samples above a metric's limit, inside [from, to).
// Each run: {metric, start, end, peak, proc}
function spikeRuns(samples, metric, from, to) {
    const runs = [];
    let run = null;
    samples.forEach(s => {
        if (s.t < from || s.t >= to) return;
        const v = metric.get(s);
        if (v != null && metric.limit != null && v >= metric.limit) {
            if (!run) { run = { metric, start: s.t, end: s.t, peak: v, proc: null }; runs.push(run); }
            run.end = s.t;
            if (v >= run.peak) { run.peak = v; if (s.p && s.p.length) run.proc = s.p[0][0]; }
        } else {
            run = null;
        }
    });
    return runs;
}

function topProcess(samples, from, to) {
    const best = {};
    samples.forEach(s => {
        if (s.t < from || s.t >= to) return;
        (s.p || []).forEach(p => { best[p[0]] = Math.max(best[p[0]] || 0, p[1] || 0); });
    });
    let name = null, top = 0;
    Object.keys(best).forEach(k => { if (best[k] >= top) { top = best[k]; name = k; } });
    return name;
}

const SUB_PAD = 10;
// Height of one spike row under an opened hour. On a narrow screen a row has two lines, so it
// is taller; this must equal .g-sub in gpu.css (22px, and 44px in the narrow-screen rules).
function subH() {
    return typeof window !== "undefined" && window.matchMedia && window.matchMedia("(max-width: 700px)").matches ? 44 : 22;
}

function fmtPeak(run) {
    const m = run.metric;
    const v = run.peak.toFixed(0);
    return m.key === "tp" ? v + " °C" : v + " %";
}

function duration(run) {
    const sec = Math.max(10, run.end - run.start + 10);
    return sec < 90 ? sec + " s" : Math.round(sec / 60) + " min";
}

// blocks: [{hour, top, height}] from newest (top of the page) to oldest
function chartSvg(samples, metric, d0, blocks, total) {
    const byHour = {};
    blocks.forEach(b => { byHour[b.hour] = b; });
    const yOf = t => {
        const hour = Math.floor((t - d0) / 3600);
        const b = byHour[hour];
        if (!b) return null;
        return b.top + (1 - ((t - d0) - hour * 3600) / 3600) * b.height;
    };
    let grid = "";
    blocks.forEach(b => {
        grid += '<line class="grid" x1="0" x2="100" y1="' + b.top + '" y2="' + b.top + '"/>';
        if (b.height > ROW_H) {
            for (let k = 1; k < 12; k++) {
                const y = b.top + (b.height * k) / 12;
                grid += '<line class="fine" x1="0" x2="100" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1) + '"/>';
            }
        }
    });
    grid += '<line class="grid" x1="0" x2="100" y1="' + total + '" y2="' + total + '"/>';

    const segs = [];
    let cur = [], prev = null, bucket = null, bucketMax = 0, bucketT = 0;
    const flush = () => {
        if (bucket === null) return;
        const y = yOf(bucketT);
        if (y !== null) {
            if (prev !== null && bucketT - prev > GAP_S && cur.length) { segs.push(cur); cur = []; }
            cur.push([Math.min(Math.max(bucketMax / metric.max, 0), 1) * 100, y]);
            prev = bucketT;
        }
        bucket = null;
    };
    // expanded hours are drawn with finer points (10 s) than collapsed ones (30 s)
    samples.forEach(s => {
        const v = metric.get(s);
        if (v == null) return;
        const hour = Math.floor((s.t - d0) / 3600);
        const b = byHour[hour];
        if (!b) return;
        const step = b.height > ROW_H ? 10 : 30;
        const key = hour + ":" + Math.floor(s.t / step);
        if (key !== bucket) { flush(); bucket = key; bucketMax = v; } else { bucketMax = Math.max(bucketMax, v); }
        bucketT = s.t;
    });
    flush();
    if (cur.length) segs.push(cur);
    let shapes = "";
    segs.forEach(seg => {
        const pts = seg.map(p => p[0].toFixed(2) + "," + p[1].toFixed(1)).join(" ");
        const y1 = seg[0][1].toFixed(1), y2 = seg[seg.length - 1][1].toFixed(1);
        shapes += '<polygon fill="' + metric.color + '" fill-opacity="0.55" points="0,' + y1 + " " + pts + " 0," + y2 + '"/>' +
            '<polyline stroke="' + metric.color + '" points="' + pts + '"/>';
    });
    return '<svg viewBox="0 0 100 ' + total + '" preserveAspectRatio="none" width="100%" height="' + total + '">' +
        grid + shapes + '<line class="axis" x1="0" x2="0" y1="0" y2="' + total + '"/></svg>';
}

function renderHistory() {
    const box = document.getElementById("history");
    if (!box) return;
    if (!hist.days.length) {
        box.innerHTML = '<div class="g-card g-empty"><b>No saved history yet.</b><p class="g-muted">' +
            "The history logger writes to ~/.local/share/cockpit-gpu. Run install.sh to start it, " +
            "or check it with: systemctl --user status cockpit-gpu-logger</p></div>";
        return;
    }
    const day = hist.day;
    const d0 = dayStart(day);
    const samples = gpuSamples(day);
    const nowSec = Date.now() / 1000;
    const isToday = nowSec >= d0 && nowSec < d0 + 86400;
    let lastHour = isToday ? Math.floor((nowSec - d0) / 3600) : 23;
    if (!isToday && samples.length) lastHour = Math.min(23, Math.floor((samples[samples.length - 1].t - d0) / 3600));

    const opt = (attr, value, label, on) => '<button type="button" class="g-opt" ' + attr + '="' + esc(value) + '">' +
        '<span class="g-tick">' + (on ? "&#10003;" : "") + "</span>" + esc(label) + "</button>";
    const dayDd = '<details class="g-dd" id="day-dd"><summary class="g-btn">' + esc(dayLabel(day)) + '</summary><div class="g-dd-menu">' +
        hist.days.slice().reverse().map(d => opt("data-day", d, dayLabel(d), d === day)).join("") + "</div></details>";
    const gpus = (lastLive && lastLive.gpus) || [];
    const cur = gpus.find(g => g.id === hist.gpu);
    const gpuSel = gpus.length > 1
        ? '<details class="g-dd" id="gpu-dd"><summary class="g-btn">' + esc(cur ? cur.name : "GPU") + '</summary><div class="g-dd-menu">' +
            gpus.map(g => opt("data-gpu", g.id, g.name, g.id === hist.gpu)).join("") + "</div></details>"
        : "";
    const checks = METRICS.map(m => '<label><input type="checkbox" data-metric="' + m.key + '"' +
        (hist.visible[m.key] !== false ? " checked" : "") + "> " + m.label + "</label>").join("");
    const shown = METRICS.filter(m => hist.visible[m.key] !== false);

    // one block per hour, newest first; expanded hours are taller
    const blocks = [];
    let top = 0;
    for (let h = lastHour; h >= 0; h--) {
        const from = d0 + h * 3600, to = from + 3600;
        const runs = [];
        METRICS.forEach(m => spikeRuns(samples, m, from, to).forEach(r => runs.push(r)));
        runs.sort((a, b) => b.start - a.start);
        const key = day + "|" + h;
        const open = runs.length > 0 && hist.expanded.has(key);
        const height = ROW_H + (open ? runs.length * subH() + SUB_PAD : 0);
        blocks.push({ hour: h, from, to, runs, key, open, top, height });
        top += height;
    }
    const total = top;

    let html = '<div class="g-toolbar">' + dayDd + gpuSel +
        '<details class="g-dd" id="vis-dd"><summary class="g-btn">Graph visibility</summary><div class="g-dd-menu">' + checks + "</div></details>" +
        '<div class="g-colheads" data-cols="' + shown.length + '">' +
        shown.map(m => "<div><div>" + m.label + "</div><small>" + m.sub + "</small></div>").join("") + "</div></div>";
    html += '<div class="g-hday">' + esc(longDate(day)) + "</div>";

    html += '<div class="g-hwrap"><div class="g-hrows">';
    blocks.forEach(b => {
        const counts = METRICS.map(m => ({ m, n: b.runs.filter(r => r.metric === m).length })).filter(x => x.n > 0);
        const n = b.runs.length;
        let detail;
        if (n) {
            const who = topProcess(samples, b.from, b.to);
            detail = '<span class="g-ev">' + n + (n === 1 ? " spike" : " spikes") + "</span>" +
                '<span class="g-evd">' + counts.map(x => x.n + " " + x.m.label).join(", ") +
                (who ? " &middot; top process: " + esc(who) : "") + "</span>";
        } else {
            detail = '<span class="g-ev g-muted">No events</span>';
        }
        html += '<div class="g-hblock' + (b.open ? " open" : "") + '"><div class="g-hrow' + (n ? " has" : "") + '">' +
            (n ? '<button type="button" class="g-caret" data-key="' + esc(b.key) + '" aria-label="Show spikes">' +
                (b.open ? "&#8964;" : "&rsaquo;") + "</button>" : '<span class="g-caret"></span>') +
            '<span class="g-time">' + hourLabel(b.hour) + "</span>" +
            '<span class="g-dot' + (n ? "" : " off") + '"></span>' + detail + "</div>";
        if (b.open) {
            html += '<div class="g-subs">';
            b.runs.forEach(r => {
                html += '<div class="g-sub"><span class="g-stime">' + clock(r.start) + '</span><span class="g-smetric">' +
                    esc(r.metric.label) + '</span><span class="g-sdetail">peak ' + fmtPeak(r) + " &middot; " + duration(r) +
                    (r.proc ? " &middot; " + esc(r.proc) : "") + "</span></div>";
            });
            html += "</div>";
        }
        html += "</div>";
    });
    html += '</div><div class="g-hcharts" data-cols="' + shown.length + '">' +
        shown.map(m => '<div class="g-hchart">' + chartSvg(samples, m, d0, blocks, total) + "</div>").join("") + "</div></div>";
    html += '<div class="g-note">Spikes: utilization 70% or more, memory 90%, power 90% of limit, temperature 85 °C. ' +
        "Samples every 10 seconds, kept for 14 days. Click the arrow on an hour to see each spike.</div>";
    box.innerHTML = html;

    box.querySelectorAll("[data-day]").forEach(el => el.addEventListener("click", () => {
        hist.day = el.getAttribute("data-day");
        refreshHistory(true);
    }));
    box.querySelectorAll("[data-gpu]").forEach(el => el.addEventListener("click", () => {
        hist.gpu = el.getAttribute("data-gpu");
        renderHistory();
    }));
    box.querySelectorAll("button.g-caret").forEach(el => el.addEventListener("click", () => {
        const k = el.getAttribute("data-key");
        if (hist.expanded.has(k)) hist.expanded.delete(k); else hist.expanded.add(k);
        renderHistory();
    }));
    box.querySelectorAll("input[data-metric]").forEach(cb => cb.addEventListener("change", () => {
        hist.visible[cb.getAttribute("data-metric")] = cb.checked;
        saveVisible();
        renderHistory();
        const dd = document.getElementById("vis-dd");
        if (dd) dd.open = true;
    }));
}

function syncGpuChoices(gpus) {
    if (!gpus.length) return;
    if (!hist.gpu || !gpus.some(g => g.id === hist.gpu)) {
        hist.gpu = gpus[0].id;
        renderHistory();
    }
}

function refreshHistory(force) {
    return loadDays().then(() => {
        const need = hist.day && (force || !hist.samples[hist.day] || hist.day === hist.days[hist.days.length - 1]);
        return need ? loadDay(hist.day) : null;
    }).then(() => { renderHistory(); if (lastLive) renderLive(lastLive); }).catch(ex => showError("Could not read saved history: " + (ex.message || ex)));
}

/* ---------------- start ---------------- */

document.addEventListener("click", ev => {
    document.querySelectorAll("details.g-dd[open]").forEach(dd => { if (!dd.contains(ev.target)) dd.open = false; });
});

// Process names that belong to a systemd service open Cockpit's Services page for it.
document.getElementById("live").addEventListener("click", onAiClick);
document.addEventListener("click", ev => {   // a click anywhere else closes the actions menu
    if (aiMenu !== null && !(ev.target && ev.target.closest && ev.target.closest(".g-kebab-wrap"))) {
        aiMenu = null;
        showAi();
    }
});
document.getElementById("live").addEventListener("click", ev => {
    const a = ev.target.closest ? ev.target.closest("a[data-unit]") : null;
    if (!a) return;
    ev.preventDefault();
    const owner = a.getAttribute("data-owner") === "user" ? "?owner=user" : "";
    if (cockpit.jump) cockpit.jump("/system/services#/" + a.getAttribute("data-unit") + owner);
});

const crumb = document.getElementById("crumb-overview");
if (crumb) {
    crumb.addEventListener("click", ev => {
        ev.preventDefault();
        if (cockpit.jump) cockpit.jump("/system");
    });
}

fetch("gpu-collect.py")
        .then(r => r.text())
        .then(text => {
            collector = text;
            poll();
            setInterval(poll, POLL_MS);
        })
        .catch(ex => showError("Could not load gpu-collect.py: " + ex));

refreshHistory(true);
setInterval(() => {
    if (!document.querySelector("details.g-dd[open]")) refreshHistory(false);
}, HISTORY_REFRESH_MS);
