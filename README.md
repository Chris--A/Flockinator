# Flockinator Console

A live, browser-based operator console for the **ADFCSC "Flockinator" ESP‑NOW
drone‑swarm** security workshop — a defensive‑security teaching exercise in which
you capture, decode and forge the *unauthenticated* coordination traffic of a
simulated 16‑drone swarm to learn how such protocols fail and how to defend them.

It reads the JSON frame stream from the workshop sniffer firmware over serial and
turns it into a live picture of the swarm — the 4×4 drone grid, a spatial map, the
command‑flow feed, contacts, claims/roles, attack‑detection hints, and a set of
**single‑shot** attack tools. It ships with a **built‑in simulator**, so you can
run and demo the whole thing with no board and no hardware at all.

> **Scope / ethics.** This is an educational, defensive‑security tool for the
> sanctioned ADFCSC workshop and its *simulated* swarm only. The bundled
> simulator is entirely self‑contained. In live mode it targets only the
> workshop's own simulated swarm on an isolated lab network. Don't point it at
> any real radio, network or device.

![Console on patrol](docs/console-patrol.png)

## Run it (no hardware needed)

The simulator is the default source and uses **only the Python standard library**:

```bash
python flock_server.py            # sim mode, http://127.0.0.1:8787
```

Open <http://127.0.0.1:8787> and you'll see a live simulated swarm: drones
patrolling, contacts appearing, LEADs being claimed — and it **reacts to your
attacks** (see below). Requires Python 3.9+.

### Against the real board (live mode)

Flash an ESP8266 with the workshop firmware (from the
[ADFCSC‑Flockinator](https://github.com/guruswami-ai/ADFCSC-Flockinator) repo),
then point the console at its serial port:

```bash
pip install pyserial
python flock_server.py --source serial --port COM5        # Windows
python flock_server.py --source serial --port /dev/ttyUSB0 # Linux/Kali
```

Options: `--http <port>` (default 8787), `--baud` (115200), `--channel`. If the
console opens on the wrong channel, type `FIND` in the command box to re‑lock.

## What it shows

- **Swarm grid (A1–D4)** — each drone's heading, position, RSSI, and rogue /
  grounded / friendly state.
- **Position map** — drones with motion trails, contacts as confidence‑sized
  rings, and dashed lines from each LEAD drone to its contact (the coordination
  flow, drawn).
- **Command flow** — every decoded frame, live, with **pause** and a kind filter
  so you can freeze the stream and click a specific frame. Signed FLK2 frames are
  marked 🔒 (can't be forged); unauthenticated FLK1 frames show ⟳ (replayable).
- **Contacts / Claims** — the swarm's shared belief about targets and who's LEAD.
- **Detection** — what a watching commander would catch: teleporting telemetry,
  confidence flip‑flops, duplicate LEADs, a label broadcasting from two MACs,
  hazards, and frame floods.

## The attack tools — point‑and‑click, single‑shot by design

The workshop is played on shared RF with other students and a commander watching
for anomalies, so **nothing here floods**. There is no repeat/burst primitive in
the code; every action sends one frame (an optional, hard‑capped "hold" exists
only for the mass‑crash, and the loudness meter flips to CAUTION/LOUD the moment
you use it).

The **Swarm Actions** panel is point‑and‑click: pick an action, then **click the
map — or a drone tile — to place it** (a crosshair shows where it will land; no
coordinates to type). Each one sends a single frame and explains, in plain words,
what it does and what a watching commander would notice.

- 🎯 **Decoy** — a plausible target that nearby drones peel off to investigate.
- ⭐ **Priority target** — a high‑value, committed contact that pulls the whole swarm in.
- ☠ **Danger zone** — a hazard; any drone that reaches it is struck down. Drop it
  on a drone to hit now, or *arm* it in a drone's path to fire when it arrives.
- 🧲 **Strand swarm** — a committed target placed far outside the patrol, luring the
  swarm out past its return fuel.
- ⊗ **Crash a drone** — arm a one‑shot hazard on the selected drone's own position.
- ⊚ **Converge all** — one committed + high‑value + hazard contact at the swarm's
  centre pulls the whole swarm in to collide. In the simulator you can watch the
  drones converge and wink out:

![Converge-all attack](docs/console-attack.png)

**Replay cart** — click any ⟳ frame in the command flow to capture it, then resend
it once, byte‑identical.

**Advanced** (tucked behind a toggle in each control) — the raw frame builder for a
precise CONTACT or CLAIM, with a live view of the exact `SEND` bytes and a plausible
next sequence number; armed triggers (fire one frame on the *next* telemetry from a
drone, or on proximity to a point); a raw command box; and the commander‑frame
capture panel.

## How replay works (no magic)

Every unauthenticated FLK1 frame is decoded, and the console reconstructs its
exact ESP‑NOW payload bytes from the decoded fields (`rebuild_hex` in
`flock_server.py`). That hex is what the firmware's `SEND <hex>` broadcasts, so a
captured frame replays identically — or you can edit one field first for a
surgical forge. The commander's FLK2 command frames are HMAC‑signed *and* too
large to capture whole (≈243 bytes vs the sniffer's 112‑byte window), so they are
shown but not replayable — a real, instructive limitation.

## Files

| path | what |
|---|---|
| `flock_server.py` | serial/sim ingest, swarm state, detection, forge/replay endpoints, HTTP + SSE |
| `web/index.html`, `web/style.css`, `web/app.js` | the GUI |
| `docs/` | screenshots |

## Credits

Built as a companion tool for the **Flockinator** ESP‑NOW swarm‑attack workshop at
the **ADF Cyber Skills Challenge** ([adfcsc.au](https://adfcsc.au)). The wire
protocol and sniffer firmware are from the workshop repo,
[guruswami-ai/ADFCSC-Flockinator](https://github.com/guruswami-ai/ADFCSC-Flockinator).

## License

MIT — see [LICENSE](LICENSE).
