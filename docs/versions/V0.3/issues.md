# V0.3 Issues
Source review (code-level) withdrew report-based PASS; M01-M10 addressed.
Round2 and Round3 re-review items addressed, see test-report.md.
Remaining / pending:
- MANUAL PENDING: human Web transport not required, not done.
- Page tests are extracted-core integration (node), not a real-browser
  run; index.html inline core synced with canonical safety semantics
  but still a separate copy. Migrate page to module import when served
  over http.
- Known Node/Web differences (capability contract, not safety semantics):
  physics constants (accel/arm rate/maxSpeed), workspace ranges,
  carrier start pose/heading, command envelope shape (Node
  action+params vs page type+fields), stop decel model. Safety gates,
  dedup, telemetry permit, stop records, invariants and task judgement
  are tested consistent (R3-CONSIST).
- EStop safety channel (R4): bypass ordinary dedup/expiry/disconnect;
  replay log (action:id, retention period, bounded) rejects
  re-presentation incl. after Reset. Evicted/expired EStop id replay
  re-latches (fail-safe).
- Reset (R5): does NOT inherit expiry exemption. Must be fresh and
  bound to the current latch generation (confirm:true + latchGen +
  resetNonce minted per latch engagement; operator reads binding via
  resetParams()/makeResetCommand() or page Intent.reset(core) at issue
  time). Expired/delayed/previous-generation/unconfirmed Reset never
  clears a latch. Failed Reset does not consume its safety id (same-id
  retry after stopping works); successful Reset replay is DUPLICATE.
  Reset still bypasses ordinary dedup/full cache and disconnect so
  latch recovery cannot be DoSed; expiry+binding still enforced.
- Stop history is a bounded mutable diagnostic history (64, oldest
  evicted, in-place updates), not an immutable/audit ledger.
- Stop confirmation (R6): records bind carrierId+sessionId and an
  immutable frozen arm/gripper snapshot (null for no-arm carriers);
  feedback confirms only against the snapshot in the same session.
  Motion resume, task reset, and session switch (Reset/Reconnect/
  carrier switch) supersede unconfirmed records terminally. Every
  valid explicit Stop creates an independent record; stationary Stop
  is alreadyStopped / ALREADY_STOPPED. Legacy telemetry `grip` is
  ignored and stripped on Node+page; canonical `gripper` only.
- Carrier switch (R7): Node/page preconditions unified. Arm OR gripper
  pending (target-actual>0.02) refuses the switch AND freezes BOTH
  actuators at actual + zeroes chassis cmd (_stopAll 'switch-refused',
  ACTIVE->READY); carrier/session unchanged, holding preserved.
  No-carrier/same/fault/holding refusals have no freeze side effect.
  Retry after freeze succeeds only once chassis actual speed <=0.15
  (that refusal also _stopAll). Successful handover quiesces the OLD
  carrier before the swap: targets frozen to actual incl. sub-eps
  residual, cmd zero, deadlines/stopAck nonce cleared, parked halted
  until re-attach safeInitialize (page safeInitialize now clears
  halted, aligning Node; estop switch re-halts the new carrier).
  Stepping the old carrier afterwards executes no legacy target
  (page main loop steps both carriers every frame).
- Independent re-review of round7 fixed source pending.
