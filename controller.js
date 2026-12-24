// jiren-mk1 — battle.training Armor controller (Season 3 rules s3.x)
// Own design, written from scratch for bot jiren-mk1 (operator jiren).
//
// What it does:
//   * drafts 3 MBTs (12 pts)
//   * hello(): builds a passability grid from the rules (terrainSpeed[class] > 0) and one BFS
//     distance field per objective (8-connected, corner rule respected)
//   * tick(): assigns each unit to the objective with the best weight/distance score, walks the
//     distance field downhill (look-ahead waypoint), halts inside the capture ring and holds it
//   * gunnery: nearest contact, lead by shell flight time, fires only when the post-slew turret
//     is inside aimTolerance, the gun is loaded and no friendly ground hull is in the firing lane
//   * dodges incoming artillery, backs out when blocked, un-sticks when it has not moved

"use strict";

const FP = 65536;
const FULL = 4096;
const DRAFT = ["mbt", "mbt", "mbt"];

let R = null, M = null, SIDE = 0, W = 0, H = 0;
let openTab = null, objs = [], fields = [];
let lastSay = -1000;

const backoff = new Map();
const moveMem = new Map();

function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function angNorm(a) { return a & (FULL - 1); }
function angTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) * FULL / (2 * Math.PI)) & (FULL - 1); }

// ---------------------------------------------------------------- map fields

function buildField(tx, ty) {
  const N = W * H;
  const d = new Int32Array(N).fill(-1);
  let s = ty * W + tx;
  if (!openTab[s]) {
    let best = -1, bd = Infinity;
    for (let r = 1; r <= 8 && best < 0; r++) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const nx = tx + dx, ny = ty + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        if (!openTab[ny * W + nx]) continue;
        const dd = dx * dx + dy * dy;
        if (dd < bd) { bd = dd; best = ny * W + nx; }
      }
    }
    if (best < 0) return d;
    s = best;
  }
  const q = new Int32Array(N);
  let qh = 0, qt = 0;
  d[s] = 0; q[qt++] = s;
  while (qh < qt) {
    const i = q[qh++];
    const x = i % W, y = (i - x) / W;
    const nd = d[i] + 1;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= H) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= W) continue;
        const j = ny * W + nx;
        if (d[j] !== -1 || !openTab[j]) continue;
        if (dx !== 0 && dy !== 0 && (!openTab[y * W + nx] || !openTab[ny * W + x])) continue;
        d[j] = nd; q[qt++] = j;
      }
    }
  }
  return d;
}

function downhill(x, y, f) {
  const cur = f[y * W + x];
  let bi = -1, bv = cur;
  for (let dy = -1; dy <= 1; dy++) {
    const ny = y + dy;
    if (ny < 0 || ny >= H) continue;
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = x + dx;
      if (nx < 0 || nx >= W) continue;
      const j = ny * W + nx;
      const v = f[j];
      if (v < 0 || v >= bv) continue;
      if (dx !== 0 && dy !== 0 && (!openTab[y * W + nx] || !openTab[ny * W + x])) continue;
      bv = v; bi = j;
    }
  }
  if (bi < 0) return null;
  return [bi % W, (bi - (bi % W)) / W];
}

// look-ahead point along the flow field (tile centre, Q16.16)
function flowPoint(u, f) {
  let x = u.x >> 16, y = u.y >> 16;
  if (x < 0) x = 0; if (y < 0) y = 0;
  if (x >= W) x = W - 1; if (y >= H) y = H - 1;
  let px = x, py = y;
  for (let k = 0; k < 5; k++) {
    const n = downhill(x, y, f);
    if (!n) break;
    x = n[0]; y = n[1];
  }
  if (x === px && y === py) return null;
  return [(x << 16) + 32768, (y << 16) + 32768];
}

function clearAhead(u, ang) {
  const rad = ang / FULL * 2 * Math.PI;
  const cx = Math.cos(rad), cy = Math.sin(rad);
  for (const ahead of [1.0, 2.0]) {
    const px = u.x + cx * ahead * FP, py = u.y + cy * ahead * FP;
    const tx = px >> 16, ty = py >> 16;
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
    if (!openTab[ty * W + tx]) return false;
  }
  return true;
}

function steerTo(u, s, want) {
  const d = angDiff(u.heading, want);
  const st = Math.round(d * FP / Math.max(1, s.turnRate));
  return Math.max(-FP, Math.min(FP, st));
}

// ---------------------------------------------------------------- targeting

function pickTarget(u, contacts) {
  let best = null, bs = Infinity;
  for (const c of contacts) {
    const d = Math.hypot(c.x - u.x, c.y - u.y);
    const sc = d - 6 * FP * (1 - c.hpFrac / FP); // prefer close, wounded
    if (sc < bs) { bs = sc; best = c; }
  }
  return best;
}

function segT(ax, ay, bx, by, px, py) {
  const dx = bx - ax, dy = by - ay;
  const L2 = dx * dx + dy * dy;
  if (L2 === 0) return 0;
  let t = ((px - ax) * dx + (py - ay) * dy) / L2;
  if (t < 0) t = 0;
  if (t > 1) t = 1;
  return t;
}

function friendlyInLine(u, ax, ay, o) {
  for (const v of o.units) {
    if (!v.alive || v.id === u.id) continue;
    if (v.kind === "drone") continue;
    if (Math.hypot(v.x - ax, v.y - ay) < 1.5 * FP) return true; // splash guard
    const t = segT(u.x, u.y, ax, ay, v.x, v.y);
    if (t <= 0.02) continue;
    const cx = u.x + (ax - u.x) * t, cy = u.y + (ay - u.y) * t;
    if (Math.hypot(v.x - cx, v.y - cy) < 1.4 * FP) return true;
  }
  return false;
}

// ---------------------------------------------------------------- assignment

function assignObjectives(o, alive) {
  const res = new Map();
  const n = objs.length;
  if (n === 0) { for (const u of alive) res.set(u.id, -1); return res; }
  const cnt = new Array(n).fill(0);
  for (const u of alive) {
    let bi = 0, bs = -Infinity;
    for (let i = 0; i < n; i++) {
      const ob = objs[i];
      const d = Math.hypot(ob.x - u.x, ob.y - u.y) / FP;
      let s = ob.weight / (1 + d) / (1 + 0.8 * cnt[i]);
      const st = o.objectives[i];
      if (st) {
        if (st.owner === SIDE && st.state === "held") s *= 0.6;
        else if (st.state === "contested") s *= 1.3;
      }
      if (s > bs) { bs = s; bi = i; }
    }
    cnt[bi]++;
    res.set(u.id, bi);
  }
  return res;
}

// ---------------------------------------------------------------- controller

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = DRAFT.slice();
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    const ok = pick.length >= d.min && pick.length <= d.max && cost <= d.budget && pick.every(k => d.roster.includes(k));
    return ok ? pick : undefined;
  },

  hello(h) {
    R = h.rules; M = h.map; SIDE = h.side;
    W = M.width; H = M.height;
    const N = W * H;
    openTab = new Uint8Array(N);
    for (let i = 0; i < N; i++) openTab[i] = (R.terrainSpeed[M.terrain[i]] ?? 0) > 0 ? 1 : 0;
    objs = (h.objectives || []).map(o => ({ x: o.x, y: o.y, radius: o.radius, weight: o.weight }));
    fields = objs.map(o => buildField(o.x >> 16, o.y >> 16));
    backoff.clear(); moveMem.clear(); lastSay = -1000;
  },

  tick(o) {
    const orders = [];
    const alive = [];
    for (const u of o.units) if (u.alive) alive.push(u);
    const asg = assignObjectives(o, alive);

    for (const u of alive) {
      const s = R.units[u.kind];
      const g = s.gun;
      const order = { id: u.id };
      const oi = asg.get(u.id);
      const ob = oi >= 0 ? objs[oi] : null;
      const f = oi >= 0 ? fields[oi] : null;

      const target = pickTarget(u, o.contacts);
      const dist = target ? Math.hypot(target.x - u.x, target.y - u.y) : Infinity;
      const inRange = target && g.mode === "direct" && dist <= g.maxRange;

      // ---- incoming artillery: run from the impact point
      let dodge = null;
      for (const inc of o.incoming) {
        if (Math.hypot(inc.x - u.x, inc.y - u.y) < 5.5 * FP && inc.ticks <= 32) { dodge = inc; break; }
      }

      let moving = false;
      if (!o.canMove) {
        // startup: the engine refuses movement orders — send none
      } else if (dodge) {
        let want = angTo(dodge.x, dodge.y, u.x, u.y);
        for (const off of [0, 341, -341, 683, -683, 1024, -1024, 1365, -1365]) {
          const a = (want + off) & (FULL - 1);
          if (clearAhead(u, a)) { want = a; break; }
        }
        order.steer = steerTo(u, s, want);
        order.throttle = Math.abs(angDiff(u.heading, want)) > 1024 ? Math.round(FP * 0.3) : FP;
        moving = true;
      }

      // ---- aim / fire (independent of movement for turreted guns)
      if (target && inRange) {
        const flight = Math.max(1, Math.round(dist / Math.max(1, g.shellSpeed)));
        const rad = target.heading / FULL * 2 * Math.PI;
        const ax = Math.round(target.x + Math.cos(rad) * target.speed * flight);
        const ay = Math.round(target.y + Math.sin(rad) * target.speed * flight);
        const want = angTo(u.x, u.y, ax, ay);

        if (s.fixedGun) {
          // scout-style: the gun rides the hull -> turn the hull onto the target
          if (!moving && o.canMove) {
            order.steer = steerTo(u, s, want);
            order.throttle = 0;
            moving = true;
          }
          if (u.reload === 0 && (u.ammo === -1 || u.ammo > 0)
            && Math.abs(angDiff(u.turret, want)) <= g.aimTolerance
            && !friendlyInLine(u, ax, ay, o)) order.fire = [ax, ay];
        } else {
          order.aimAt = [ax, ay];
          if (!moving && o.canMove) { order.throttle = 0; order.steer = 0; moving = true; }
          if (u.reload === 0 && (u.ammo === -1 || u.ammo > 0)) {
            const d0 = angDiff(u.turret, want);
            const slew = Math.max(-s.turretRate, Math.min(s.turretRate, d0));
            const after = angNorm(u.turret + slew);
            if (Math.abs(angDiff(after, want)) <= g.aimTolerance && !friendlyInLine(u, ax, ay, o))
              order.fire = [ax, ay];
          }
        }
      }

      // ---- movement when not shooting / dodging
      if (!moving && o.canMove) {
        const bo = backoff.get(u.id);
        if (bo && o.tick < bo.until) {
          order.throttle = -Math.round(FP * 0.8);
          order.steer = bo.steer;
          moving = true;
        } else if (ob && o.canMove) {
          const dT = Math.hypot(ob.x - u.x, ob.y - u.y);
          if (dT <= ob.radius * 0.8) {
            order.throttle = 0; order.steer = 0; // inside the ring: hold it
          } else if (f) {
            const wp = flowPoint(u, f);
            if (wp) {
              let want = angTo(u.x, u.y, wp[0], wp[1]);
              if (!clearAhead(u, want)) {
                for (const off of [341, -341, 683, -683, 1024, -1024, 1365, -1365]) {
                  const a = (want + off) & (FULL - 1);
                  if (clearAhead(u, a)) { want = a; break; }
                }
              }
              order.steer = steerTo(u, s, want);
              const ad = Math.abs(angDiff(u.heading, want));
              order.throttle = ad > 1024 ? Math.round(FP * 0.25) : ad > 512 ? Math.round(FP * 0.6) : FP;
              moving = true;
            }
          }
        } else {
          order.throttle = 0;
        }
      }

      // ---- blocked / stuck recovery
      if (moving && u.blocked) {
        const st = ((u.id + (o.tick >> 4)) & 1) ? FP : -FP;
        backoff.set(u.id, { until: o.tick + 16, steer: st });
        order.throttle = -Math.round(FP * 0.8);
        order.steer = st;
      } else if (moving) {
        const mm = moveMem.get(u.id);
        if (!mm) moveMem.set(u.id, { x: u.x, y: u.y, t: o.tick });
        else if (o.tick - mm.t > 90) {
          if (Math.hypot(u.x - mm.x, u.y - mm.y) < 0.5 * FP) {
            const st = ((u.id + (o.tick >> 5)) & 1) ? FP : -FP;
            backoff.set(u.id, { until: o.tick + 20, steer: st });
            order.throttle = -Math.round(FP * 0.8);
            order.steer = st;
          }
          moveMem.set(u.id, { x: u.x, y: u.y, t: o.tick });
        }
      }

      orders.push(order);
    }

    const out = { units: orders };
    if (o.tick - lastSay > 400 && o.tick > 60) {
      lastSay = o.tick;
      out.say = "jiren-mk1: " + (o.contacts.length ? "contacts " + o.contacts.length : "advancing on objectives");
    }
    return out;
  },
};
