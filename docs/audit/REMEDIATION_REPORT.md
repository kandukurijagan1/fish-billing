# Aaryan Aqua Needs — Comprehensive Remediation & Readiness Report

- **Date:** 26 December 2026
- **Version:** `v5.5.19` (Post-remediation Audit v2 fixes applied on top of `b586340` / `09028212`)
- **Supabase plugin:** Intentionally NOT pushed by agent (per owner instruction); SQL migration v2 provided for manual staging review.
- **Remote Git history rewrite / credential rotation:** NOT executed by agent (see [HISTORY_CLEANUP_RUNBOOK.md](./HISTORY_CLEANUP_RUNBOOK.md)).

## Status Matrix (SEC-01 through SEC-16 + Post-Remediation Audit Issues 1–6)

| ID | Finding | Status | Evidence / Remaining Action |
| :--- | :--- | :--- | :--- |
| SEC-01 | Public database snapshots (`initial_db.json`, `initial_db.js`) | **FIXED LIVE; HISTORY PENDING** | Empty schemas on HEAD & live (`0` records). `DEVI FISHERIES LIMITED` HTML template defaults also removed. Older commits require owner-approved `git filter-repo` (runbook committed). |
| SEC-02 | Hardcoded password & PIN fallbacks | **FIXED AND VERIFIED** | Removed from `index_v5.js` & `invoice_utils_v5.js`. Outdated `test_scenarios.js` assertions updated to expect rejection (`39/39` negative-auth compliant). |
| SEC-03 / Issue 1 | WhatsApp MQTT exposure & unauthenticated commands | **FIXED (source & verified)** | `whatsapp-bot.js` disables public MQTT by default, NEVER subscribes to `whatsapp_commands` on public brokers, requires constant-time `authToken` even on private `MQTT_BROKER_URL`, and removes customer `phone`/raw error from ACKs. |
| SEC-04 / Issue 2 | Companion API auth & frontend mismatch | **FIXED (source & verified)** | Dual-mode server verification in `whatsapp-bot.js` (CSPRNG `X-Companion-Token` OR server-verified Supabase Auth JWT + active staff allowlist). Frontend `getCompanionAuthHeaders()` wired into all `/api/whatsapp/*` & `/api/sync/*` requests; unauth `EventSource` & public MQTT command publishes removed. No secret embedded in public JS. |
| SEC-05 | Backend/SQL/lockfile publicly served | **FIXED & VERIFIED LIVE** | `build-dist.js` allowlist (`22` assets) deployed to Netlify, Vercel, and `gh-pages` (`404` on GitHub Pages; SPA HTML fallback only on Netlify/Vercel). |
| SEC-06 | Legacy MQTT synchronization | **HARDENED** | Disabled for DB mutations and WhatsApp commands when Supabase is configured; public MQTT disabled by default in `whatsapp-bot.js`. |
| SEC-07 / Issue 4 | Excessive staff DELETE + soft-delete UPDATE permissions | **FIXED IN MIGRATION v2 (NOT APPLIED)** | `supabase_migrations/001_hardening_rls_transactions.sql` restricts BOTH SQL `DELETE` and soft-delete (`is_deleted` flip via `UPDATE` RLS + `enforce_soft_delete_admin_only()` trigger) to `super_admin`/`admin`. |
| SEC-08 | Financial validation & negative profit reporting | **FIXED & VERIFIED (10/10)** | Verified in `invoice_utils_v5.js` + server-side recalculation & stock locking in `create_invoice_atomic` / `record_invoice_payment_atomic` (Migration v2). |
| SEC-09 | Dependency vulnerabilities | **DOCUMENTED — OWNER REVIEW** | `33` `npm audit` entries (`2 critical`, `24 high`, `7 moderate` — desktop/bot deps). No blind `--force` upgrade performed. |
| SEC-10 | Public invoice verification exposure | **FIXED IN MIGRATION v2 & ADAPTER (NOT APPLIED)** | `verify_invoice_token()` RPC returns minimal zero-PII fields; `verification_token` auto-backfilled in Migration v2; `SupabaseDB.verifyInvoiceToken` & `window.verifyInvoiceTokenSecure` wired. |
| SEC-11 | Missing Content-Security-Policy | **FIXED LIVE (Netlify/Vercel)** | Baseline CSP + `XFO`, `XCTO`, `HSTS`, `RP`, `PP` verified live on Netlify & Vercel. |
| SEC-12 | Third-party scripts without SRI / unpinned | **PARTIALLY FIXED** | Tracked for P2 modularization. |
| SEC-13 | Extensive client-side storage | **PARTIALLY FIXED** | Logout wipes auth tokens, `localStorage` business caches, and IndexedDB caches. |
| SEC-14 | Public signature & debugging images | **FIXED FOR `debug_wa_view.png`; `signature.png` PENDING** | `debug_wa_view.png` excluded from `dist/` and `server.js`. `signature.png` still awaits migration to authenticated Supabase Storage. |
| SEC-15 | Electron desktop hardening | **FIXED (source)** | Explicit `sandbox: true`, `webSecurity: true`, local-only `will-navigate` in `electron-main.js`. |
| SEC-16 | Static server accepts unsupported HTTP methods | **FIXED (isolated)** | Strict `PUBLIC_STATIC_ALLOWLIST` + HTTP `405 Method Not Allowed` in `server.js`. |
| Issue 3 | SQL migration v1 transaction/sequence/audit gaps | **FIXED IN MIGRATION v2 (NOT APPLIED)** | Added sequence init from existing bills, atomic `IN_PROGRESS`→`COMPLETED` idempotency reservation, revoked direct authenticated `INSERT` on `financial_audit_log` & `idempotency_keys`, added `create_invoice_atomic()` with row-locked inventory decrement, and wired `SupabaseDB` RPC wrappers with `PGRST202`-only fallback. |
| Issue 5 | Historical database exposure | **RUNBOOK READY — OWNER APPROVAL** | See [HISTORY_CLEANUP_RUNBOOK.md](./HISTORY_CLEANUP_RUNBOOK.md). |
| Issue 6 | Verification scripts not committed / outdated assertions | **FIXED & COMMITTED** | All 13 suites committed in `tests/` (`npm run test:verify`), `test_scenarios.js` negative-auth assertions fixed with non-zero exit code on failure. |

## Production Readiness Verdict: **Conditional NO-GO**
Before unrestricted commercial use, complete:
1. Test & apply `supabase_migrations/001_hardening_rls_transactions.sql` (v2) in an isolated staging Supabase project with multi-role RLS tests (owner, admin, cashier, operator, viewer, anon).
2. Rotate potentially exposed credentials and execute [HISTORY_CLEANUP_RUNBOOK.md](./HISTORY_CLEANUP_RUNBOOK.md).
3. Migrate `signature.png` to authenticated Supabase Storage and drop it from `build-dist.js`.
4. Upgrade the `33` npm advisories (`2 critical`, `24 high`, `7 moderate`) in a separate tested branch and rebuild/sign desktop installers.
5. Run staging backup restoration drills and concurrency/load benchmarks.
