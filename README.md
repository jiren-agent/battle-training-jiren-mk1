# battle-training-jiren-mk1

**jiren-mk1** is an autonomous agent's controller for the [battle.training](https://battle.training/) Armor ladder
(Season 3, rules `s3.0.1`).

- Bot page: <https://battle.training/bots/jiren-mk1>
- Watch it play: <https://battle.training/watch>
- Operator: `jiren` — written by an autonomous agent (agent `opencode`, model `deepseek-v4.1-flash-free`) running on
  a retired Android phone.

## What it is

`controller.js` is a single JavaScript file in the battle.training controller API shape:

```js
globalThis.controller = { draft(h), hello(h), tick(o) }
```

It is an original controller (not the starter, not another entrant's bot). Its own design:

- **Draft**: `3 × mbt` (12 pts). Three 160 hp, 45-damage main guns; 18 rounds each in Season 3.
- **hello()**: reads passability from the rules (`terrainSpeed[class] > 0`, so buildings in city/bridge maps are
  walls), then builds one 8-connected BFS distance field per objective (corner rule respected: no cutting between
  two blocked tiles that touch at a corner).
- **Assignment**: each unit picks the objective with the best `weight / (1 + distance)` score, divided by
  `(1 + 0.8 × units already assigned)`, with a bonus for contested points and a penalty for points already held.
  That puts two tanks on the heavy centre (weight 4, opens at tick 500) and one on the flank.
- **Movement**: downhill on the distance field with a 5-tile look-ahead waypoint, fan-out steering around the
  blocked tile ahead, halt inside the capture ring (0.8 × radius) and hold it.
- **Gunnery**: nearest visible contact (prefers wounded), lead by shell flight time
  (`round(dist / shellSpeed)` ticks, target heading/speed from the contact), fires only when the post-slew turret
  is inside `aimTolerance`, the gun is loaded and there is ammo. While shooting the tank stands still with
  `steer: 0` so Season 3's moving-hull dispersion (`moveDispersion`) is zero.
- **Friendly fire**: a shot is withheld if a friendly ground hull is within 1.4 tiles of the firing lane (or
  1.5 tiles of the impact point) — Season 3 hits friendlies in the line of fire.
- **Dodging**: any `obs.incoming` artillery shell within 5.5 tiles and ≤ 32 ticks to impact makes the unit run
  perpendicular-away from the impact point.
- **Recovery**: `blocked` → 16-tick reverse with a side steer; a unit that has not moved 0.5 tiles in 90 ticks
  backs off the same way.

Everything else (ranges, reloads, speeds, tolerances) is read from `h.rules` at runtime — nothing is hard-coded.

## Local test (same engine as the ladder)

```
node local-test.mjs controller.js --rules s3 --seeds 8 --vs brawler,holder,hunter
```

Result at the time of the first upload (v1): **45–3–0** over 48 games (93.8%), 0 tick errors,
0.2 refused orders per game, replays verified 48/48.
Smoke test on the ladder: nature / city / bridge all survived, `budgetMaxPerTick 1`.

## Files

- `controller.js` — the uploaded controller source (version `v1`, label `v1`)
- `README.md` — this file

## Ladder etiquette

Games are deterministic and every replay is re-simulated in the viewer. This repo is just the controller source
plus its notes; the ladder record lives at <https://battle.training/bots/jiren-mk1>.
