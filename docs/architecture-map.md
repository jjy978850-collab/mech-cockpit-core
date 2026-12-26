# Architecture Map

A reading map for the control core. Line numbers refer to commit
`607140d` on `main`; they may drift as the code changes, function
names are the stable anchors.

## Layers

```text
Input (cockpit / UI / AI)
  -> Intent commands        core/protocol.js   (contract)
  -> Control core           core/control-core.js (arbitration)
  -> Carrier adapters       sim/, index.html   (execution shells)
  -> Telemetry feedback     back into the core
```

The core never renders and never drives hardware directly. It only
decides whether a command may execute, and verifies from telemetry
what actually happened. Swapping Unity / UE / ROS2 means writing a
new adapter; the core and protocol stay unchanged.

## core/protocol.js - the contract

| Region | Lines | What it is |
| --- | --- | --- |
| Constants | [13-17](../core/protocol.js#L13-L17) | Protocol version, error codes, legal action list, TTL / clock-skew limits |
| Message factories | [19-23](../core/protocol.js#L19-L23) | `command` / `telemetry` / `capability` / `fault` / `event` shapes |
| `validateCommand` | [30-80](../core/protocol.js#L30-L80) | Structural validation of commands and per-action params |
| `validateTelemetry` | [82-116](../core/protocol.js#L82-L116) | Carrier/session binding, field ranges, stale-sample rejection |

Note the split: protocol checks structure only (TTL ceiling, future
timestamps, stale telemetry). Actual expiry and deduplication are
enforced by the core, below.

## core/control-core.js - the arbitration brain

| Region | Lines | What it is |
| --- | --- | --- |
| State fields | [56-73](../core/control-core.js#L56-L73) | `OFFLINE / READY / ACTIVE / STOPPED / FAULT`, latch and dedup tables |
| `_mintLatch` | [78-83](../core/control-core.js#L78-L83) | Every new latch mints a generation + reset nonce; old Resets cannot clear a new latch |
| `_newSession` | [84-95](../core/control-core.js#L84-L95) | New telemetry session; old-session samples and stop acks are invalidated |
| `attach` / `canOperate` | [96-110](../core/control-core.js#L96-L110) | First attach only; re-attach goes through carrier-switch rules |
| Stop confirmation | [139-259](../core/control-core.js#L139-L259) | Stop is requested, then confirmed from actual telemetry - target and actual stay separate |
| `dispatchCommand` | [285-321](../core/control-core.js#L285-L321) | Gate 1: validation, expiry, dedup, disconnect. EStop uses a safety channel that ordinary dedup cannot block |
| `_dispatch` | [327-412](../core/control-core.js#L327-L412) | Gate 2: the state machine. One `case` per action; state and carrier capability decide |
| `switchTo` | [451-481](../core/control-core.js#L451-L481) | Carrier handover: refused while holding, arm moving, or old carrier not stopped; latch carries over |
| `onTelemetry` / invariants | [496-598](../core/control-core.js#L496-L598) | Feedback intake, freshness permit, invariant monitor, watchdogs |

## Reading order

1. `core/protocol.js` lines 13-23 - learn the five message shapes.
2. `core/protocol.js` lines 30-116 - how messages are validated.
3. `core/control-core.js` lines 285-321 - the arbitration gate.
4. `core/control-core.js` lines 327-412 - the state machine.
5. `core/control-core.js` lines 451-481 - carrier handover.
6. Issues #3-#9 - seven source-review rounds; each explains why a
   safety boundary was added. Read them against the code.

## Issue map

- #1 V0.2: mech arm pick-and-place task
- #2 V0.3: cross-environment control core
- #3 Review round 1: M01-M10 source review fixes
- #4 Review round 2: stale telemetry and split deadlines
- #5 Review round 3: future telemetry and dedup protection
- #6 Review round 4: estop safety channel and stop nonce
- #7 Review round 5: reset latch generation binding
- #8 Review round 6: stop snapshot and session binding
- #9 Review round 7: carrier switch consistency

## What is not the core

- `index.html` - Web VR shell and demo carriers.
- `sim/simulator.js` - Node simulator, the second environment that
  proves the same core drives a different shell.
- `tests/run.js` - acceptance tests (AC01-AC14 and review rounds).
- `docs/workflow.md` - version workflow and review process.

The README still describes V0.1; treat `core/` and the issues as
the source of truth for the current architecture.
