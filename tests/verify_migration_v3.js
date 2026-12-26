/**
 * STATIC SOURCE-CODE CHECKS ONLY for Migration 001 v3.
 * NOTE: These assertions do NOT execute PostgreSQL or Supabase SQL.
 * Live PostgreSQL / multi-role RLS / concurrency tests must be run in an
 * isolated local or staging Supabase project before production deployment.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const rd = f => fs.readFileSync(path.join(root, f), 'utf8');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log('PASS (static):', name);
    passed++;
  } catch (err) {
    console.error('FAIL (static):', name, '->', err.message);
    failed++;
  }
}

const preSql = rd('supabase_migrations/000_pre_migration_checks.sql');
const migSql = rd('supabase_migrations/001_hardening_rls_transactions.sql');
const adapterSrc = rd('supabase-adapter.js');

test('1. Pre-migration check SQL is strictly read-only (no INSERT/UPDATE/DELETE/ALTER/DROP)', () => {
  const codeOnly = preSql.replace(/--.*$/gm, '');
  assert(!/\b(insert|update|delete|alter|drop|truncate)\b/i.test(codeOnly), 'Pre-migration check must be read-only');
  assert(codeOnly.includes('uq_invoices_active_no') || preSql.includes('duplicate_count'), 'Must check duplicate active invoice numbers');
  assert(preSql.includes('BALANCE_MISMATCH'), 'Must check inconsistent balances');
  assert(preSql.includes('pg_policies'), 'Must inspect existing RLS policies');
});

test('2. Migration v3 enforces SHA-256 request_hash on idempotency keys & rejects mismatches', () => {
  assert(migSql.includes("request_hash text not null default ''"), 'idempotency_keys must store request_hash');
  assert(migSql.includes('pg_catalog.sha256'), 'Must compute SHA-256 request_hash');
  assert(migSql.includes("Idempotency key reused with different invoice payload"), 'create_invoice_atomic must reject hash mismatch');
  assert(migSql.includes("Idempotency key reused with different payment details"), 'record_invoice_payment_atomic must reject hash mismatch');
  assert(migSql.includes("Idempotency key reused with different cancellation details"), 'cancel_invoice_atomic must reject hash mismatch');
});

test('3. Migration v3 creates immutable payment_receipts & exact-receipt lookup RPC', () => {
  assert(migSql.includes('create table if not exists public.payment_receipts'), 'payment_receipts table missing');
  assert(migSql.includes('revoke all on public.payment_receipts from anon, authenticated;'), 'Direct client writes to payment_receipts must be revoked');
  assert(migSql.includes('create or replace function public.get_payment_receipt('), 'get_payment_receipt RPC missing');
  assert(adapterSrc.includes('async getPaymentReceipt('), 'Adapter must expose getPaymentReceipt');
});

test('4. Migration v3 protects direct financial edits & uses server-side inventory_policy', () => {
  assert(migSql.includes('create or replace function public.enforce_invoice_write_guards()'), 'Invoice write guard trigger missing');
  assert(migSql.includes("Direct financial modifications are blocked; use atomic RPC functions"), 'Must block direct financial tampering');
  assert(migSql.includes("where key = 'inventory_policy'"), 'Negative stock must be read from protected server-side settings');
  assert(migSql.includes("Referenced product (%) is missing or deleted"), 'Must reject missing/deleted productId references');
});

test('5. Migration v3 handles non-finite numerics, high-water sequence sync, and audited cancellation', () => {
  assert(migSql.includes('create or replace function public._require_finite_numeric('), 'Finite numeric helper missing');
  assert(migSql.includes('create or replace function public._sync_sequence_high_water('), 'High-water sequence sync helper missing');
  assert(migSql.includes('create or replace function public.cancel_invoice_atomic('), 'cancel_invoice_atomic RPC missing');
  assert(adapterSrc.includes('async cancelInvoiceAtomic('), 'Adapter must expose cancelInvoiceAtomic');
});

console.log(`\nMigration v3 STATIC checks: ${passed} passed, ${failed} failed (live PostgreSQL tests NOT executed in this script)`);
if (failed > 0) process.exit(1);
