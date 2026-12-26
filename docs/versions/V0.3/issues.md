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
- EStop/Reset safety channel (R4): bypass ordinary dedup; replay log
  (action:id, retention period, bounded) rejects re-presentation incl.
  after Reset. Evicted/expired EStop id replay re-latches (fail-safe).
- Stop history is a bounded mutable diagnostic history (64, oldest
  evicted, in-place updates), not an immutable/audit ledger.
- Independent re-review of round4 fixed source pending.
