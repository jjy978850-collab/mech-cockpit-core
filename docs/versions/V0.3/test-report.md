# V0.3 Acceptance Report (post source-review fixes M01-M10)
Version: V0.3 (uncommitted, main agent pushes)
Environment: Node v24, controllable clock, tests/run.js
## Summary
Pass: 131 / Fail: 0 / Violations (safety-suite failures): 0
Original 90 checks retained (AC01-AC14, several strengthened per M09);
new regression checks: M01x4 M02x4 M03x3 M04x3 M05x3 M06x3 M07x3 M08x2 M09x2 M10x2,
AC11 switch x10, AC14 +3 boundaries/transitions.
Manual acceptance: MANUAL PENDING
## Measured stop data (clock advanced, actual speed measured)
- Disconnect actual stop: max/avg 350ms (target zero immediate, actual decays)
- Telemetry watchdog stop request: 550ms after last valid telemetry (500ms threshold + 50ms tick)
- EStop actual stop: 250ms from ~5 m/s (emergency decel 20 m/s^2, not teleport-zero)
- Normal Stop actual stop: recorded per-event in core.stopRecord (request vs actual separate)
- Placement error max: 0.76m (drop-zone radius 1.7m)
## Fixes
M01 attach first-init only; later attach = switchTo rules; latches never cleared by attach/switch/reconnect.
M02 disconnect/timeout/estop/fault/stop freeze chassis+arm+gripper; arm holds position+holding; arm goal deadline.
M03 no motion without fresh (<=500ms) valid telemetry; reconnect/switch/reset rebuild feedback gate.
M04 telemetry bound to carrierId+sessionId; session rotates on attach/switch/reconnect; old session rejected.
M05 ResetTask refused while holding/arm moving; ForceResetTask confirm:true is the only force path.
M06 protocol runtime validation (version/kind/id/timestamps/ttl/param types+ranges; telemetry source/seq/fields); invalid = no state change, id not consumed.
M07 stop semantics split: stopRecord{requestedAt,targetZeroAt,initialSpeed,actualStoppedAt,actualStopMs}; sim decel normal 8 / fault 8 / estop 20 m/s^2.
M08 HeadlessWebCarrier removed. tests/web-adapter.js extracts page Intent/world/adapters from index.html, drives real SixWheelArmAdapter (page physics) with canonical core; transport completes.
M09 weak assertions strengthened (module identity, validation, distinct physics, actual stop, switch x10, holding through anomalies, grasp boundaries).
M10 metrics separate cmd response / watchdog delay / actual stop; violations count all safety-suite failures + core invariant monitor.
## Anomalies (retained)
- First AC08 run failed 10/10 (test clock order bug), fixed.
- First M-fix run: 18 fails (watchdog masked by 300ms move-timeout in test, stale rig feed after switch, M07 tests not refreshing Move, page switch semantics mis-asserted). Test bugs, fixed; core behavior verified by probe.
- Before/after probe vs original code: M01 bypass OFFLINE+Enable ok -> STOPPED+rejected; M03 move w/o telemetry ok -> rejected; M05 ResetTask cleared holding -> refused; M06 no validator -> validateCommand/Telemetry.
## Note on index.html
Page inline core patched for M01/M02/M05 (attach latch, actuator freeze, ResetTask guards).
Page still has its own inline ControlCore; canonical cross-env core is core/control-core.js,
proven against the page adapter in tests. Full page migration to module import pending http serving.
