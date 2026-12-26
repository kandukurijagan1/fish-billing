# Aaryan Aqua Needs — Comprehensive Remediation & Readiness Report

- **Date:** 26 December 2026
- **Version:** `v5.5.20` (Audit v3 fixes applied on top of `c4f5d33` / `v5.5.19`)
- **Supabase plugin:** Intentionally NOT pushed by agent (per owner instruction); SQL migration v2 provided for manual staging review.
- **Remote Git history rewrite / credential rotation:** NOT executed by agent (see [HISTORY_CLEANUP_RUNBOOK.md](./HISTORY_CLEANUP_RUNBOOK.md)).

## Status Matrix (v5.5.19 Re-Audit Issues 1–6 + Prior SEC-01..SEC-16)

| ID | Finding | Status | Evidence / Remaining Action |
| :--- | :--- | :--- | :--- |
| v3 Issue 1 | Atomic invoice creation not default | **FIXED (source & verified)** | `saveCurrentInvoice` sets `_isEdit` and persistent `idempotencyKey`. `persistInvoiceAtomicOrUpsert` invokes `createInvoiceAtomic` by default for new invoices (no `_useAtomicCreate` opt-in). Supports hard `window.REQUIRE_ATOMIC_FINANCIAL_RPCS = true` to forbid legacy fallback once Migration `001` is live. |
| v3 Issue 2 | Payment fallback & timestamp idempotency key | **FIXED (source & verified)** | Persistent UUID keys stored in `localStorage` (`aaryan_pending_payment_keys`) and reused across retries; removed `Date.now()` fallback key in `supabase-adapter.js`; removed generic `.catch()` direct-upsert fallback; added `fetchInvoicePaymentState()` reconciliation. |
| v3 Issue 3 | Companion token destination allowlist | **FIXED (source & verified)** | Added `isTrustedCompanionUrl()` allowlist (same-origin relative paths, `window.location.origin`, strict loopback, and explicit HTTPS `window.TRUSTED_COMPANION_ORIGINS`). `getWhatsAppApiEndpoint()` rejects untrusted `whatsappBotUrl` and `getCompanionAuthHeaders()` strips auth headers for untrusted targets. |
| v3 Issue 4 | Companion role-specific permissions | **FIXED (source & verified)** | Added `COMPANION_ROUTE_PERMISSIONS` + `requireCompanionRole()` (`HTTP 403` on insufficient role): session/QR/pairing/disconnect/restart/activity/debug/sync-delete restricted to `super_admin`/`admin`; messaging limited to `super_admin`/`admin`/`cashier`/`operator`; redacted non-admin `GET /api/whatsapp/status`. |
| v3 Issue 5 | Invoice sequence truncation past `9999` | **FIXED IN MIGRATION (NOT APPLIED)** | Fixed PostgreSQL `lpad()` truncation in `next_invoice_number()` so `9999` → `10000` → `100000` grow without truncation. |
| v3 Issue 6 | Private MQTT broker validation | **FIXED (source & verified)** | `isPrivateMqttBrokerUrl()` fails closed unless `MQTT_ALLOWED_HOSTS` explicitly includes host, `MQTT_USERNAME` & `MQTT_PASSWORD` are set, protocol is `mqtts:` or `wss:`, and `rejectUnauthorized: true`. |
| SEC-01 / History | Public live data fixed; historical commit HTTP 200 | **RUNBOOK READY — OWNER APPROVAL** | Live assets clean (`DEVI FISHERIES` HTML defaults also removed). Execute [HISTORY_CLEANUP_RUNBOOK.md](./HISTORY_CLEANUP_RUNBOOK.md) + rotate credentials. |
| SEC-07 / Soft-Delete | Staff DELETE + soft-delete protection | **FIXED IN MIGRATION (NOT APPLIED)** | `001_hardening_rls_transactions.sql` ready for staging PostgreSQL verification. |
| SEC-09 | `33` npm advisories (`2 critical`, `24 high`, `7 moderate`) | **OPEN — OWNER REVIEW** | Desktop/bot dev deps unchanged; upgrade on a separate tested branch. |
| SEC-14 | `signature.png` still public | **OPEN — OWNER DECISION** | Move to authenticated Supabase Storage and drop from `build-dist.js`. |

## Production Readiness Verdict: **Conditional NO-GO**
1. Test & apply [001_hardening_rls_transactions.sql](../../supabase_migrations/001_hardening_rls_transactions.sql) on staging with multi-role RLS, concurrency, and `9999`→`10000` tests, then enable `window.REQUIRE_ATOMIC_FINANCIAL_RPCS = true`.
2. Rotate potentially exposed credentials and execute [HISTORY_CLEANUP_RUNBOOK.md](./HISTORY_CLEANUP_RUNBOOK.md).
3. Move `signature.png` to authenticated Supabase Storage.
4. Upgrade vulnerable desktop/bot packages (`33` npm advisories) in a dedicated tested branch.
5. Complete staging backup restoration drills, authenticated WhatsApp pairing/send tests, and load benchmarks.
