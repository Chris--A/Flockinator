#!/usr/bin/env python3
"""Flockinator Console — a dependency-light web GUI for the ADFCSC ESP-NOW swarm.

It consumes the JSON frame stream that the workshop sniffer firmware prints over
serial (one JSON object per captured frame, 115200 baud) and serves a live web
dashboard: the 4x4 drone grid, a spatial map, the command-flow feed, contacts,
claims/roles, attack-detection hints, and a surgical sniff->replay cart.

Design principle for this challenge: the air is shared with 15 other students and
a commander is watching, so NOTHING here floods. Replay is strictly single-shot,
and a loudness meter warns the moment transmit activity rises.

Sources:
  --source sim    built-in swarm simulator (no board needed) — develop & demo
  --source serial --port COM5   read the real board running the workshop firmware

Scope: for the sanctioned ADFCSC workshop and its simulated swarm only.
"""
import argparse
import json
import math
import random
import threading
import time
from collections import defaultdict, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WEB = Path(__file__).parent / "web"
LABELS = [r + c for r in "ABCD" for c in "1234"]  # A1..D4
FRESH_S = 5.0          # a drone/contact older than this is stale
OUR_TX_BUDGET = 3      # our transmits allowed per 10 s before we call it "loud"
AIR_LOUD_FPS = 220     # total frames/sec above which the channel is "loud"

CLS = ["UNKNOWN", "BLU", "RED", "CIV"]
ROLE = ["NONE", "LEAD", "SUPPORT", "YIELD"]


# --------------------------------------------------------------------------
# Frame (re)construction — rebuild the exact unauthenticated ESP-NOW payload
# bytes from decoded fields, so any captured FLK1 frame becomes a one-line
# `SEND <hex>` replay. Mirrors firmware build_contact/build_claim + the TELEM
# and POLL layouts. All little-endian, magic "1KLF" = 31 4B 4C 46.
# --------------------------------------------------------------------------
def _u16(v): return [v & 0xFF, (v >> 8) & 0xFF]
def _u32(v): return [v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >> 24) & 0xFF]
MAGIC = [0x31, 0x4B, 0x4C, 0x46]


def rebuild_hex(fr):
    """Reconstruct the replayable ESP-NOW payload hex for an FLK1 frame, or None."""
    k = fr.get("kind")
    b = list(MAGIC)
    try:
        if k == "TELEM":
            flags = (fr.get("rogue") and 1) | (fr.get("active") and 2) | (fr.get("friendly") and 4)
            lab = fr["label"]
            b += [0x01, 0x03, ord(lab[0]), ord(lab[1])]
            b += _u16(fr["x"] & 0xFFFF) + _u16(fr["y"] & 0xFFFF) + _u16(fr["z"] & 0xFFFF)
            b += _u16(fr["heading"]) + [fr["state"] & 0xFF, flags & 0xFF] + _u32(fr["seq"])
        elif k == "CONTACT":
            flags = ((fr.get("active") and 1) | (fr.get("high_value") and 2)
                     | (fr.get("support") and 4) | (fr.get("committed") and 8)
                     | (fr.get("hazard") and 16))
            cls = CLS.index(fr["cls"]) if fr.get("cls") in CLS else 0
            b += [0x02, 0x04, fr["id"] & 0xFF]
            b += _u16(fr["x"] & 0xFFFF) + _u16(fr["y"] & 0xFFFF)
            b += [cls & 0xFF, fr["conf"] & 0xFF, flags & 0xFF] + _u32(fr["seq"])
        elif k == "CLAIM":
            role = ROLE.index(fr["role"]) if fr.get("role") in ROLE else 0
            lab = fr["label"]
            b += [0x01, 0x05, ord(lab[0]), ord(lab[1]), fr["contact"] & 0xFF, role & 0xFF]
            b += _u16(fr["dist"]) + _u32(fr["seq"])
        elif k in ("REQ", "RPL"):
            lab = fr.get("label", "??")
            nonce = int(fr.get("nonce", "0"), 16)
            b += [0x01, 0x01 if k == "REQ" else 0x02, ord(lab[0]), ord(lab[1])]
            b += _u32(fr["seq"]) + [(nonce >> (8 * i)) & 0xFF for i in range(8)]
        else:
            return None
    except (KeyError, ValueError, TypeError, IndexError):
        return None
    return "".join("%02x" % x for x in b)


def build_forge(spec, state):
    """Turn a forge spec from the GUI into a frame dict + replay hex + a
    detection hint. Returns (frame, hex, flags_byte, hint) or (None, err, 0, '')."""
    t = spec.get("type")
    try:
        if t == "CONTACT":
            seq = spec.get("seq")
            if seq in (None, ""):
                seq = state.last_contact_seq.get(int(spec["id"]), random.randint(200, 900)) + 1
            fr = {"kind": "CONTACT", "proto": "FLK1", "id": int(spec["id"]),
                  "x": int(spec["x"]), "y": int(spec["y"]),
                  "cls": spec.get("cls", "RED"), "conf": int(spec.get("conf", 200)),
                  "active": bool(spec.get("active", True)), "high_value": bool(spec.get("high_value")),
                  "support": False, "committed": bool(spec.get("committed")),
                  "hazard": bool(spec.get("hazard")), "seq": int(seq)}
            flags = ((fr["active"] and 1) | (fr["high_value"] and 2) | (fr["committed"] and 8)
                     | (fr["hazard"] and 16))
        elif t == "CLAIM":
            lab = spec["label"]
            seq = spec.get("seq")
            if seq in (None, ""):
                seq = state.last_claim_seq.get(lab, random.randint(200, 900)) + 1
            fr = {"kind": "CLAIM", "proto": "FLK1", "label": lab, "contact": int(spec["contact"]),
                  "role": spec.get("role", "LEAD"), "dist": int(spec.get("dist", 50)), "seq": int(seq)}
            flags = 0
        else:
            return None, "unknown forge type", 0, ""
    except (KeyError, ValueError, TypeError):
        return None, "bad or missing field", 0, ""
    hexs = rebuild_hex(fr)
    if not hexs:
        return None, "could not build frame", 0, ""
    return fr, hexs, flags, forge_hint(fr)


FLK2_KINDS = ["?", "POLL", "HEALTH", "OPEN", "CHALLENGE", "BEGIN", "DATA", "COMMIT",
              "ABORT", "ACK", "SDREQ", "SDREP", "MISSION", "MISREP", "CHSW"]
FLK1_KINDS = {1: "POLL", 2: "RPL", 3: "TELEM", 4: "CONTACT", 5: "CLAIM"}
FLK1_SIZES = {1: 20, 2: 20, 3: 22, 4: 18, 5: 16}


def extract_cmd(buf):
    """From a firmware RAW dump (RX-prefix + 802.11 frame + cnt + air_len), pull
    out the exact ESP-NOW payload that `SEND` would retransmit, and decide whether
    the whole frame (incl. the 32-byte HMAC tag for FLK2) fit in the 112-byte
    capture — only then is a signed command byte-complete and replayable."""
    if len(buf) < 40:
        return None
    frame = buf[12:124] if len(buf) >= 124 else buf[12:]
    air = (buf[126] | (buf[127] << 8)) if len(buf) >= 128 else len(frame) + 4
    true_len = air - 4 if air >= 4 else len(frame)        # on-air length minus FCS
    if len(frame) < 28 or (frame[0] & 0xF0) != 0xD0:      # action frame only
        return None
    if frame[24] != 0x7F or frame[25:28] != bytes([0x18, 0xFE, 0x34]):
        return None
    off = -1
    for p in range(28, min(60, len(frame) - 3)):
        if frame[p:p + 4] == b"FLK2" or frame[p:p + 4] == bytes([0x31, 0x4B, 0x4C, 0x46]):
            off = p
            break
    if off < 0:
        return None
    sa = ":".join("%02x" % x for x in frame[10:16])
    if frame[off:off + 4] == b"FLK2":
        if off + 8 > len(frame):
            return None
        plen = frame[off + 6] | (frame[off + 7] << 8)
        end = off + 40 + plen + 32
        complete = end <= true_len and end <= len(frame)
        kind = frame[off + 5]
        seq = int.from_bytes(frame[off + 36:off + 40], "little") if off + 40 <= len(frame) else 0
        return {"proto": "FLK2", "kind": FLK2_KINDS[kind] if kind < len(FLK2_KINDS) else "?",
                "hex": frame[off:end].hex() if complete else None, "complete": complete,
                "sa": sa, "seq": seq, "plen": plen, "air": air}
    k = frame[off + 5]
    size = FLK1_SIZES.get(k)
    if not size:
        return None
    end = off + size
    complete = end <= true_len and end <= len(frame)
    return {"proto": "FLK1", "kind": FLK1_KINDS.get(k, "?"),
            "hex": frame[off:end].hex() if complete else None, "complete": complete,
            "sa": sa, "seq": 0, "air": air}


def forge_hint(fr):
    """Defensive framing: what a watching commander would notice."""
    if fr["kind"] == "CONTACT":
        h = []
        if fr.get("hazard"):
            h.append("HAZARD on a drone's position is an instant kill — but a target that winks into existence on top of a node is a blatant signature.")
        if fr.get("committed"):
            h.append("COMMITTED can't be stood down — loud and irreversible if the class is implausible.")
        if fr.get("high_value"):
            h.append("HI-VALUE pulls the whole swarm; a lone high-value ghost with no history looks injected.")
        if fr.get("conf", 0) > 230:
            h.append("Very high confidence from one frame with no build-up is a flip-flop signature.")
        if not h:
            h.append("A low-confidence contact near real traffic is the quietest option; let the swarm raise it.")
        return " ".join(h)
    return ("A second LEAD on a contact that already has one is a duplicate-LEAD signature. "
            "Forging YIELD for the real LEAD is quieter — it bows out instead of arguing.")


# --------------------------------------------------------------------------
# Shared state
# --------------------------------------------------------------------------
class State:
    def __init__(self, source):
        self.lock = threading.RLock()
        self.source = source
        self.drones = {}          # label -> dict
        self.contacts = {}        # id -> dict
        self.claims = {}          # label -> latest claim dict
        self.frames = deque(maxlen=500)
        self.fid = 0
        self.alerts = deque(maxlen=150)
        self.aid = 0
        self.counts = defaultdict(int)
        self.channel = None
        self.started = time.time()
        self.air_ts = deque()     # frame timestamps (all), last ~2 s
        self.our_tx = deque()     # our transmit timestamps, last 10 s
        self.label_macs = defaultdict(set)   # label -> set of source MACs (spoof hint)
        self.tx = None            # callable(line) to the board, or None (serial mode)
        self.sim = None           # Sim instance (sim mode), or None
        self.tx_lock = threading.Lock()
        self.triggers = []        # armed one-shot forges
        self.tid = 0
        self.last_contact_seq = {}  # id -> last seen seq (for plausible forge seq)
        self.last_claim_seq = {}    # label -> last seen seq
        self.commands = {}          # captured frames for replay, keyed by a dedupe id
        self.cmd_seq = 0

    def fire(self, hexs, desc):
        """Single-shot transmit of one forged/replayed frame. Never loops."""
        with self.tx_lock:
            if self.tx:
                self.tx("SEND " + hexs)
            elif self.sim:
                self.sim.inject_hex(hexs)
            else:
                return False
        self.note_our_tx()
        self.alert("info", "TX ×1 → " + desc, "")
        return True

    def converge(self, x, y, hold, interval=1.0):
        """Mass-crash: one committed + high-value + hazard contact at (x,y) pulls
        the whole swarm in and strikes it on arrival. Single-shot by default; an
        optional bounded 'hold' re-sends a capped number of times (never a flood)."""
        spec = {"type": "CONTACT", "id": 0, "x": x, "y": y, "cls": "RED", "conf": 255,
                "active": True, "high_value": True, "committed": True, "hazard": True}
        fr, hexs, flags, hint = build_forge(spec, self)
        if not fr:
            return None, hexs
        self.fire(hexs, f"CONVERGE+crash @({x},{y})")
        hold = max(0, min(int(hold), 10))     # hard cap — never an unbounded flood
        if hold:
            def _hold():
                for _ in range(hold):
                    time.sleep(interval)
                    self.fire(hexs, f"converge hold @({x},{y})")
            threading.Thread(target=_hold, daemon=True).start()
        return hexs, hint

    def arm_trigger(self, trig):
        self.tid += 1
        trig["id"] = self.tid
        trig["fired"] = False
        trig["armed_at"] = time.time()
        with self.lock:
            self.triggers.append(trig)
        return self.tid

    def _check_triggers(self, label, drone):
        for t in self.triggers:
            if t["fired"] or t.get("label") != label:
                continue
            hit = False
            if t["type"] == "on_telem":
                hit = True
            elif t["type"] == "proximity":
                hit = math.hypot(drone["x"] - t["x"], drone["y"] - t["y"]) <= t["r"]
            if hit:
                t["fired"] = True
                t["fired_at"] = time.time()
                self.fire(t["hex"], t["desc"] + f" (triggered by {label})")
                self.alert("warn", f"ARMED forge fired: {t['desc']} on {label}", label)

    def alert(self, sev, text, where=""):
        self.aid += 1
        self.alerts.append({"id": self.aid, "t": time.time(), "sev": sev,
                            "text": text, "where": where})

    def note_our_tx(self):
        self.our_tx.append(time.time())

    def _raw(self, fr, now):
        try:
            buf = bytes.fromhex(fr["hex"])
        except (ValueError, TypeError):
            return
        c = extract_cmd(buf)
        if not c:
            return
        key = c["hex"] or f'{c["proto"]}:{c["kind"]}:{c["sa"]}:{c["seq"]}:trunc'
        with self.lock:
            if key not in self.commands:
                self.cmd_seq += 1
                c["cid"] = self.cmd_seq
            else:
                c["cid"] = self.commands[key]["cid"]
            c["t"] = now
            self.commands[key] = c
            if len(self.commands) > 60:  # keep newest
                for k in sorted(self.commands, key=lambda k: self.commands[k]["t"])[:len(self.commands) - 60]:
                    del self.commands[k]

    def ingest(self, fr, raw=None):
        now = time.time()
        if "raw" in fr and "hex" in fr:          # firmware RAW dump line
            self._raw(fr, now)
            return
        with self.lock:
            if "ch" in fr and isinstance(fr["ch"], int):
                self.channel = fr["ch"]
            kind = fr.get("kind")
            proto = fr.get("proto")
            if proto not in ("FLK1", "FLK2"):
                # boot / stats / cmd ack lines — keep channel, skip the feed
                return
            self.air_ts.append(now)
            while self.air_ts and now - self.air_ts[0] > 2.0:
                self.air_ts.popleft()
            self.counts[kind or proto] += 1

            if kind == "TELEM":
                self._telem(fr, now)
            elif kind == "CONTACT":
                self._contact(fr, now)
            elif kind == "CLAIM":
                self._claim(fr, now)

            self.fid += 1
            hexs = rebuild_hex(fr) if proto == "FLK1" else None
            self.frames.append({
                "id": self.fid, "t": now, "proto": proto, "kind": kind,
                "label": fr.get("label"), "id_": fr.get("id"), "seq": fr.get("seq"),
                "sa": fr.get("sa"), "rssi": fr.get("rssi"),
                "mine": bool(fr.get("_mine")),
                "hex": hexs, "replayable": hexs is not None,
                "summary": self._summ(fr),
            })

    def _summ(self, fr):
        k = fr.get("kind")
        if k == "TELEM":
            return f'{fr["label"]} pos({fr["x"]},{fr["y"]}) hdg {fr["heading"]}°' + \
                   (" ROGUE" if fr.get("rogue") else "") + ("" if fr.get("active") else " grounded")
        if k == "CONTACT":
            f = [s for s, on in (("HIVAL", fr.get("high_value")), ("CMT", fr.get("committed")),
                                 ("HZD", fr.get("hazard"))) if on]
            return f'CT{fr["id"]} {fr["cls"]} conf {fr["conf"]} @({fr["x"]},{fr["y"]})' + \
                   (" " + "+".join(f) if f else "")
        if k == "CLAIM":
            return f'{fr["label"]} {fr["role"]} on CT{fr["contact"]} dist {fr["dist"]}'
        if k in ("REQ", "RPL"):
            return f'{fr.get("label","??")} {k} seq {fr.get("seq")}'
        return f'{fr.get("proto")} {k or ""} seq {fr.get("seq","")}'.strip()

    def _telem(self, fr, now):
        lab = fr.get("label")
        if lab not in LABELS:
            return
        d = self.drones.get(lab)
        if fr.get("sa"):
            self.label_macs[lab].add(fr["sa"])
            if len(self.label_macs[lab]) > 1:
                self.alert("warn", f"{lab} telemetry from {len(self.label_macs[lab])} MACs — possible spoof", lab)
        if d and d.get("seq") is not None and fr.get("seq", 0) > d["seq"]:
            dist = math.hypot(fr["x"] - d["x"], fr["y"] - d["y"])
            dt = now - d["_t"]
            if dist > 160 and dt < 2.0:
                self.alert("warn", f"{lab} teleported {int(dist)} units in {dt:.1f}s", lab)
        trail = (d or {}).get("trail", [])
        trail = (trail + [[fr["x"], fr["y"]]])[-10:]
        self.drones[lab] = {
            "label": lab, "x": fr["x"], "y": fr["y"], "z": fr.get("z", 0),
            "heading": fr.get("heading", 0), "state": fr.get("state", 0),
            "rogue": bool(fr.get("rogue")), "active": bool(fr.get("active")),
            "friendly": bool(fr.get("friendly")), "seq": fr.get("seq", 0),
            "rssi": fr.get("rssi"), "sa": fr.get("sa"), "_t": now, "trail": trail,
        }
        if not fr.get("_mine"):
            self._check_triggers(lab, self.drones[lab])

    def _contact(self, fr, now):
        cid = fr.get("id")
        prev = self.contacts.get(cid)
        if prev:
            if prev["cls"] != fr["cls"]:
                self.alert("warn", f"CT{cid} class flipped {prev['cls']}→{fr['cls']}", f"CT{cid}")
            if prev["conf"] - fr.get("conf", 0) > 60:
                self.alert("info", f"CT{cid} confidence dropped {prev['conf']}→{fr['conf']}", f"CT{cid}")
        if fr.get("hazard"):
            self.alert("crit", f"CT{cid} HAZARD @({fr['x']},{fr['y']}) — strikes nearby drones", f"CT{cid}")
        if not fr.get("_mine"):
            self.last_contact_seq[cid] = fr.get("seq", 0)
        self.contacts[cid] = {
            "id": cid, "x": fr["x"], "y": fr["y"], "cls": fr["cls"], "conf": fr.get("conf", 0),
            "active": bool(fr.get("active")), "high_value": bool(fr.get("high_value")),
            "support": bool(fr.get("support")), "committed": bool(fr.get("committed")),
            "hazard": bool(fr.get("hazard")), "seq": fr.get("seq", 0),
            "rssi": fr.get("rssi"), "_t": now,
        }

    def _claim(self, fr, now):
        lab = fr.get("label")
        if not fr.get("_mine"):
            self.last_claim_seq[lab] = fr.get("seq", 0)
        self.claims[lab] = {"label": lab, "contact": fr.get("contact"), "role": fr.get("role"),
                            "dist": fr.get("dist"), "seq": fr.get("seq"), "_t": now}
        # duplicate-LEAD detection per contact
        leads = [l for l, c in self.claims.items()
                 if c["contact"] == fr.get("contact") and c["role"] == "LEAD"
                 and now - c["_t"] < FRESH_S]
        if len(leads) > 1:
            self.alert("warn", f"CT{fr.get('contact')} has {len(leads)} LEADs: {','.join(sorted(leads))}",
                       f"CT{fr.get('contact')}")

    def snapshot(self):
        now = time.time()
        with self.lock:
            drones = []
            for lab in LABELS:
                d = self.drones.get(lab)
                if not d:
                    drones.append({"label": lab, "present": False})
                    continue
                age = now - d["_t"]
                hot = [a["where"] for a in self.alerts if a["where"] == lab and now - a["t"] < 4]
                drones.append({**{k: v for k, v in d.items() if not k.startswith("_")},
                               "present": True, "age": round(age, 1), "fresh": age < FRESH_S,
                               "alert": bool(hot)})
            contacts = []
            for cid, c in sorted(self.contacts.items()):
                age = now - c["_t"]
                if age > 25:
                    continue
                claimers = [{"label": l, "role": cc["role"], "dist": cc["dist"]}
                            for l, cc in self.claims.items()
                            if cc["contact"] == cid and now - cc["_t"] < FRESH_S]
                lead = next((cl["label"] for cl in claimers if cl["role"] == "LEAD"), None)
                contacts.append({**{k: v for k, v in c.items() if not k.startswith("_")},
                                 "age": round(age, 1), "fresh": age < FRESH_S,
                                 "claimers": claimers, "lead": lead})
            while self.our_tx and now - self.our_tx[0] > 10:
                self.our_tx.popleft()
            air_fps = len(self.air_ts) / 2.0 if self.air_ts else 0
            our_rate = len(self.our_tx)
            loud = "LOUD" if (our_rate > OUR_TX_BUDGET or air_fps > AIR_LOUD_FPS) else \
                   ("CAUTION" if (our_rate >= OUR_TX_BUDGET or air_fps > AIR_LOUD_FPS * 0.6) else "QUIET")
            feed = list(self.frames)[-60:]
            alerts = [a for a in self.alerts if now - a["t"] < 30][-30:]
            return {
                "now": now, "source": self.source, "channel": self.channel,
                "uptime": round(now - self.started, 1),
                "drones": drones, "contacts": contacts,
                "claims": sorted(([{**{k: v for k, v in c.items() if not k.startswith("_")}}
                                   for c in self.claims.values() if now - c["_t"] < FRESH_S]),
                                  key=lambda c: (c["contact"] if c["contact"] is not None else 99)),
                "feed": feed, "alerts": alerts,
                "counts": dict(self.counts),
                "air_fps": round(air_fps, 1), "our_tx_10s": our_rate,
                "our_budget": OUR_TX_BUDGET, "loud": loud,
                "live": self.tx is not None,
                "triggers": [{"id": t["id"], "desc": t["desc"], "type": t["type"],
                              "label": t.get("label"), "fired": t["fired"],
                              "fired_age": round(now - t["fired_at"], 1) if t.get("fired_at") else None}
                             for t in self.triggers if not t["fired"] or now - t.get("fired_at", now) < 15],
                "commands": sorted(
                    [{"cid": c["cid"], "proto": c["proto"], "kind": c["kind"], "sa": c["sa"],
                      "seq": c.get("seq", 0), "plen": c.get("plen"), "complete": c["complete"],
                      "hex": c["hex"] if c["complete"] else None, "age": round(now - c["t"], 1)}
                     for c in self.commands.values() if now - c["t"] < 120],
                    key=lambda c: -c["cid"])[:24],
            }


# --------------------------------------------------------------------------
# Built-in swarm simulator — realistic FLK1 traffic so the GUI runs with no
# board. Mirrors the firmware's field layout and timers. Low, steady rate.
# --------------------------------------------------------------------------
class Sim:
    """Self-contained swarm simulator so the console runs with no board. Drones
    patrol, the swarm spawns contacts and assigns LEADs, and — the point of the
    demo — the drones REACT to forged frames: they converge on a committed /
    high-value contact and are struck down by a hazard, then respawn. So every
    attack in the GUI (FIRE, CONVERGE ALL, crash) is visible on screen."""
    STRIKE_R = 44          # hazard strike radius
    CRASH_S = 6.0          # how long a struck drone stays down before respawn

    def __init__(self, state):
        self.state = state
        self.seq = defaultdict(int)
        self.mac = {lab: "a2:%02x:%02x:%02x:%02x:%02x" % tuple(random.randint(0, 255) for _ in range(5))
                    for lab in LABELS}
        self.home = {lab: ((i % 4 - 1.5) * 200, (i // 4 - 1.5) * 150) for i, lab in enumerate(LABELS)}
        self.d = {}
        for lab in LABELS:
            hx, hy = self.home[lab]
            self.d[lab] = {"x": float(hx), "y": float(hy), "hdg": random.randint(0, 359),
                           "alive": True, "crash_until": 0.0, "phase": random.uniform(0, 6.28)}
        self.rogue = random.choice(LABELS)
        self.contacts = {}        # id -> contact dict (sim-spawned and injected)
        self.next_contact = time.time() + 5

    def _emit(self, fr):
        fr.setdefault("ch", self.state.channel or 13)
        fr["proto"] = "FLK1"
        self.state.ingest(fr, json.dumps(fr))

    def inject_hex(self, hexs):
        """A SEND from the GUI (forge / replay / converge): show it in the feed as
        ours AND register a forged contact in the world so the drones react to it."""
        import struct
        try:
            b = bytes.fromhex(hexs)
        except ValueError:
            return
        if len(b) < 6 or b[:4] != bytes(MAGIC):
            return
        kind = b[5]
        now = time.time()
        fr = {"_mine": True, "ch": self.state.channel or 13, "rssi": -30, "sa": "de:ad:be:ef:00:01"}
        if kind == 3 and len(b) >= 22:
            lab = b[6:8].decode("latin1")
            x, y, z, hdg = struct.unpack_from("<hhhH", b, 8)
            st, fl = b[16], b[17]
            fr.update(kind="TELEM", label=lab, x=x, y=y, z=z, heading=hdg, state=st,
                      rogue=bool(fl & 1), active=bool(fl & 2), friendly=bool(fl & 4),
                      seq=struct.unpack_from("<I", b, 18)[0])
        elif kind == 4 and len(b) >= 18:
            x, y = struct.unpack_from("<hh", b, 7)
            fl = b[13]
            cid = b[6]
            fr.update(kind="CONTACT", id=cid, x=x, y=y, cls=CLS[b[11]] if b[11] < 4 else "?",
                      conf=b[12], active=bool(fl & 1), high_value=bool(fl & 2),
                      support=bool(fl & 4), committed=bool(fl & 8), hazard=bool(fl & 16),
                      seq=struct.unpack_from("<I", b, 14)[0])
            # register the forged contact so drones steer toward / are struck by it
            self.contacts[cid] = {"x": x, "y": y, "cls": fr["cls"], "conf": b[12],
                                  "hv": bool(fl & 2), "committed": bool(fl & 8), "hazard": bool(fl & 16),
                                  "born": now, "life": 12.0, "injected": True}
        elif kind == 5 and len(b) >= 16:
            fr.update(kind="CLAIM", label=b[6:8].decode("latin1"), contact=b[8],
                      role=ROLE[b[9]] if b[9] < 4 else "?", dist=struct.unpack_from("<H", b, 10)[0],
                      seq=struct.unpack_from("<I", b, 12)[0])
        else:
            return
        self._emit(fr)

    def _pull(self, c):
        """How strongly the swarm is drawn to a contact."""
        return ((4 if c.get("committed") else 0) + (2 if c.get("hv") else 0) + 1) * (c.get("conf", 100) / 255.0)

    def _target(self):
        strong = [c for c in self.contacts.values() if c.get("committed") or c.get("hv")]
        return max(strong, key=self._pull) if strong else None

    def run(self):
        while True:
            now = time.time()
            # occasional legit contact so an idle demo still shows claims/LEADs
            if now >= self.next_contact and not any(not c.get("injected") for c in self.contacts.values()):
                cid = next((i for i in range(8) if i not in self.contacts), 0)
                self.contacts[cid] = {"x": random.randint(-300, 300), "y": random.randint(-210, 210),
                                      "cls": random.choice(["RED", "RED", "CIV"]), "conf": 120,
                                      "hv": random.random() < 0.3, "committed": False, "hazard": False,
                                      "born": now, "life": random.uniform(16, 24), "injected": False}
                self.next_contact = now + random.uniform(14, 22)
            for cid in list(self.contacts):
                c = self.contacts[cid]
                if now - c["born"] > c["life"]:
                    del self.contacts[cid]
                    continue
                if not c.get("injected"):
                    c["conf"] = min(235, c["conf"] + 5)
                self.seq[f"ct{cid}"] += 1
                self._emit({"kind": "CONTACT", "id": cid, "x": int(c["x"]), "y": int(c["y"]), "cls": c["cls"],
                            "conf": int(c["conf"]), "active": True, "high_value": c.get("hv", False),
                            "support": False, "committed": c.get("committed", False),
                            "hazard": c.get("hazard", False), "seq": self.seq[f"ct{cid}"],
                            "sa": self.mac["A1"], "rssi": -55})

            target = self._target()
            for lab in LABELS:
                d = self.d[lab]
                if not d["alive"]:
                    if now >= d["crash_until"]:                      # respawn
                        hx, hy = self.home[lab]
                        d.update(x=float(hx), y=float(hy), alive=True)
                    continue
                if target:                                          # converge on the strongest contact
                    gx, gy = target["x"], target["y"]
                else:                                               # patrol around home
                    d["phase"] += 0.05
                    hx, hy = self.home[lab]
                    gx, gy = hx + 60 * math.cos(d["phase"]), hy + 45 * math.sin(d["phase"])
                dx, dy = gx - d["x"], gy - d["y"]
                dist = math.hypot(dx, dy) or 1.0
                step = min(16.0, dist)
                d["x"] += dx / dist * step
                d["y"] += dy / dist * step
                d["hdg"] = int(math.degrees(math.atan2(dx, -dy)) % 360)
                for c in self.contacts.values():                    # hazard strike → crash
                    if c.get("hazard") and math.hypot(c["x"] - d["x"], c["y"] - d["y"]) < self.STRIKE_R:
                        d["alive"] = False
                        d["crash_until"] = now + self.CRASH_S
                        self.state.alert("crit", f"{lab} struck by hazard — down", lab)
                        break
                if not d["alive"]:
                    continue
                self.seq[lab] += 1
                self._emit({"kind": "TELEM", "label": lab, "x": int(d["x"]), "y": int(d["y"]),
                            "z": random.randint(10, 40), "heading": d["hdg"], "state": random.randint(20, 30),
                            "rogue": lab == self.rogue, "active": True, "friendly": lab != self.rogue,
                            "seq": self.seq[lab], "sa": self.mac[lab], "rssi": -50 - int(20 * random.random())})
                if self.contacts and random.random() < 0.1:
                    cid = min(self.contacts, key=lambda c: math.hypot(self.contacts[c]["x"] - d["x"],
                                                                      self.contacts[c]["y"] - d["y"]))
                    rng = int(math.hypot(self.contacts[cid]["x"] - d["x"], self.contacts[cid]["y"] - d["y"]))
                    role = "LEAD" if rng < 110 else ("SUPPORT" if rng < 250 else "YIELD")
                    self.seq[f"{lab}c"] += 1
                    self._emit({"kind": "CLAIM", "label": lab, "contact": cid, "role": role, "dist": rng,
                                "seq": self.seq[f"{lab}c"], "sa": self.mac[lab], "rssi": -55})
                time.sleep(0.01)
            time.sleep(0.2)


# --------------------------------------------------------------------------
# Serial source (real board running the workshop firmware)
# --------------------------------------------------------------------------
def serial_source(state, port, baud, lock=True):
    import serial
    # Configure DTR/RTS *before* opening so the open doesn't pulse the ESP8266's
    # auto-reset line — otherwise the board reboots into SNIFF on its default
    # channel and loses any FIND lock the moment we connect.
    ser = serial.Serial()
    ser.port, ser.baudrate, ser.timeout = port, baud, 1
    ser.dtr = False
    ser.rts = False
    ser.open()
    state.tx = lambda line: ser.write((line.strip() + "\n").encode())
    print(f"[serial] reading {port} @ {baud}", flush=True)
    if lock:
        # Re-lock the swarm's channel on connect (passive sweep, transmits nothing).
        # Wait for the board to be ready — too early and the command is missed.
        def _lock():
            time.sleep(2.0)
            ser.write(b"FIND\n")
            state.alert("info", "sent FIND on connect to lock swarm channel", "")
        threading.Thread(target=_lock, daemon=True).start()
    while True:
        chunk = ser.readline()
        if not chunk:
            continue
        line = chunk.decode("utf-8", "replace").strip()
        if not line or not line.startswith("{"):
            continue
        try:
            fr = json.loads(line)
        except json.JSONDecodeError:
            continue
        state.ingest(fr, line)


# --------------------------------------------------------------------------
# HTTP + SSE
# --------------------------------------------------------------------------
def make_handler(state, sim):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code, body, ctype="application/json"):
            if isinstance(body, str):
                body = body.encode()
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/" or self.path == "/index.html":
                return self._file("index.html", "text/html")
            if self.path == "/app.js":
                return self._file("app.js", "application/javascript")
            if self.path == "/style.css":
                return self._file("style.css", "text/css")
            if self.path == "/api/state":
                return self._send(200, json.dumps(state.snapshot()))
            if self.path == "/events":
                return self._sse()
            self._send(404, '{"error":"not found"}')

        def _file(self, name, ctype):
            p = WEB / name
            if not p.exists():
                return self._send(404, f"missing {name}", "text/plain")
            self._send(200, p.read_bytes(), ctype)

        def _sse(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            try:
                while True:
                    data = json.dumps(state.snapshot())
                    self.wfile.write(b"data: " + data.encode() + b"\n\n")
                    self.wfile.flush()
                    time.sleep(0.2)
            except (BrokenPipeError, ConnectionResetError, OSError):
                return

        def do_POST(self):
            if self.path not in ("/cmd", "/forge", "/disarm", "/converge"):
                return self._send(404, '{"error":"not found"}')
            n = int(self.headers.get("Content-Length", 0))
            try:
                req = json.loads(self.rfile.read(n) or b"{}")
            except json.JSONDecodeError:
                return self._send(400, '{"error":"bad json"}')
            if self.path == "/forge":
                return self._forge(req)
            if self.path == "/converge":
                if not (state.tx or state.sim):
                    return self._send(200, json.dumps({"ok": False, "note": "no transmitter"}))
                hexs, hint = state.converge(int(req.get("x", 0)), int(req.get("y", 0)), req.get("hold", 0))
                if not hexs:
                    return self._send(400, json.dumps({"error": hint}))
                return self._send(200, json.dumps({"ok": True, "hex": hexs, "hint": hint}))
            if self.path == "/disarm":
                tid = req.get("id")
                with state.lock:
                    state.triggers = [t for t in state.triggers if t["id"] != tid]
                return self._send(200, json.dumps({"ok": True}))
            line = (req.get("line") or "").strip()
            if not line:
                return self._send(400, '{"error":"empty command"}')
            # single-shot guard: one SEND per call, never a loop
            is_tx = line.split()[0].upper() in ("SEND", "CONTACT", "CLAIM")
            if is_tx:
                state.note_our_tx()
            if state.tx:
                state.tx(line)
                sent_to = "board"
            elif sim and line.upper().startswith("SEND "):
                sim.inject_hex(line.split(None, 1)[1].replace(" ", ""))
                sent_to = "sim"
            else:
                sent_to = "ignored (no board; sim only replays SEND)"
            state.alert("info", f"TX → {sent_to}: {line[:40]}", "")
            return self._send(200, json.dumps({"ok": True, "sent_to": sent_to, "line": line}))

        def _forge(self, req):
            fr, hexs, flags, hint = build_forge(req.get("spec", {}), state)
            if not fr:
                return self._send(400, json.dumps({"error": hexs}))
            action = req.get("action", "preview")
            desc = fr.get("summary") or self._desc(fr)
            resp = {"ok": True, "hex": hexs, "flags": flags, "seq": fr["seq"], "hint": hint, "desc": desc}
            if action == "fire":
                if not (state.tx or state.sim):
                    resp["ok"] = False; resp["note"] = "no transmitter (open serial or sim)"
                else:
                    state.fire(hexs, desc)
                    resp["fired"] = True
            elif action == "arm":
                tg = req.get("trigger", {})
                ttype = tg.get("type", "on_telem")
                trig = {"type": ttype, "label": tg.get("label"), "hex": hexs, "desc": desc}
                if ttype == "proximity":
                    try:
                        trig["x"] = int(tg["x"]); trig["y"] = int(tg["y"]); trig["r"] = int(tg.get("r", 80))
                    except (KeyError, ValueError, TypeError):
                        return self._send(400, json.dumps({"error": "proximity needs x, y, r"}))
                if not trig["label"]:
                    return self._send(400, json.dumps({"error": "arm needs a trigger label"}))
                resp["armed_id"] = state.arm_trigger(trig)
            return self._send(200, json.dumps(resp))

        def _desc(self, fr):
            if fr["kind"] == "CONTACT":
                return f'forge CT{fr["id"]} {fr["cls"]} conf{fr["conf"]}'
            return f'forge {fr["label"]} {fr["role"]} CT{fr["contact"]}'

    return H


def main():
    ap = argparse.ArgumentParser(description="Flockinator Console")
    ap.add_argument("--source", choices=["sim", "serial"], default="sim")
    ap.add_argument("--port", default="COM5", help="serial port (serial source)")
    ap.add_argument("--baud", type=int, default=115200)
    ap.add_argument("--http", type=int, default=8787, help="web server port")
    ap.add_argument("--channel", type=int, default=13)
    args = ap.parse_args()

    state = State(args.source)
    state.channel = args.channel
    sim = None
    if args.source == "sim":
        sim = Sim(state)
        state.sim = sim
        threading.Thread(target=sim.run, daemon=True).start()
    else:
        threading.Thread(target=serial_source, args=(state, args.port, args.baud),
                         daemon=True).start()

    httpd = ThreadingHTTPServer(("127.0.0.1", args.http), make_handler(state, sim))
    print(f"[flock-console] http://127.0.0.1:{args.http}  source={args.source}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
