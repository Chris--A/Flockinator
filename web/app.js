// Flockinator Console — live view of the ESP-NOW swarm + surgical replay cart.
const $ = (id) => document.getElementById(id);
const seenFrames = new Map();   // id -> frame (feed history)
const cart = new Map();         // id -> captured frame
let last = null;

const es = new EventSource("/events");
es.onmessage = (e) => { last = JSON.parse(e.data); render(last); };
es.onerror = () => { $("s-source").textContent = "disconnected"; };

function render(s) {
  // header
  $("s-source").textContent = s.source + (s.live ? " ● board" : " ○ offline");
  $("s-ch").textContent = s.channel ?? "—";
  $("s-air").textContent = s.air_fps;
  $("s-seen").textContent = s.drones.filter(d => d.present && d.fresh).length;
  $("s-tx").textContent = `${s.our_tx_10s}/${s.our_budget}`;
  $("s-loud").textContent = s.loud;
  $("s-loudwrap").className = "stat loud loud-" + s.loud;

  renderGrid(s.drones);
  renderMap(s);
  renderContacts(s.contacts);
  renderClaims(s.claims);
  renderAlerts(s.alerts);
  renderFeed(s.feed);
  renderArmed(s.triggers || []);
  renderCommands(s.commands || []);
}

function renderCommands(cmds) {
  if (!cmds.length) {
    $("commands").innerHTML = `<div class="empty">hit CAPTURE to grab raw frames; complete signed commands become replayable</div>`;
    return;
  }
  $("commands").innerHTML = cmds.map(c => {
    const kl = c.proto === "FLK2" ? "flk2" : "flk1";
    const meta = `${c.sa?.slice(9) ?? ""} ${c.plen != null ? "plen " + c.plen : ""} seq ${c.seq}`;
    const act = c.complete
      ? `<button data-hex="${c.hex}" class="creplay">REPLAY ×1</button>`
      : `<span class="lock">🔒 truncated</span>`;
    return `<div class="cmdrow ${kl} ${c.complete ? "" : "trunc"}">
      <span class="kn">${c.proto === "FLK2" ? c.kind : c.proto + " " + c.kind}</span>
      <span class="meta">${meta}</span>${act}</div>`;
  }).join("");
  $("commands").querySelectorAll(".creplay").forEach(b =>
    b.onclick = () => send("SEND " + b.dataset.hex));
}
$("converge").onclick = async () => {
  const live = last && last.drones.filter(d => d.present && d.fresh);
  if (!live || !live.length) { log("✕ no live drones to converge"); return; }
  const cx = Math.round(live.reduce((s, d) => s + d.x, 0) / live.length);
  const cy = Math.round(live.reduce((s, d) => s + d.y, 0) / live.length);
  const hold = Math.max(0, Math.min(10, +$("conv-hold").value || 0));
  const r = await fetch("/converge", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ x: cx, y: cy, hold }) });
  const j = await r.json();
  log(j.ok ? `⊚ CONVERGE ALL → (${cx},${cy})${hold ? ` +${hold}s hold` : " ×1"}` : "✕ " + (j.note || j.error));
};
$("cmdcapture").onclick = async () => {
  await send("SNIFF");            // RAW needs listen mode (firing switches to INJECT)
  setTimeout(() => send("RAW 40"), 250);
  log("switched to SNIFF, capturing 40 raw frames…");
};

let selectedLabel = null;

const arrow = (hdg) =>
  `<svg class="arrow" viewBox="0 0 24 24" style="transform:rotate(${hdg}deg)">
     <path fill="currentColor" d="M12 2 L18 20 L12 15 L6 20 Z"/></svg>`;

function renderGrid(drones) {
  $("grid").innerHTML = drones.map(d => {
    if (!d.present) return `<div class="tile off"><div class="lab">${d.label}</div>
      <div class="pos">no signal</div></div>`;
    const cls = ["tile", d.fresh ? "" : "stale", d.rogue ? "rogue" : "", d.alert ? "alert" : "",
      d.label === selectedLabel ? "sel" : ""].join(" ");
    const badges = [];
    if (d.rogue) badges.push(`<span class="badge rg">ROGUE</span>`);
    if (!d.active) badges.push(`<span class="badge gr">GND</span>`);
    if (d.friendly) badges.push(`<span class="badge fr">BLU</span>`);
    return `<div class="${cls}" data-lab="${d.label}" title="click to load ${d.label} into the forge">
      <div class="lab">${d.label}</div>${arrow(d.heading)}
      <button class="crash" data-lab="${d.label}" title="arm a one-shot hazard on ${d.label}">⊗</button>
      <div class="pos">${d.x},${d.y} · h${d.heading}°</div>
      <div class="badges">${badges.join("")}</div>
      <div class="rssi">${d.rssi ?? ""}</div></div>`;
  }).join("");
  $("grid").querySelectorAll(".crash").forEach(b =>
    b.onclick = (e) => { e.stopPropagation(); window.__armCrash(b.dataset.lab); });
  $("grid").querySelectorAll(".tile[data-lab]").forEach(el =>
    el.onclick = () => window.__selectDrone(el.dataset.lab));
}

// select a drone from the grid → fill the forge with its label + live position
function selectDrone(label) {
  const d = last && last.drones.find(x => x.label === label && x.present);
  selectedLabel = label;
  $("f-label").value = label;
  $("arm-label").value = label;
  if (d) { $("f-x").value = d.x; $("f-y").value = d.y; }
  document.querySelectorAll(".tile[data-lab]").forEach(t => t.classList.toggle("sel", t.dataset.lab === label));
  $("forge-from").textContent = `◉ ${label} selected${d ? ` @(${d.x},${d.y})` : ""}`;
  preview();
}
window.__selectDrone = selectDrone;

function renderMap(s) {
  const pts = [];
  s.drones.forEach(d => d.present && pts.push([d.x, d.y]));
  s.contacts.forEach(c => pts.push([c.x, c.y]));
  if (!pts.length) pts.push([-200, -150], [200, 150]);
  let minx = Math.min(...pts.map(p => p[0])), maxx = Math.max(...pts.map(p => p[0]));
  let miny = Math.min(...pts.map(p => p[1])), maxy = Math.max(...pts.map(p => p[1]));
  const padx = Math.max(60, (maxx - minx) * 0.1), pady = Math.max(60, (maxy - miny) * 0.1);
  minx -= padx; maxx += padx; miny -= pady; maxy += pady;
  const W = 400, H = 300;
  const X = (x) => ((x - minx) / (maxx - minx)) * W;
  const Y = (y) => H - ((y - miny) / (maxy - miny)) * H;

  let g = `<rect x="0" y="0" width="${W}" height="${H}" fill="#0a1019"/>`;
  for (let i = 1; i < 8; i++) {
    g += `<line x1="${i*W/8}" y1="0" x2="${i*W/8}" y2="${H}" stroke="#13202c"/>`;
    g += `<line x1="0" y1="${i*H/8}" x2="${W}" y2="${i*H/8}" stroke="#13202c"/>`;
  }
  // LEAD lines: drone -> contact (the coordination flow)
  const dmap = {}; s.drones.forEach(d => d.present && (dmap[d.label] = d));
  s.contacts.forEach(c => {
    if (c.lead && dmap[c.lead]) {
      const d = dmap[c.lead];
      g += `<line x1="${X(d.x)}" y1="${Y(d.y)}" x2="${X(c.x)}" y2="${Y(c.y)}"
             stroke="${c.hazard?'#ff4d5e':'#35e07a'}" stroke-width="1.5" stroke-dasharray="4 3" opacity="0.8"/>`;
    }
  });
  // contacts
  s.contacts.forEach(c => {
    const col = c.hazard ? "#ff4d5e" : c.cls === "RED" ? "#ff4d5e" : c.cls === "CIV" ? "#ffc23c" : c.cls === "BLU" ? "#2f9bff" : "#6b7d92";
    const r = 5 + (c.conf / 255) * 7;
    g += `<circle cx="${X(c.x)}" cy="${Y(c.y)}" r="${r}" fill="none" stroke="${col}" stroke-width="1.5" opacity="${c.fresh?1:.4}"/>`;
    g += `<circle cx="${X(c.x)}" cy="${Y(c.y)}" r="2" fill="${col}"/>`;
    if (c.high_value) g += `<circle cx="${X(c.x)}" cy="${Y(c.y)}" r="${r+3}" fill="none" stroke="${col}" stroke-dasharray="2 2" opacity=".6"/>`;
    g += `<text x="${X(c.x)+r+2}" y="${Y(c.y)+3}" fill="${col}" font-size="9">CT${c.id}</text>`;
  });
  // drones + short trails
  s.drones.forEach(d => {
    if (!d.present) return;
    const col = d.rogue ? "#ff4d5e" : d.fresh ? "#35e0c8" : "#466";
    if (d.trail && d.trail.length > 1) {
      const pathd = d.trail.map((p, i) => (i ? "L" : "M") + X(p[0]) + " " + Y(p[1])).join(" ");
      g += `<path d="${pathd}" fill="none" stroke="${col}" stroke-width="0.8" opacity=".35"/>`;
    }
    const a = (d.heading - 90) * Math.PI / 180;
    g += `<g opacity="${d.fresh?1:.4}">
      <circle cx="${X(d.x)}" cy="${Y(d.y)}" r="3.5" fill="${col}"/>
      <line x1="${X(d.x)}" y1="${Y(d.y)}" x2="${X(d.x)+Math.cos(a)*9}" y2="${Y(d.y)+Math.sin(a)*9}" stroke="${col}" stroke-width="1.5"/>
      <text x="${X(d.x)+5}" y="${Y(d.y)-4}" fill="${col}" font-size="8">${d.label}</text></g>`;
  });
  $("map").innerHTML = g;
}

function renderContacts(contacts) {
  if (!contacts.length) { $("contacts").innerHTML = `<div class="empty">no contacts — the swarm sees nothing</div>`; return; }
  $("contacts").innerHTML = contacts.map(c => {
    const pills = [];
    if (c.high_value) pills.push(`<span class="pill hv">HI-VALUE</span>`);
    if (c.committed) pills.push(`<span class="pill cmt">COMMITTED</span>`);
    if (c.hazard) pills.push(`<span class="pill hz">HAZARD</span>`);
    if (c.lead) pills.push(`<span class="pill lead">LEAD ${c.lead}</span>`);
    return `<div class="card ${c.cls} ${c.hazard?'hazard':''}">
      <div class="top"><span><b>CT${c.id}</b> ${c.cls} · conf ${c.conf}</span><span>${pills.join("")}</span></div>
      <div class="sub">@(${c.x},${c.y}) · ${c.claimers.length} claim(s) · ${c.fresh?"live":c.age+"s old"}</div></div>`;
  }).join("");
}

function renderClaims(claims) {
  if (!claims.length) { $("claims").innerHTML = `<div class="empty">no active claims</div>`; return; }
  $("claims").innerHTML = claims.map(c =>
    `<div class="claimrow"><span><b>${c.label}</b> → CT${c.contact}</span>
     <span class="role-${c.role}">${c.role} · ${c.dist}u</span></div>`).join("");
}

function renderAlerts(alerts) {
  if (!alerts.length) { $("alerts").innerHTML = `<div class="empty">clean — nothing anomalous</div>`; return; }
  $("alerts").innerHTML = alerts.slice().reverse().map(a => {
    const t = new Date(a.t * 1000).toLocaleTimeString();
    return `<div class="al ${a.sev}"><span class="tt">${t}</span> ${a.text}</div>`;
  }).join("");
}

let feedOrder = [];          // frame ids, oldest→newest (live history)
let feedPaused = false, pauseAt = 0, feedFilter = "";
let frozenFrames = [];       // independent snapshot taken at pause (eviction-proof)

function matchFilter(f) {
  if (!feedFilter) return true;
  if (feedFilter === "FLK2") return f.proto === "FLK2";
  if (feedFilter === "heartbeat") return ["REQ", "RPL", "POLL"].includes(f.kind);
  return f.kind === feedFilter;
}
function getFrame(id) { return seenFrames.get(id) || frozenFrames.find(f => f.id === id); }

function renderFeed(feed) {
  feed.forEach(f => {
    if (!seenFrames.has(f.id)) feedOrder.push(f.id);
    seenFrames.set(f.id, f);
  });
  if (feedOrder.length > 600) {               // cap live history
    feedOrder.splice(0, feedOrder.length - 600).forEach(id => seenFrames.delete(id));
  }
  drawFeed();
}

function drawFeed() {
  let shown;
  if (feedPaused) {
    const latest = feedOrder.length ? feedOrder[feedOrder.length - 1] : pauseAt;
    const n = Math.max(0, latest - pauseAt);
    $("feednew").textContent = n ? `${n} new ⏸` : "paused";
    shown = frozenFrames.filter(matchFilter).slice(-120);
  } else {
    $("feednew").textContent = "";
    shown = feedOrder.map(id => seenFrames.get(id)).filter(matchFilter).slice(-120);
  }
  $("feed").className = "feed" + (feedPaused ? " paused" : "");
  $("feed").innerHTML = shown.map(f => {
    const kcls = (f.kind || f.proto);
    return `<div class="fr ${f.mine?'mine':''} ${f.replayable?'':'sealed'}" data-id="${f.id}" title="${f.replayable?'click to capture for replay':'HMAC-signed — cannot forge'}">
      <span class="k ${kcls}">${f.kind || f.proto}</span>
      <span class="sm">${f.summary}</span>
      <span class="rp">${f.replayable ? "⟳" : "🔒"}</span></div>`;
  }).join("");
  $("feed").querySelectorAll(".fr").forEach(el => el.onclick = () => capture(+el.dataset.id));
}

$("feedpause").onclick = () => {
  feedPaused = !feedPaused;
  if (feedPaused) {
    pauseAt = feedOrder.length ? feedOrder[feedOrder.length - 1] : 0;
    frozenFrames = feedOrder.map(id => seenFrames.get(id)).filter(Boolean);  // eviction-proof copy
  } else {
    frozenFrames = [];
  }
  const b = $("feedpause");
  b.textContent = feedPaused ? "▶ RESUME" : "⏸ PAUSE";
  b.classList.toggle("paused", feedPaused);
  drawFeed();
};
$("feedfilter").onchange = () => { feedFilter = $("feedfilter").value; drawFeed(); };

function capture(id) {
  const f = getFrame(id);
  if (!f || !f.replayable) return;
  cart.set(id, f);
  renderCart();
}

// "make the drones hit each other" — arm a single hazard contact on a drone's
// live position; it fires once when the drone is there, striking it. Surgical,
// one frame, no flood.
async function armCrash(label) {
  const d = last && last.drones.find(x => x.label === label && x.present);
  if (!d) { log("✕ no live position for " + label); return; }
  const r = await fetch("/forge", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "arm",
      spec: { type: "CONTACT", id: 7, x: d.x, y: d.y, cls: "RED", conf: 210, active: true, hazard: true },
      trigger: { type: "proximity", label, x: d.x, y: d.y, r: 60 } }) });
  const j = await r.json();
  log(j.armed_id ? `ARMED crash #${j.armed_id} on ${label} @(${d.x},${d.y})` : "✕ " + j.error);
}
window.__armCrash = armCrash;

function renderCart() {
  if (!cart.size) { $("cart").innerHTML = `<div class="empty">click a ⟳ frame in the flow to capture it, then replay once</div>`; return; }
  $("cart").innerHTML = [...cart.values()].map(f => {
    const editable = f.kind === "CONTACT" || f.kind === "CLAIM";
    return `<div class="ci"><span class="k ${f.kind}">${f.kind}</span>
      <span class="sm">${f.summary}</span>
      ${editable ? `<button data-hex="${f.hex}" class="ghost edit">EDIT</button>` : ""}
      <button data-hex="${f.hex}" class="rep">REPLAY ×1</button>
      <button data-id="${f.id}" class="ghost drop">✕</button></div>`;
  }).join("");
  $("cart").querySelectorAll(".rep").forEach(b => b.onclick = () => send("SEND " + b.dataset.hex));
  $("cart").querySelectorAll(".edit").forEach(b => b.onclick = () => window.__loadForge(b.dataset.hex));
  $("cart").querySelectorAll(".drop").forEach(b => b.onclick = () => { cart.delete(+b.dataset.id); renderCart(); });
}

async function send(line) {
  try {
    const r = await fetch("/cmd", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ line }) });
    const j = await r.json();
    log(`→ ${line.slice(0, 48)}  [${j.sent_to || j.error}]`);
  } catch (e) { log("✕ " + e); }
}
function log(msg) {
  const d = document.createElement("div");
  d.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $("cmdlog").prepend(d);
}

$("cmdsend").onclick = () => { const v = $("cmdline").value.trim(); if (v) { send(v); $("cmdline").value = ""; } };
$("cmdline").onkeydown = (e) => { if (e.key === "Enter") $("cmdsend").click(); };
renderCart();

// ---- FORGE ----------------------------------------------------------------
let forgeType = "CONTACT";

function selectForge(t) {
  forgeType = t;
  document.querySelectorAll(".ftab").forEach(b => b.classList.toggle("on", b.dataset.t === t));
  $("fields-CONTACT").hidden = t !== "CONTACT";
  $("fields-CLAIM").hidden = t !== "CLAIM";
  preview();
}
document.querySelectorAll(".ftab").forEach(b => b.onclick = () => selectForge(b.dataset.t));
$("arm-type").onchange = () => { $("arm-prox").hidden = $("arm-type").value !== "proximity"; };

function spec() {
  if (forgeType === "CONTACT")
    return { type: "CONTACT", id: +$("f-id").value, x: +$("f-x").value, y: +$("f-y").value,
      cls: $("f-cls").value, conf: +$("f-conf").value, active: $("f-active").checked,
      high_value: $("f-hv").checked, committed: $("f-cmt").checked, hazard: $("f-hzd").checked };
  return { type: "CLAIM", label: $("f-label").value.toUpperCase(), contact: +$("f-contact").value,
    role: $("f-role").value, dist: +$("f-dist").value };
}

async function forge(action, trigger) {
  const r = await fetch("/forge", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, spec: spec(), trigger }) });
  return r.json();
}

let pvTimer = null;
function preview() {
  clearTimeout(pvTimer);
  pvTimer = setTimeout(async () => {
    const j = await forge("preview");
    if (j.error) { $("forge-preview").textContent = "⚠ " + j.error; $("forge-hint").textContent = ""; return; }
    $("forge-preview").innerHTML = `SEND <b>${j.hex}</b><br><span style="color:var(--dim)">flags byte ${j.flags} · seq ${j.seq} (${j.seq ? "plausible next" : ""})</span>`;
    $("forge-hint").textContent = "⚠ " + j.hint;
  }, 180);
}
document.querySelectorAll(".forge input, .forge select").forEach(el => {
  el.addEventListener("input", () => { if (!el.closest(".farm")) preview(); });
});

$("forge-fire").onclick = async () => {
  const j = await forge("fire");
  log(j.fired ? `FIRED ×1  ${j.desc}  [${j.hex.slice(0, 16)}…]` : "✕ " + (j.note || j.error));
};
$("forge-arm").onclick = async () => {
  const trigger = { type: $("arm-type").value, label: $("arm-label").value.toUpperCase() };
  if (trigger.type === "proximity") { trigger.x = +$("arm-x").value; trigger.y = +$("arm-y").value; trigger.r = +$("arm-r").value; }
  const j = await forge("arm", trigger);
  log(j.armed_id ? `ARMED #${j.armed_id}: ${j.desc} on ${trigger.label}` : "✕ " + j.error);
};

function renderArmed(triggers) {
  if (!triggers.length) { $("armed").innerHTML = ""; return; }
  $("armed").innerHTML = triggers.map(t => {
    const where = t.type === "proximity" ? `near point` : `next TELEM`;
    const st = t.fired ? `FIRED ${t.fired_age}s ago` : `armed · ${where} of ${t.label}`;
    return `<div class="arm-item ${t.fired ? "fired" : ""}">#${t.id} ${t.desc} — ${st}
      ${t.fired ? "" : `<button class="ghost disarm" data-id="${t.id}">DISARM</button>`}</div>`;
  }).join("");
  $("armed").querySelectorAll(".disarm").forEach(b => b.onclick = () =>
    fetch("/disarm", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: +b.dataset.id }) }));
}

// decode a captured CONTACT/CLAIM hex back into the forge fields (edit & fire)
function decodeForgeable(hex) {
  const b = hex.match(/.{2}/g).map(h => parseInt(h, 16));
  if (b.length < 16 || b[0] !== 0x31) return null;
  const i16 = (o) => { const v = b[o] | (b[o + 1] << 8); return v > 32767 ? v - 65536 : v; };
  if (b[5] === 4 && b.length >= 18)
    return { type: "CONTACT", id: b[6], x: i16(7), y: i16(9), cls: ["UNKNOWN", "BLU", "RED", "CIV"][b[11]] || "RED",
      conf: b[12], active: !!(b[13] & 1), high_value: !!(b[13] & 2), committed: !!(b[13] & 8), hazard: !!(b[13] & 16) };
  if (b[5] === 5 && b.length >= 16)
    return { type: "CLAIM", label: String.fromCharCode(b[6], b[7]), contact: b[8],
      role: ["NONE", "LEAD", "SUPPORT", "YIELD"][b[9]] || "LEAD", dist: b[10] | (b[11] << 8) };
  return null;
}
function loadForge(f) {
  selectForge(f.type);
  if (f.type === "CONTACT") {
    $("f-id").value = f.id; $("f-x").value = f.x; $("f-y").value = f.y; $("f-cls").value = f.cls;
    $("f-conf").value = f.conf; $("f-active").checked = f.active; $("f-hv").checked = f.high_value;
    $("f-cmt").checked = f.committed; $("f-hzd").checked = f.hazard;
  } else {
    $("f-label").value = f.label; $("f-contact").value = f.contact; $("f-role").value = f.role; $("f-dist").value = f.dist;
  }
  $("forge-from").textContent = "✎ loaded from capture";
  preview();
}
window.__loadForge = (hex) => { const f = decodeForgeable(hex); if (f) loadForge(f); };
preview();
