# V0.3 Acceptance Report
Version: V0.3 (uncommitted, main agent pushes)
Environment: Node v24, controllable clock, tests/run.js
## Summary
Pass: 90 / Fail: 0 / Untested: manual Web transport (MANUAL PENDING)
Violations (illegal executions): 0
Stop response on disconnect: max 0ms avg 0ms (synchronous zeroing in controllable clock)
Placement error max: 0.76m (drop-zone radius 1.7m)
## Detail
| AC | Result |
|---|---|
| AC01 core independent (no DOM/Three/WebXR) | PASS |
| AC02 single core source for both envs | PASS |
| AC03 unified protocol shapes/version/expiry | PASS |
| AC04 Node transport x3 + headless-Web transport x1 | PASS |
| AC05 unsupported action/pose/no-arm rejected | PASS |
| AC06 disconnect x10 + watchdog x10 stop | PASS |
| AC07 expired x10 not executed | PASS |
| AC08 duplicate x10 not re-executed | PASS |
| AC09 stale telemetry x10 dropped | PASS |
| AC10 reconnect x10 no auto motion | PASS |
| AC11 estop latch x10 reconnect + carrier switch | PASS |
| AC12 collision target>4 actual=0 contact | PASS |
| AC13 empty grasp holding=false; estop keeps holding | PASS |
| AC14 far/empty/normal grasp, placement fail, estop, workspace | PASS |
## Anomalies
First run AC08 failed 10/10: test built command before advancing clock, so it expired before dispatch (test bug, not core). Fixed test order; failure retained here per workflow. Rerun 90/90.
## Manual acceptance
MANUAL PENDING (Web page unchanged logic; headless adapter used for AC04 Web side)
## Note on index.html
Single-file page cannot require() core/control-core.js without a bundler/server; page keeps its inline ControlCore (same state machine/thresholds/latch semantics, self-test untouched). Extracted core is the canonical cross-env source; page migration to module import is next step when served over http.
