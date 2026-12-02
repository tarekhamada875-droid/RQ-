# Production Gate run gap — PR #921 never produced checks (2026-12-03)

Observed while unblocking PR #921 (garage-feed listener churn fix):

- PR #921 opened 2026-12-02T17:27Z (head 0e89bfa), second push 17:47Z
  (docs, 422a62b). `GET /actions/runs?head_sha=...` returns zero runs for
  BOTH commits; `GET /commits/{sha}/check-suites` returns zero suites.
- The identical flow worked hours earlier: PR #920 gate ran on the PR
  event (13:54Z), auto-merge enabled, merged 13:57Z, deploy dispatched.
- The `Enable auto-merge for main PRs` workflow also produced no run for
  #921; auto-merge on the PR was set directly via API instead.
- Repo events feed shows no PR#921 opened/synchronize events (newest
  entry remains PR#920 merged, 13:57:45Z).
- Not an Actions outage (githubstatus.com green), workflows all `state:
  active`, Actions enabled, repo public, ruleset unchanged since Oct 17.

Workaround being applied: fresh PR events (new docs PR / branch update)
to re-fire the gate, then verify green -> auto-merge -> deploy chain.

If this note is on main, the docs-only PR carrying it DID run its gate
(verify skipped as docs-only) — i.e. triggers recovered; #921 was
individually stuck and was unstuck by fresh events.
