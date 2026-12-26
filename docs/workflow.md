# Internal Workflow V1
Roles: owner sets direction/scope; builder implements + self-tests; ChatGPT sets acceptance criteria, reviews evidence, lists must-fix.
Manual acceptance not required each version, but marked honestly (AUTO PASS / MANUAL PENDING / MANUAL PASS / MANUAL FAIL).
Flow: goals+AC frozen -> develop+auto test -> evidence report (commit, pass/fail/untested, table, anomalies) -> review PASS/CONDITIONAL/FAIL/UNVERIFIED -> fix must-fix only + regression -> archive.
Stop: mandatory AC pass = archive; non-blocking -> next version; same issue 3 rounds fail = root-cause rethink; never delete tests or loosen thresholds to pass.
Test data: runs, success rate, time, error vs allowed, anomalies kept (fix does not erase failure), recovery, safety violations. Normal >=3 runs, safety/timing >=10.
Archive per version: docs/versions/Vx/{goals,test-report,acceptance,issues}.md

Owner direction (2026-12-26): build steadily to a general-purpose control center first; owner learns the architecture after. No rushing versions, no scope creep.
