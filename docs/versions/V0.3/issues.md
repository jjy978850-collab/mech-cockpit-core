# V0.3 Issues
Source review (ChatGPT, code-level) withdrew report-based PASS; M01-M10
addressed. Round2 re-review items (stale telemetry sample, arm/gripper
deadline sharing, page safety gate, stop-record split, metrics integrity,
seen lifecycle, blind-spot tests) addressed, see test-report.md.
Remaining / pending:
- MANUAL PENDING: human Web transport not required, not done.
- Page tests are extracted-core integration (node), not a real-browser
  run; index.html inline core now synced with canonical safety semantics
  but still a separate copy. Migrate page to module import when served
  over http.
- Independent re-review of round2 fixed source pending (main agent sends
  code incl. index.html to ChatGPT).
