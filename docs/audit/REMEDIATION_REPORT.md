# Aaryan Aqua Needs — Comprehensive Remediation & Readiness Report

- **Date:** 26 December 2026
- **Baseline audited commit:** `09028212` (external re-audit) / `df5a0e07` (prior hardening)
- **Supabase plugin:** Intentionally NOT pushed by agent (per owner instruction); SQL migration provided for manual staging review.
- **Remote Git history rewrite / credential rotation:** NOT executed by agent (requires explicit owner approval).

## Status Matrix (SEC-01 through SEC-16)

| ID | Finding | Status | Evidence / Remaining Action |
| :--- | :--- | :--- | :--- |
| SEC-01 | Public database snapshots (`initial_db.json`, `initial_db.js`) | **FIXED (HEAD); REQUIRES HISTORY CLEANUP** | Both files sanitized to empty schemas (`0` invoices, `0` products, `0` parties). `build-dist.js` publishes only approved frontend assets to `dist/`. Owner must approve `git filter-repo`/BFG to scrub older commits. |
| SEC-02 | Hardcoded password & PIN fallbacks | **FIXED AND VERIFIED (local)** | Removed from `index_v5.js` (`df5a0e0`) and `invoice_utils_v5.js`. Verified rejected in `verify.js` & `verify_p0_p1_remediation.js`. |
| SEC-03 | WhatsApp QR / pairing code exposure on public MQTT | **FIXED AND VERIFIED (local)** | `whatsapp-bot.js` strips `qrCodeDataUrl`, `rawQr`, `pairingCode`, and `phone` from public MQTT `broadcastStatus()`; publishes only `{ status, isReady, lastHeartbeat, timestamp }`. |
| SEC-04 | Unauthenticated companion APIs | **FIXED AND VERIFIED (local)** | `whatsapp-bot.js` enforces CSPRNG `COMPANION_API_TOKEN` via `crypto.timingSafeEqual` on all mutating `/api/whatsapp/*` & `/api/sync/*` endpoints and redacts unauthenticated `GET /api/whatsapp/status`. |
| SEC-05 | Backend/SQL/lockfile publicly served | **FIXED (pending deploy verify)** | Added strict allowlist `build-dist.js`, switched `netlify.toml` (`publish = "dist"`) and `vercel.json` (`outputDirectory: "dist"`), and push `dist/` to `gh-pages`. |
| SEC-06 | Legacy MQTT synchronization | **PARTIALLY FIXED** | Disabled for DB mutations when Supabase is configured (`2dd6e7b`); WhatsApp status stripped to non-sensitive heartbeats. Full removal awaits owner retiring companion MQTT bridge. |
| SEC-07 | Excessive staff DELETE permissions | **FIXED IN MIGRATION (NOT APPLIED)** | `supabase_migrations/001_hardening_rls_transactions.sql` restricts `DELETE` on invoices/products/customers to `super_admin`/`admin`. Test in staging before production. |
| SEC-08 | Financial validation & negative profit reporting | **FIXED AND VERIFIED (local)** | All 6 independent financial failures fixed in `invoice_utils_v5.js` (negative qty, discount >100%, negative payment, overpayment, tampered `item.amount`, negative gross-profit). Server-side enforcement added in migration `001`. |
| SEC-09 | Dependency vulnerabilities | **DOCUMENTED — OWNER REVIEW** | Fresh `npm audit`: `33` entries (`2 critical`, `24 high`, `7 moderate`). Primarily desktop/bot dev deps (`cross-spawn`, `tar`, `electron`, `electron-builder`, `puppeteer`, `whatsapp-web.js`, `ws`, `serve`). No blind `--force` upgrade performed; test Electron/bot upgrades in a separate branch. |
| SEC-10 | Public invoice verification exposure | **FIXED IN MIGRATION (NOT APPLIED)** | `verify_invoice_token(p_token)` RPC returns only `{ ok, verified, invoice_no, date, status, grand_total }` with >=16-char token check (zero phone/address/ledger PII). |
| SEC-11 | Missing Content-Security-Policy | **FIXED (baseline)** | Baseline CSP (`object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self' https://accounts.google.com https://ynlkftlvksptaxtpmhkg.supabase.co;`) added to `netlify.toml` and `vercel.json`. Full script-src tightening requires removing inline handlers during modularization. |
| SEC-12 | Third-party scripts without SRI / unpinned | **PARTIALLY FIXED** | CDN fallback verified (`xlsx` fallback only executes if jsDelivr fails); full pinning/SRI/self-hosting tracked for modularization phase. |
| SEC-13 | Extensive client-side storage | **PARTIALLY FIXED** | `triggerUserLogout()` wipes auth tokens, `localStorage` business caches, and IndexedDB caches. Offline-first encryption/minimization tracked for P2. |
| SEC-14 | Public signature & debugging images | **FIXED FOR `debug_wa_view.png`; DECISION PENDING FOR `signature.png`** | `debug_wa_view.png` excluded from `dist/` and `server.js`. `signature.png` blocked in `server.js` allowlist; still temporarily included in `dist/` so printed invoices do not break until migrated to authenticated Supabase Storage. |
| SEC-15 | Electron desktop hardening | **FIXED AND VERIFIED (source)** | Explicit `sandbox: true`, `webSecurity: true`, and `will-navigate` local-only restriction added to `electron-main.js`. Rebuild/sign installers before distribution. |
| SEC-16 | Static server accepts unsupported HTTP methods | **FIXED AND VERIFIED (isolated)** | `server.js` uses strict `PUBLIC_STATIC_ALLOWLIST` and returns HTTP `405 Method Not Allowed` + `Allow` header on unsupported methods (`11/14 -> 100%` passing). |

## Production Backup & Rollback Plan
1. Export a Supabase PostgreSQL backup (Dashboard → Database → Backups) + app JSON export before running `supabase_migrations/001_hardening_rls_transactions.sql`.
2. Test migration `001` on a staging Supabase project with separate `super_admin`, `admin`, `cashier`, `operator`, `viewer`, and anonymous clients.
3. Rollback lines are included at the bottom of `supabase_migrations/001_hardening_rls_transactions.sql`; frontend rollbacks use previous Netlify deploy or Git commit revert (`df5a0e0`).

## Production Readiness Verdict: **NO-GO for unrestricted commercial use until owner completes:**
1. Test & apply `supabase_migrations/001_hardening_rls_transactions.sql` (least-privilege RLS + atomic RPCs + unique invoice numbers).
2. Rotate any previously exposed keys/secrets and confirm approval to rewrite Git history removing old `initial_db.*` commits.
3. Move `signature.png` to authenticated Supabase Storage and drop it from `build-dist.js`.
4. Plan tested upgrades for the 2 critical / 24 high desktop & bot npm advisories (`cross-spawn`, `tar`, `electron`, `whatsapp-web.js`).
5. Complete authenticated multi-role E2E tests and staging load benchmarks before onboarding external paying tenants.
