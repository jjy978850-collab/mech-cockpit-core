# V0.3 Issues
Source review (ChatGPT, code-level) withdrew report-based PASS; M01-M10 must-fix all addressed, see test-report.md.
Remaining / pending:
- MANUAL PENDING: human Web transport not required, not done.
- index.html inline ControlCore still separate from canonical core (M01/M02/M05 patched in page; protocol validation/session/telemetry gate only in canonical core). Migrate page to module import when served over http.
- Independent re-review of fixed source pending (main agent sends code to ChatGPT).
