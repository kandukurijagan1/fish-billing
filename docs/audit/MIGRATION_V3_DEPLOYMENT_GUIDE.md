# Migration 001 v3 — Safe Deployment Guide & Verification Matrix

> **Status:** Prepared and committed for staging review. **NOT executed on production** and **NOT pushed to Supabase MCP/plugin**.

## Files
- Read-only pre-check: [000_pre_migration_checks.sql](../../supabase_migrations/000_pre_migration_checks.sql)
- Hardened migration (v3): [001_hardening_rls_transactions.sql](../../supabase_migrations/001_hardening_rls_transactions.sql)
- Static source check: [verify_migration_v3.js](../../tests/verify_migration_v3.js)

## Step-by-Step Deployment (Staging First, Then Production)
1. **Take a full backup** in Supabase Dashboard → Database → Backups (plus an app JSON export).
2. **Run `000_pre_migration_checks.sql`** (read-only) in the SQL Editor.
   - Verify **0 rows** in query #2 (duplicate active invoice numbers).
   - Review query #3 (inconsistent/null/negative/overpaid balances) and query #4 (invalid product pricing).
3. **Apply `001_hardening_rls_transactions.sql` on a staging Supabase project first.**
4. **Execute live PostgreSQL tests on staging** using synthetic accounts for:
   - `super_admin`, `admin`, `cashier`, `operator`, `viewer`, inactive user, and `anon`
   - Duplicate invoice creation & concurrent payments
   - Reusing the same `idempotency_key` with a different payload (expect `22023`)
   - Exact receipt lookup via `get_payment_receipt(key)`
   - Missing/deleted `productId` rejection vs custom line without `productId` allowed
   - Insufficient stock rejected when `settings.inventory_policy.allowNegativeStock = false`
   - Direct `UPDATE invoices SET grand_total = 0` blocked by `trg_invoices_write_guards` (`42501`)
   - Audited `cancel_invoice_atomic` restores stock & marks `Cancelled`
   - Sequence numbering across `9999` → `10000`
5. **Only after staging passes**, apply `001_hardening_rls_transactions.sql` on production during low-traffic hours.
6. **Enable strict atomic mode** (`window.REQUIRE_ATOMIC_FINANCIAL_RPCS = true`) once verified.

## Rollback
Uncomment and run Section 18 of `001_hardening_rls_transactions.sql` (or restore the pre-migration backup).

## Honest Test Status
| Test Category | Status |
| :--- | :--- |
| Static SQL & JS checks (`verify_migration_v3.js`, `npm test`) | **Executed locally** (syntax + regex/VM assertions) |
| Live PostgreSQL execution of `001_hardening_rls_transactions.sql` | **NOT executed** (no isolated Postgres/staging credentials) |
| Multi-role live RLS & concurrency tests | **NOT executed** (requires staging accounts) |
| Backup restoration & load benchmarks | **NOT executed** (requires staging environment) |
