# Findings — secrets & private data

### SEC-003 GA4 API secret in .env.development — HISTORY-ONLY exposure (working tree clean)
- Severity: P2   Category: security   Tier: done + USER ACTION   Status: fixed-in-tree / rotation pending
- CORRECTION TRAIL (S7): W10 claimed the file is tracked; my first verification misread `git check-ignore` output (it echoes the path) as `git ls-files` output. Decisive check: `git ls-files | grep -c env.development` = 0 — UNTRACKED today (S1 recon was right). The secret DOES exist in git history (e.g. 04ad1092 rename sweep) and in the local file.
- Done (S8): committed sanitized `.env.development.example` + setup.sh now copies it for fresh clones (onboarding win independent of the secret question).
- Remaining: (1) USER rotates the GA4 API secret in Google Analytics admin — cheap, recommended since history carries it; (2) history exposure folds into SEC-002's fresh-history decision.
- Fixed-in: (S8 commit)

### SEC-001 sas-gateway/.env.test tracked (fake test creds)
- Severity: P2   Category: security
- Tier: B   Status: needs-decision
- Files: sas-gateway/.env.test (CLERK_SECRET_KEY=test_secret, ADMIN_PASSWORD=test_admin_password), sas-gateway/test.db (committed sqlite)
- Evidence: values are clearly fake, but tracked env files set a bad example for a public repo; HOWEVER pytest reads .env.test — naive untracking breaks fresh-clone tests.
- Proposed fix options: (a) keep tracked + comment header "fixtures, not secrets"; (b) untrack + conftest generates it from .env.test.example. Decide in Phase 4. test.db: check if regenerable → untrack.
- Decision: option (b)-variant approved (blanket 2026-06-09): `.env.test` untracked (it was already gitignored — tracking predated the rule); conftest.py falls back to the committed `.env.test.example`, which carries the fixtures. test.db was never tracked (see CLI-002).
- Fixed-in: 1700bf32 (Status: **fixed**)

### SEC-002 Git-history secret scan pending
- Severity: P1   Category: security
- Tier: C (any remediation)   Status: open (Phase 4)
- Files: history — known hits: GA4_API_SECRET (commit a5b34180, sas-app/.env.development era), `.env.local` in initial commit 0739aa73, sas-assistant/.env.development historical
- Proposed fix: gitleaks full-history scan of root + each submodule repo; build rotation list (GA4 secret minimum); feeds the fresh-history-vs-scrub decision (rec: fresh-history public mirror — BLD-001 pack size forces it anyway).
- PARTIAL RESULTS (S9 targeted scan, no gitleaks binary installed — keys inventoried, values never printed):
  - Env files ever committed: `.env.local` (initial commit 0739aa73), `sas-assistant/.env.development` (historical), `sas-gateway/.env.test` (fixtures), + example files.
  - **ROTATION LIST** from `.env.local` keys: `GROQ_API_KEY`, `GOOGLE_CLIENT_SECRET` (+ CLIENT_ID), `DB_PASSWORD` (likely a dead local DB — confirm), plus the known `GA4_API_SECRET` (SEC-003).
  - Completeness pass still wants real gitleaks (root + 14 submodule histories) — needs `brew install gitleaks` (user-side or one-off approval) OR becomes moot under the fresh-history decision.
- Decision:
- Fixed-in: partial (S9)
