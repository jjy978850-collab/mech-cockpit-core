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

## Round2 re-review fixes (M02/M03/M06/M07/M09/M10 + page gate)
Pass: 147 / Fail: 0 (original 131 retained; +15 R2 checks, M10 +1).
By environment: node 143 pass, page-extracted 4 pass (index.html inline
core extracted via tests/web-adapter.js; NOT a real-browser run).
Invariant violations (core monitor only, registered cores): 0.
- R2-M03 telemetry sample age: validateTelemetry rejects sample age
  >500ms (STALE_TELEMETRY), core anchors freshness to sample `at`, stale
  sample does not refresh permit nor consume seq. Clock assumption:
  shared monotonic clock (protocol.js header). Boundary 500 ok/501 stale.
- R2-M02 arm/gripper independent deadlines (core + page); concurrent-op
  tests prove neither overwrites the other and expiry freezes only its own.
- R2-PAGE index.html inline core synced: protocol v3 intent validation,
  dedup seen (TTL/capacity, expired id reusable), session rotation on
  attach/switch/reset, telemetry gate (no/stale sample refused), watchdog
  freeze, independent deadlines; frame feeds telemetry each frame.
  Integration tests run the extracted page core (attach index.html, full
  suite reproduces: node tests/run.js).
- R2-M07 stopRecord split: requestedAt/targetZeroAt/chassisActualStopMs/
  actuatorsActualStopMs/actualStopMs; pure-arm Stop also records.
- R2-M10 violations = invariant monitor only (tamper test proves counting;
  assertion failures no longer counted); cmdResponseMs measured via hrtime
  (n=2090, max ~1-2ms, avg ~0.01ms, varies per run); watchdog request
  550ms vs actual-stop total 1050ms reported separately.
- R2-M06 seen Map lifecycle: expiry checked before consuming id (expired
  id reusable), retention 60s TTL prune, capacity 4096 oldest-evicted
  (opts seenCapacity/seenRetentionMs for tests).
- Actual stop by reason (ms): disconnect n=10 max/avg 350; watchdog
  (request->actual) n=10 500 (total from last sample 1050); estop 250;
  stop 650; fault 650.
Anomalies retained: first R2 run 3 fails — page _requireTelemetry returned
reject()'s false so gate did not block (real bug, fixed); 2 test assertion
bugs (cmd checked after re-accept, gripper freeze target = actual not 0).

## Round3 re-review fixes
Pass: 170 / Fail: 0 (original 147 retained; +23 R3 checks).
By environment: node 159 pass, page-extracted 11 pass (index.html inline
core extracted via tests/web-adapter.js; NOT a real-browser run).
Invariant violations (monitor only, registered Node+page cores): 0.
- R3 future telemetry: permit anchor = min(sample, receive); sample
  >1000ms ahead rejected (seq not consumed); boundary +1000 accepted but
  permit expires 500ms after reception; clock rollback fails closed
  (Node + page). Page Move lastMoveAt anchored to receive time, future
  issuedAt does not extend move timeout.
- R3 dedup capacity: duplicate check before capacity handling; ids inside
  retention never evicted; cache full rejects new commands with
  DEDUP_FULL (1013), id not consumed, reusable after retention
  (retainUntil inclusive boundary tested); EStop sole exception
  (accepted, not stored; replay rests on latch state machine).
  Node + page (page seenCapacity/seenRetentionMs fields).
- R3 Node/Web consistency: page inline core completed with
  ForceResetTask (confirm:true, forcedResets), connected/disconnect/
  reconnect gate, stop history + feedback confirmation, independent
  invariant monitor, full telemetry field validation. Same-input-sequence
  test: 17-step sequence outcomes/state identical Node vs page;
  invalid-telemetry mutations (10) identical accept/reject, seq intact.
- R3 stop records: bounded mutable diagnostic history (64, oldest
  evicted, records updated in place; not an immutable ledger),
  incomplete record superseded (marked, preserved) not overwritten. Actuator criterion:
  target-actual <=0.02; simulated instant freeze labelled
  'simulated-instant-freeze', distinct from telemetry feedback
  confirmation (post-request sample, seq greater, sampled at/after
  request, chassis+actuators stopped) recorded as
  feedbackConfirmedAt/feedbackStopMs/feedbackConfirmedSeq.
  Pre-request sample does not confirm.
- R3 invariant monitor expanded (Node + page, episode counting):
  live cmd while latched/disconnected/not-operable; telemetry permit
  anomaly (future anchor, stale sample accepted, session mismatch);
  duplicate execution (executedIds); actuator out-of-bounds
  (armActual/armTarget/gripper/gripperTarget/speed) and deadline
  overdue beyond 250ms grace; holding/world mismatch + holding-falling.
  Tamper tests per category; breach log retained (bounded 64).
Anomalies retained: first R3 run 1 fail (dedup retention boundary
expectation: retainUntil is inclusive, test corrected to assert it);
invariant first run 3 false positives (holding with gripperTarget<0.5
after freeze is legitimate; that sub-check removed, documented in code);
stop-feedback test seq design bug (manual high seq blocked later feed).

## Round4 re-review fixes
Pass: 179 / Fail: 0 (original 170 retained; +9 R4 checks).
By environment: node 164 pass, page-extracted 15 pass (index.html inline
core extracted via tests/web-adapter.js; NOT a real-browser run).
Invariant violations (monitor only, registered Node+page cores): 0.
- R4 EStop safety channel (Node + page): EStop/Reset bypass ordinary
  dedup entirely -- same id as a prior Move, full dedup cache, expiry
  and disconnect never block them (full cache cannot DoS latch recovery
  either). Regression: Move+EStop same id and full-cache+same-id latch
  on both cores.
- R4 EStop replay policy: presented safety ids (action:id) kept in a
  dedicated bounded safety log for the retention period (60s default);
  re-presentation inside the period -- incl. after Reset, incl. expired
  envelope -- rejected DUPLICATE, does not re-latch/re-clear. New safety
  id always acts. Safety log full evicts oldest safety id (safety
  commands never refused for capacity); replaying an evicted/expired
  EStop id re-latches (fail-safe direction). Regression both cores:
  full cache -> EStop -> Reset -> replay rejected -> new EStop latches.
- R4 stop-feedback causal barrier: each stop request mints an
  unpredictable stop nonce; adapter echoes it as telemetry stopAck only
  in samples generated after the request. Feedback confirmation requires
  stopAck === record nonce (seq/at alone never confirm). Regression:
  pre-request sample forged with future at (+1000ms) + high seq +
  stopped values, and wrong-nonce sample, do not confirm; adapter
  nonce echo does (Node + page).
- R4 strict telemetry validation parity: page onTelemetry aligned to
  protocol.js (Number.isFinite strict types, no isFinite coercion:
  string/bool/null at rejected; pos/armActual non-array objects;
  gripper/stopAck strict; same ranges/boundaries). Differential test:
  30 same inputs Node vs page, identical accept/reject.
- R4 stop-history semantics wording: bounded mutable diagnostic
  history (max 64, oldest evicted, records updated in place as a stop
  progresses/is superseded); explicitly NOT an immutable/audit ledger
  (code comments + docs corrected, no append-only claim).
Anomalies retained: first R4 run 3 fails -- AC01 regex tripped on the
word "window" in a rejection string (renamed); R4-REPLAY x2 exposed a
real gap: Reset was blocked by the full dedup cache (latch recovery
DoS), fixed by putting Reset on the safety channel; R3-DEDUP boundary
expectation updated accordingly (Reset at retention boundary now
succeeds via safety channel, its replay is DUPLICATE). One R3-STOP
check updated: no-nonce post-request sample no longer confirms.

## Round5 re-review fixes
Pass: 186 / Fail: 0 (original 179 retained; +7 R5 checks).
By environment: node 168 pass, page-extracted 18 pass (index.html inline
core extracted via tests/web-adapter.js; NOT a real-browser run).
Invariant violations (monitor only, registered Node+page cores): 0.
- R5 P0 Reset latch binding (Node + page): Reset no longer inherits the
  safety-channel expiry exemption. Every new latch engagement (EStop,
  fault injection, carrier fault on attach/switch) mints a new
  latchGeneration + resetNonce; Reset must carry confirm:true +
  current latchGen + current resetNonce (resetParams()/
  makeResetCommand() in Node, Intent.reset(core) in page, read at
  issue time) and be unexpired. Regression: gen1 Reset delayed (long
  TTL, unexpired) into gen2 latch rejected LATCHED, unconfirmed plain
  Reset rejected, expired bound Reset rejected EXPIRED with latch kept;
  bound fresh Reset clears. Page mirror incl. expired intent.
- R5 P1-2 Reset retry semantics: safety id recorded only on success.
  Reset while not stopped rejected ILLEGAL_STATE, same id retried after
  stopping succeeds (not DUPLICATE); expired first presentation does
  not consume id, same-id fresh succeeds, replay of the successful
  Reset is DUPLICATE. Node + page.
- R5 P1-1 differential test decontaminated: 30 telemetry inputs each on
  a FRESH Node core and FRESH page core (no shared seq:100), asserting
  per-input expected accept/reject (8 legal boundary values explicitly
  true: valid, gripper=1, actualSpeed=50, pos.x=1000, age=500,
  future=1000, stopAck ok, ignored grip field), not only Node===page.
- R5 P1-3 stop feedback: arm carriers always verify arm+gripper actual
  feedback against the frozen target on the nonce sample, even when
  initially at rest (initial*Pending now diagnostic only); deviating
  or missing arm/gripper feedback does not confirm, correct does.
  No-arm carriers confirm on chassis+nonce. Node + page. (Protocol has
  no arm-velocity field; confirmation is position-at-target on the
  causal nonce sample, labelled as such.)
Anomalies retained: first R5 run 3 fails -- R3-DEDUP and R4-REPLAY x2
used unbound plain Reset, correctly rejected by the new binding;
test operator helpers updated to issue bound Reset at issue time
(rig send / local send / page mk / consist step), checks retained.

## Round6 re-review fixes
Pass: 193 / Fail: 0 (original 186 retained; +7 R6 checks R6-01..R6-07).
By environment: node 172 pass, page-extracted 21 pass (index.html inline
core extracted via tests/web-adapter.js; NOT a real-browser run).
Invariant violations (monitor only, registered Node+page cores): 0.
- R6-01/02 stop confirmation snapshot + lifecycle (Node + page): each
  stop record stores carrierId/sessionId/hasArm and an immutable
  frozenArmTarget (Object.freeze, non-writable property) +
  frozenGripperTarget snapshot. _stopAll freezes actuators BEFORE
  _beginStop, so the snapshot is the frozen target, not the pre-stop
  goal. Feedback confirms only against the snapshot, never the mutable
  current target. Successful Move/SetArmTarget/SetArmPose/Gripper
  supersedes unconfirmed records (motion-resumed:<action>); task reset
  / ForceResetTask supersedes as task-reset. Regression: arm travelling
  -> Stop -> resume new arm target -> old-nonce sample at new target and
  at snapshot both fail to confirm; gripper 0.8 frozen -> open -> old
  nonce at gripper 0 fails; Move resume and ForceReset terminate;
  tampered current target confirms only at snapshot values.
- R6-03/04 stationary/consecutive Stop (Node + page): every valid
  explicit Stop (READY/ACTIVE) creates its own independent record via
  forceRecord, stationary ones alreadyStopped:true with actualStopMs 0
  (Node detail ALREADY_STOPPED). Consecutive Stops get distinct
  records/nonces; the unconfirmed earlier one is superseded by the new
  stop, a feedback-confirmed one is kept. No-arm carrier snapshot is
  null/null and confirms on chassis+nonce.
- R6-05/06 session-bound confirmation (Node Reset/switch, page
  Reconnect): _newSession supersedes unconfirmed records as
  session-ended:reset/reconnect/switch and clears adapter
  stopAckNonce. Confirmation also requires sample carrierId/sessionId
  === record carrierId/sessionId === current binding. New-session
  samples echoing an old nonce at snapshot values do not confirm.
- R6-07 legacy grip unified ignore (Node + page): `grip` is never
  normalized into `gripper` and is stripped from stored telemetry on
  both sides; canonical `gripper` strictly validated if present
  (gripper:"bad" rejected both, even with grip:0). Differential:
  grip:"bad"+gripper:0 accepted with stored gripper 0 / grip undefined;
  grip bad/valid without gripper accepted with gripper undefined.
  Grip-only nonce sample at snapshot does not confirm either side;
  canonical gripper sample does. Original R4 differential expectation
  relabelled "grip ignored invalid (R6 not normalized)", still accepted.
Anomalies retained: no R6 test failures on first full run (193/0);
prior-round failure records above unchanged.

## Round7 re-review fixes
Pass: 198 / Fail: 0 (original 193 retained; +5 R7 checks R7-01..R7-05,
each exercising Node + page-extracted core; row env counts them as
node, so byEnv node 177 / page-extracted 21; NOT a real-browser run).
Invariant violations (monitor only, registered Node+page cores): 0.
Page script syntax parse: OK.
- R7 P1 carrier-switch precondition unification: page switchTo had no
  executor-motion check (arm travelling switch succeeded, old carrier
  kept executing its target; page main loop steps both carriers), and
  its success path froze the NEW carrier after the swap, not the old.
  Node refused+froze actuators only (no chassis zero, no stop record,
  deadlines/old target residual/parked state inconsistent).
  Unified semantics both sides: arm OR gripper pending (>0.02) refuses
  AND _stopAll('switch-refused') freezes BOTH actuators at actual +
  zeroes chassis cmd, ACTIVE->READY, carrier/session unchanged,
  holding preserved; no-carrier/same/fault/holding refusals keep no
  freeze side effect. Retry after freeze still refuses while chassis
  actual speed >0.15 (also _stopAll), succeeds once stopped.
  Successful handover quiesces OLD carrier before swap: targets frozen
  to actual incl. sub-eps residual, cmd zero, deadlines + stopAck
  nonce cleared, parked halted until re-attach safeInitialize (page
  safeInitialize now clears halted aligning Node; estop-latched switch
  re-halts new carrier, page previously missed this).
- R7-01 arm travelling (Node+page): refused, frozen at actual,
  deadlines/cmd zero, carrier/session/state unchanged, switch-refused
  record. R7-02 gripper travelling 0.2->1 with arm offset: refused,
  BOTH frozen (gripper target:=0.2), holding untouched.
  R7-03 arm+chassis moving (actual 1.50 Node / 1.34 page): refused/
  frozen ACTIVE->READY, immediate retry refused (actual>0.15), after
  stopping retry succeeds OFFLINE, old parked halted+frozen.
  R7-04 sub-eps residual (arm +0.015, gripper 0.5->0.515, live cmd):
  handover freezes residual, stepping old carrier 40x Node / 100x page
  (even with tampered far target) moves arm/gripper/position zero.
  R7-05 differential same sequence both sides: refuse+freeze -> retry
  success -> Enable new carrier -> switch back (parked carrier
  un-halted by safeInitialize, other parked halted); normalized
  result/side-effect vectors identical and equal to expected.
Anomalies retained: first R7 run 193 pass / 5 fail (R7-01..R7-05 all
failed pre-fix: page switch succeeded while arm/gripper travelling
(adapter became R-01), Node freeze had no stop record/chassis zero,
old carrier not parked, differential vectors diverged); fixed by the
unified semantics above, checks retained unchanged.
