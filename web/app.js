// Flockinator Console — live view of the ESP-NOW swarm + surgical replay cart.
const $ = (id) => document.getElementById(id);
const seenFrames = new Map();   // id -> frame (feed history)
const cart = new Map();         // id -> captured frame
let last = null;

// --- render coalescing -----------------------------------------------------
// SSE pushes ~5x/s. Instead of re-rendering on every message (which tore down
// and rebuilt the DOM mid-interaction — the flicker and the dropped clicks),
// we keep only the newest state and paint it once per animation frame.
let pending = null, rafId = 0;
const es = new EventSource("/events");
es.onmessage = (e) => { pending = JSON.parse(e.data); schedule(); };
es.onerror = () => { $("s-source").textContent = "disconnected"; };
function schedule() {
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    const s = pending; pending = null;
    if (s) { last = s; render(s); }
  });
}

// only touch innerHTML when the markup actually changed → no needless repaints
const _htmlCache = new Map();
function setHTML(id, html) {
  if (_htmlCache.get(id) === html) return;
  _htmlCache.set(id, html);
  $(id).innerHTML = html;
}

function render(s) {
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

// ---- GRID (in-place, keyed by label) --------------------------------------
// Tiles are built once and then updated field-by-field, so the nodes you click
// never get replaced out from under you.
let tileEls = {};
const arrowPath = `<path fill="currentColor" d="M12 2 L18 20 L12 15 L6 20 Z"/>`;

function buildTile(d) {
  const el = document.createElement("div");
  el.className = "tile";
  el.dataset.lab = d.label;
  el.innerHTML =
    `<div class="lab">${d.label}</div>` +
    `<svg class="arrow" viewBox="0 0 24 24">${arrowPath}</svg>` +
    `<button class="crash" data-lab="${d.label}" title="arm a one-shot hazard on ${d.label}">⊗</button>` +
    `<div class="pos"></div><div class="badges"></div><div class="rssi"></div>`;
  return el;
}

function updateTile(el, d) {
  const pos = el.querySelector(".pos"), arr = el.querySelector(".arrow"),
        bad = el.querySelector(".badges"), rssi = el.querySelector(".rssi"),
        crash = el.querySelector(".crash");
  if (!d.present) {
    if (el.className !== "tile off") el.className = "tile off";
    if (pos.textContent !== "no signal") pos.textContent = "no signal";
    arr.style.display = "none"; crash.style.display = "none";
    if (bad._h) { bad._h = ""; bad.innerHTML = ""; }
    rssi.textContent = "";
    return;
  }
  arr.style.display = ""; crash.style.display = "";
  const cls = ["tile", d.fresh ? "" : "stale", d.rogue ? "rogue" : "",
    d.alert ? "alert" : "", d.label === selectedLabel ? "sel" : ""].filter(Boolean).join(" ");
  if (el.className !== cls) el.className = cls;
  const tf = `rotate(${d.heading}deg)`;
  if (arr.style.transform !== tf) arr.style.transform = tf;
  const ptxt = `${d.x},${d.y} · h${d.heading}°`;
  if (pos.textContent !== ptxt) pos.textContent = ptxt;
  const badges = [];
  if (d.rogue) badges.push(`<span class="badge rg">ROGUE</span>`);
  if (!d.active) badges.push(`<span class="badge gr">GND</span>`);
  if (d.friendly) badges.push(`<span class="badge fr">BLU</span>`);
  const bh = badges.join("");
  if (bad._h !== bh) { bad._h = bh; bad.innerHTML = bh; }
  const rtxt = d.rssi != null ? String(d.rssi) : "";
  if (rssi.textContent !== rtxt) rssi.textContent = rtxt;
}

function renderGrid(drones) {
  const g = $("grid");
  if (g.childElementCount !== drones.length) {
    g.innerHTML = ""; tileEls = {};
    drones.forEach(d => { const el = buildTile(d); tileEls[d.label] = el; g.appendChild(el); });
  }
  drones.forEach(d => updateTile(tileEls[d.label], d));
}

// delegated clicks survive re-renders because the listener lives on #grid
$("grid").addEventListener("click", (e) => {
  const c = e.target.closest(".crash");
  if (c) { e.stopPropagation(); armCrash(c.dataset.lab); return; }
  const t = e.target.closest(".tile[data-lab]");
  if (t) selectDrone(t.dataset.lab);
});

// select a drone → it becomes the current target
let selectedLabel = null;
function selectDrone(label) {
  const d = last && last.drones.find(x => x.label === label && x.present);
  selectedLabel = label;
  $("f-label").value = label;
  $("arm-label").value = label;
  if (d) { $("f-x").value = d.x; $("f-y").value = d.y; }
  document.querySelectorAll(".tile[data-lab]").forEach(t => t.classList.toggle("sel", t.dataset.lab === label));
  $("forge-from").textContent = `◉ ${label} selected${d ? ` @(${d.x},${d.y})` : ""}`;
  // clicking a drone also drops the current placeable action onto it
  if (d && activeAction && ACTIONS[activeAction].place) setTarget(d.x, d.y);
  else updateActionUI();
  preview();
}

// ---- MAP -------------------------------------------------------------------
let mapT = null;   // last-rendered transform, for click → world-coord mapping
function renderMap(s) {
  const pts = [];
  s.drones.forEach(d => d.present && pts.push([d.x, d.y]));
  s.contacts.forEach(c => pts.push([c.x, c.y]));
  if (targetXY && activeAction && ACTIONS[activeAction] && ACTIONS[activeAction].place)
    pts.push([targetXY.x, targetXY.y]);
  if (!pts.length) pts.push([-200, -150], [200, 150]);
  let minx = Math.min(...pts.map(p => p[0])), maxx = Math.max(...pts.map(p => p[0]));
  let miny = Math.min(...pts.map(p => p[1])), maxy = Math.max(...pts.map(p => p[1]));
  const padx = Math.max(60, (maxx - minx) * 0.1), pady = Math.max(60, (maxy - miny) * 0.1);
  minx -= padx; maxx += padx; miny -= pady; maxy += pady;
  const W = 400, H = 300;
  const X = (x) => ((x - minx) / (maxx - minx)) * W;
  const Y = (y) => H - ((y - miny) / (maxy - miny)) * H;
  mapT = { minx, maxx, miny, maxy, W, H };

  let g = `<rect x="0" y="0" width="${W}" height="${H}" fill="#0a1019"/>`;
  for (let i = 1; i < 8; i++) {
    g += `<line x1="${i*W/8}" y1="0" x2="${i*W/8}" y2="${H}" stroke="#13202c"/>`;
    g += `<line x1="0" y1="${i*H/8}" x2="${W}" y2="${i*H/8}" stroke="#13202c"/>`;
  }
  const dmap = {}; s.drones.forEach(d => d.present && (dmap[d.label] = d));
  s.contacts.forEach(c => {
    if (c.lead && dmap[c.lead]) {
      const d = dmap[c.lead];
      g += `<line x1="${X(d.x)}" y1="${Y(d.y)}" x2="${X(c.x)}" y2="${Y(c.y)}"
             stroke="${c.hazard?'#ff4d5e':'#35e07a'}" stroke-width="1.5" stroke-dasharray="4 3" opacity="0.8"/>`;
    }
  });
  s.contacts.forEach(c => {
    const col = c.hazard ? "#ff4d5e" : c.cls === "RED" ? "#ff4d5e" : c.cls === "CIV" ? "#ffc23c" : c.cls === "BLU" ? "#2f9bff" : "#6b7d92";
    const r = 5 + (c.conf / 255) * 7;
    g += `<circle cx="${X(c.x)}" cy="${Y(c.y)}" r="${r}" fill="none" stroke="${col}" stroke-width="1.5" opacity="${c.fresh?1:.4}"/>`;
    g += `<circle cx="${X(c.x)}" cy="${Y(c.y)}" r="2" fill="${col}"/>`;
    if (c.high_value) g += `<circle cx="${X(c.x)}" cy="${Y(c.y)}" r="${r+3}" fill="none" stroke="${col}" stroke-dasharray="2 2" opacity=".6"/>`;
    g += `<text x="${X(c.x)+r+2}" y="${Y(c.y)+3}" fill="${col}" font-size="9">CT${c.id}</text>`;
  });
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
  // target crosshair for the active point-and-click action
  if (targetXY && activeAction && ACTIONS[activeAction] && ACTIONS[activeAction].place) {
    const tx = X(targetXY.x), ty = Y(targetXY.y);
    g += `<circle cx="${tx}" cy="${ty}" r="11" fill="none" stroke="#ffd24a" stroke-width="1.5"/>
      <line x1="${tx-15}" y1="${ty}" x2="${tx+15}" y2="${ty}" stroke="#ffd24a" stroke-width="1"/>
      <line x1="${tx}" y1="${ty-15}" x2="${tx}" y2="${ty+15}" stroke="#ffd24a" stroke-width="1"/>
      <text x="${tx+13}" y="${ty-8}" fill="#ffd24a" font-size="9">target</text>`;
  }
  $("map").innerHTML = g;
}

// click the map → world coordinates → set the action's target point
$("map").addEventListener("click", (e) => {
  if (!activeAction || !ACTIONS[activeAction].place || !mapT) return;
  const svg = $("map");
  const pt = svg.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY;
  const loc = pt.matrixTransform(svg.getScreenCTM().inverse());  // → viewBox coords
  const wx = Math.round(mapT.minx + (loc.x / mapT.W) * (mapT.maxx - mapT.minx));
  const wy = Math.round(mapT.miny + ((mapT.H - loc.y) / mapT.H) * (mapT.maxy - mapT.miny));
  setTarget(wx, wy);
});

function renderContacts(contacts) {
  if (!contacts.length) { setHTML("contacts", `<div class="empty">no contacts — the swarm sees nothing</div>`); return; }
  setHTML("contacts", contacts.map(c => {
    const pills = [];
    if (c.high_value) pills.push(`<span class="pill hv">HI-VALUE</span>`);
    if (c.committed) pills.push(`<span class="pill cmt">COMMITTED</span>`);
    if (c.hazard) pills.push(`<span class="pill hz">HAZARD</span>`);
    if (c.lead) pills.push(`<span class="pill lead">LEAD ${c.lead}</span>`);
    return `<div class="card ${c.cls} ${c.hazard?'hazard':''}">
      <div class="top"><span><b>CT${c.id}</b> ${c.cls} · conf ${c.conf}</span><span>${pills.join("")}</span></div>
      <div class="sub">@(${c.x},${c.y}) · ${c.claimers.length} claim(s) · ${c.fresh?"live":c.age+"s old"}</div></div>`;
  }).join(""));
}

function renderClaims(claims) {
  if (!claims.length) { setHTML("claims", `<div class="empty">no active claims</div>`); return; }
  setHTML("claims", claims.map(c =>
    `<div class="claimrow"><span><b>${c.label}</b> → CT${c.contact}</span>
     <span class="role-${c.role}">${c.role} · ${c.dist}u</span></div>`).join(""));
}

function renderAlerts(alerts) {
  if (!alerts.length) { setHTML("alerts", `<div class="empty">clean — nothing anomalous</div>`); return; }
  setHTML("alerts", alerts.slice().reverse().map(a => {
    const t = new Date(a.t * 1000).toLocaleTimeString();
    return `<div class="al ${a.sev}"><span class="tt">${t}</span> ${a.text}</div>`;
  }).join(""));
}

// ---- FEED ------------------------------------------------------------------
let feedOrder = [];
let feedPaused = false, pauseAt = 0, feedFilter = "";
let frozenFrames = [];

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
  if (feedOrder.length > 600) {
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
  $("feed").classList.toggle("paused", feedPaused);
  setHTML("feed", shown.map(f => {
    const kcls = (f.kind || f.proto);
    return `<div class="fr ${f.mine?'mine':''} ${f.replayable?'':'sealed'}" data-id="${f.id}" title="${f.replayable?'click to capture for replay':'HMAC-signed — cannot forge'}">
      <span class="k ${kcls}">${f.kind || f.proto}</span>
      <span class="sm">${f.summary}</span>
      <span class="rp">${f.replayable ? "⟳" : "🔒"}</span></div>`;
  }).join(""));
}

$("feed").addEventListener("click", (e) => {
  const el = e.target.closest(".fr"); if (el) capture(+el.dataset.id);
});
$("feedpause").onclick = () => {
  feedPaused = !feedPaused;
  if (feedPaused) {
    pauseAt = feedOrder.length ? feedOrder[feedOrder.length - 1] : 0;
    frozenFrames = feedOrder.map(id => seenFrames.get(id)).filter(Boolean);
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

// ---- CART ------------------------------------------------------------------
function renderCart() {
  if (!cart.size) { setHTML("cart", `<div class="empty">click a ⟳ frame in the flow to capture it, then replay once</div>`); return; }
  setHTML("cart", [...cart.values()].map(f => {
    const editable = f.kind === "CONTACT" || f.kind === "CLAIM";
    return `<div class="ci"><span class="k ${f.kind}">${f.kind}</span>
      <span class="sm">${f.summary}</span>
      ${editable ? `<button data-hex="${f.hex}" class="ghost edit">EDIT</button>` : ""}
      <button data-hex="${f.hex}" class="rep">REPLAY ×1</button>
      <button data-id="${f.id}" class="ghost drop">✕</button></div>`;
  }).join(""));
}
$("cart").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.classList.contains("rep")) send("SEND " + b.dataset.hex);
  else if (b.classList.contains("edit")) window.__loadForge(b.dataset.hex);
  else if (b.classList.contains("drop")) { cart.delete(+b.dataset.id); renderCart(); }
});

// ---- COMMANDER FRAMES ------------------------------------------------------
function renderCommands(cmds) {
  if (!cmds.length) {
    setHTML("commands", `<div class="empty">hit CAPTURE to grab raw frames; complete signed commands become replayable</div>`);
    return;
  }
  setHTML("commands", cmds.map(c => {
    const kl = c.proto === "FLK2" ? "flk2" : "flk1";
    const meta = `${c.sa?.slice(9) ?? ""} ${c.plen != null ? "plen " + c.plen : ""} seq ${c.seq}`;
    const act = c.complete
      ? `<button data-hex="${c.hex}" class="creplay">REPLAY ×1</button>`
      : `<span class="lock">🔒 truncated</span>`;
    return `<div class="cmdrow ${kl} ${c.complete ? "" : "trunc"}">
      <span class="kn">${c.proto === "FLK2" ? c.kind : c.proto + " " + c.kind}</span>
      <span class="meta">${meta}</span>${act}</div>`;
  }).join(""));
}
$("commands").addEventListener("click", (e) => {
  const b = e.target.closest(".creplay"); if (b) send("SEND " + b.dataset.hex);
});
$("cmdcapture").onclick = async () => {
  await send("SNIFF");
  setTimeout(() => send("RAW 40"), 250);
  log("switched to SNIFF, capturing 40 raw frames…");
};

// ---- raw command box -------------------------------------------------------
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

// ===========================================================================
// SWARM ACTIONS — point-and-click layer over the raw /forge spec.
// Each action builds a CONTACT spec under the hood; placement comes from a map
// click (or a drone tile), not typed coordinates.
// ===========================================================================
async function postForge(action, specObj, trigger) {
  const r = await fetch("/forge", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, spec: specObj, trigger }) });
  return r.json();
}

// pick a point well outside the current swarm so it's lured past return fuel
function farPoint() {
  const live = (last && last.drones || []).filter(d => d.present);
  if (!live.length) return [700, 500];
  const cx = live.reduce((s, d) => s + d.x, 0) / live.length;
  const cy = live.reduce((s, d) => s + d.y, 0) / live.length;
  const maxr = Math.max(120, ...live.map(d => Math.hypot(d.x - cx, d.y - cy)));
  return [Math.round(cx + maxr * 3 + 200), Math.round(cy + maxr * 2 + 150)];
}

const ACTIONS = {
  decoy: { place: true, label: "Decoy",
    blurb: "Drops a plausible target where you click. Nearby drones peel off to investigate — the gentlest nudge.",
    spec: (x, y) => ({ type: "CONTACT", id: 1, x, y, cls: "RED", conf: 170, active: true }) },
  priority: { place: true, label: "Priority target",
    blurb: "A high-value, committed target. The whole swarm converges on it and can't be stood down.",
    spec: (x, y) => ({ type: "CONTACT", id: 2, x, y, cls: "RED", conf: 220, active: true, high_value: true, committed: true }) },
  mine: { place: true, canArm: true, label: "Danger zone",
    blurb: "A hazard. Any drone that reaches it is struck down. Drop it on top of a drone to hit now, or arm it in a drone's path.",
    spec: (x, y) => ({ type: "CONTACT", id: 3, x, y, cls: "RED", conf: 210, active: true, hazard: true }) },
  strand: { place: false, label: "Strand swarm",
    blurb: "A committed high-value target placed far outside the patrol. The swarm chases it out past its return fuel.",
    spec: () => { const [x, y] = farPoint(); return { type: "CONTACT", id: 4, x, y, cls: "RED", conf: 255, active: true, high_value: true, committed: true }; } },
  crash: { place: false, needDrone: true, label: "Crash a drone",
    blurb: "Arms a one-shot hazard on the selected drone's own position — it strikes the next time the drone is there." },
  converge: { place: false, hold: true, label: "Converge all",
    blurb: "One committed hazard at the swarm's centre. Every drone converges and collides, then respawns. Optional short hold." },
};

let activeAction = null;
let targetXY = null;

function selectAction(key) {
  activeAction = key;
  document.querySelectorAll(".qa").forEach(b => b.classList.toggle("on", b.dataset.act === key));
  updateActionUI();
}
function setTarget(x, y) {
  targetXY = { x, y };
  updateActionUI();
  if (last) renderMap(last);
}
function actionReady() {
  const a = ACTIONS[activeAction]; if (!a) return false;
  if (a.needDrone && !selectedLabel) return false;
  if (a.place && !targetXY) return false;
  if (a.canArm && $("qa-arm").checked && !selectedLabel) return false;
  return true;
}

let qaHintT = null;
function fetchQaHint(a) {
  clearTimeout(qaHintT);
  qaHintT = setTimeout(async () => {
    try {
      const j = await postForge("preview", a.spec(targetXY && targetXY.x, targetXY && targetXY.y));
      if (activeAction && ACTIONS[activeAction] === a) $("qa-hint").textContent = j.hint ? "⚠ " + j.hint : "";
    } catch (e) {}
  }, 150);
}

function updateActionUI() {
  const a = activeAction && ACTIONS[activeAction];
  const chip = $("qa-target-chip");
  $("mapwrap").classList.toggle("placing", !!(a && a.place));
  if (!a) {
    $("qa-detail").textContent = "Choose an action above.";
    $("qa-fire").disabled = true;
    $("qa-arm-wrap").hidden = true; $("qa-hold-wrap").hidden = true;
    $("qa-hint").textContent = "";
    chip.textContent = "pick a drone or click the map";
    return;
  }
  $("qa-detail").textContent = a.blurb;
  $("qa-arm-wrap").hidden = !a.canArm;
  $("qa-hold-wrap").hidden = !a.hold;

  if (a.place) chip.textContent = targetXY ? `◎ target (${targetXY.x}, ${targetXY.y})` : "→ click the map (or a drone) to place";
  else if (a.needDrone) chip.textContent = selectedLabel ? `◉ ${selectedLabel} selected` : "→ click a drone tile to select it";
  else chip.textContent = a.hold ? "swarm centre (auto)" : "placed far from the swarm (auto)";

  const arming = a.canArm && $("qa-arm").checked;
  const fire = $("qa-fire");
  fire.disabled = !actionReady();
  fire.textContent = activeAction === "crash" ? "⊗ ARM" : arming ? "ARM" : (activeAction === "converge" ? "⊚ FIRE" : "FIRE ×1");
  fire.classList.toggle("danger", activeAction === "converge" || activeAction === "crash" || a.hazard);

  if (activeAction === "converge") $("qa-hint").textContent = "⚠ Mass-crash — every drone drops at once. A hold re-sends (capped) and pushes NOISE toward LOUD.";
  else if (activeAction === "crash") $("qa-hint").textContent = "⚠ A target that appears on top of a node is a blatant signature.";
  else if (arming && !selectedLabel) $("qa-hint").textContent = "⚠ Select a drone first — the mine fires when that drone reaches the spot.";
  else if (actionReady()) fetchQaHint(a);
  else $("qa-hint").textContent = "";
}

document.querySelectorAll(".qa").forEach(b => b.onclick = () => selectAction(b.dataset.act));
$("qa-arm").onchange = updateActionUI;

$("qa-fire").onclick = async () => {
  const a = ACTIONS[activeAction];
  if (!a || $("qa-fire").disabled) return;
  if (activeAction === "converge") return doConverge();
  if (activeAction === "crash") return armCrash(selectedLabel);
  const sp = a.spec(targetXY && targetXY.x, targetXY && targetXY.y);
  if (a.canArm && $("qa-arm").checked) {
    const trigger = { type: "proximity", label: selectedLabel, x: sp.x, y: sp.y, r: 60 };
    const j = await postForge("arm", sp, trigger);
    log(j.armed_id ? `ARMED ${a.label} #${j.armed_id} — fires when ${selectedLabel} reaches (${sp.x},${sp.y})` : "✕ " + j.error);
  } else {
    const j = await postForge("fire", sp);
    log(j.fired ? `FIRED ×1 · ${a.label} @(${sp.x},${sp.y})` : "✕ " + (j.note || j.error));
  }
};

async function doConverge() {
  const live = last && last.drones.filter(d => d.present && d.fresh);
  if (!live || !live.length) { log("✕ no live drones to converge"); return; }
  const cx = Math.round(live.reduce((s, d) => s + d.x, 0) / live.length);
  const cy = Math.round(live.reduce((s, d) => s + d.y, 0) / live.length);
  const hold = Math.max(0, Math.min(10, +$("conv-hold").value || 0));
  const r = await fetch("/converge", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ x: cx, y: cy, hold }) });
  const j = await r.json();
  log(j.ok ? `⊚ CONVERGE ALL → (${cx},${cy})${hold ? ` +${hold}s hold` : " ×1"}` : "✕ " + (j.note || j.error));
}

// "make the drones hit each other" — arm a single hazard on a drone's live
// position; it fires once when the drone is there. Surgical, one frame.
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

function renderArmed(triggers) {
  if (!triggers.length) { setHTML("armed", ""); return; }
  setHTML("armed", triggers.map(t => {
    const where = t.type === "proximity" ? `near point` : `next TELEM`;
    const st = t.fired ? `FIRED ${t.fired_age}s ago` : `armed · ${where} of ${t.label}`;
    return `<div class="arm-item ${t.fired ? "fired" : ""}">#${t.id} ${t.desc} — ${st}
      ${t.fired ? "" : `<button class="ghost disarm" data-id="${t.id}">DISARM</button>`}</div>`;
  }).join(""));
}
$("armed").addEventListener("click", (e) => {
  const b = e.target.closest(".disarm"); if (!b) return;
  fetch("/disarm", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: +b.dataset.id }) });
});

// ===========================================================================
// ADVANCED — raw frame builder (unchanged engine; now behind the <details>)
// ===========================================================================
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

let pvTimer = null;
function preview() {
  clearTimeout(pvTimer);
  pvTimer = setTimeout(async () => {
    const j = await postForge("preview", spec());
    if (j.error) { $("forge-preview").textContent = "⚠ " + j.error; $("forge-hint").textContent = ""; return; }
    $("forge-preview").innerHTML = `SEND <b>${j.hex}</b><br><span style="color:var(--dim)">flags byte ${j.flags} · seq ${j.seq} (${j.seq ? "plausible next" : ""})</span>`;
    $("forge-hint").textContent = "⚠ " + j.hint;
  }, 180);
}
document.querySelectorAll(".forge input, .forge select").forEach(el => {
  el.addEventListener("input", () => { if (!el.closest(".farm")) preview(); });
});
$("forge-fire").onclick = async () => {
  const j = await postForge("fire", spec());
  log(j.fired ? `FIRED ×1  ${j.desc}  [${j.hex.slice(0, 16)}…]` : "✕ " + (j.note || j.error));
};
$("forge-arm").onclick = async () => {
  const trigger = { type: $("arm-type").value, label: $("arm-label").value.toUpperCase() };
  if (trigger.type === "proximity") { trigger.x = +$("arm-x").value; trigger.y = +$("arm-y").value; trigger.r = +$("arm-r").value; }
  const j = await postForge("arm", spec(), trigger);
  log(j.armed_id ? `ARMED #${j.armed_id}: ${j.desc} on ${trigger.label}` : "✕ " + j.error);
};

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
  const det = document.querySelector(".forge-panel .adv");
  if (det) det.open = true;   // reveal the advanced builder so the edit is visible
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

// boot
selectAction("decoy");
preview();
