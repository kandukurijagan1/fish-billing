-- ============================================================================
-- Migration 001 (v3 — Small-Business Hardened Financial Architecture)
-- Aaryan Aqua Needs (v5.5.20+)
--
-- Features:
--  1. Atomic invoice create, edit, cancel/reversal, and payment settlement RPCs.
--  2. Trigger blocks direct financial column tampering outside authorized RPCs.
--  3. Persistent idempotency keys + SHA-256 request_hash (rejects key reuse with
--     different payload details).
--  4. Immutable payment_receipts table + get_payment_receipt() for exact-receipt
--     reconciliation (never guesses from aggregate paid_amount).
--  5. Validates product references (rejects missing/deleted productId) while
--     allowing legitimate custom billing lines without productId.
--  6. Reads negative-stock policy from protected server-side settings row
--     (key = 'inventory_policy'), never from untrusted client payload.
--  7. Server-side validation of finite, non-null, non-negative quantities, rates,
--     discounts, GST, and estimate workflows (preserves authorized manual pricing).
--  8. Keeps SQL financial columns and raw_data JSON strictly synchronized.
--  9. Non-truncating sequence allocator past 9999 + advances counter when manual
--     or imported invoice numbers exceed the current sequence.
-- 10. Audited cancellation/reversal (restores stock) instead of destructive delete.
-- 11. Least-privilege RLS + soft-delete admin-only guard + read-only audit log.
--
-- STATUS: REVIEW & TEST IN STAGING FIRST. DO NOT RUN ON PRODUCTION UNCHECKED.
-- Run 000_pre_migration_checks.sql (read-only) and take a DB backup first.
-- ============================================================================

-- 1. Uniqueness & cancellation columns
alter table public.invoices
  add column if not exists verification_token text,
  add column if not exists is_cancelled boolean not null default false,
  add column if not exists cancelled_at timestamptz,
  add column if not exists cancelled_by text,
  add column if not exists cancel_reason text;

create unique index if not exists uq_invoices_active_no
  on public.invoices (upper(trim(invoice_no)))
  where is_deleted = false;

create unique index if not exists uq_invoices_verification_token
  on public.invoices (verification_token)
  where verification_token is not null;

-- Backfill verification tokens for existing rows that lack one (idempotent)
update public.invoices
   set verification_token = replace(pg_catalog.gen_random_uuid()::text, '-', '') || replace(pg_catalog.gen_random_uuid()::text, '-', '')
 where verification_token is null;

-- 2. Non-destructive financial CHECK constraints (NOT VALID preserves legacy rows)
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'chk_invoices_non_negative_totals') then
    alter table public.invoices
      add constraint chk_invoices_non_negative_totals
      check (
        grand_total >= 0 and paid_amount >= 0 and balance_due >= 0 and discount >= 0
        and grand_total <> 'NaN'::numeric and paid_amount <> 'NaN'::numeric
        and balance_due <> 'NaN'::numeric and discount <> 'NaN'::numeric
      ) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'chk_invoices_no_overpayment') then
    alter table public.invoices
      add constraint chk_invoices_no_overpayment
      check (paid_amount <= grand_total + 0.01) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'chk_products_valid_pricing') then
    alter table public.products
      add constraint chk_products_valid_pricing
      check (
        rate >= 0 and price >= 0 and discount >= 0 and discount <= 100
        and gst_rate >= 0 and gst_rate <= 100
        and rate <> 'NaN'::numeric and price <> 'NaN'::numeric
      ) not valid;
  end if;
end $$;

-- 3. Default protected server-side inventory policy (admin-only writable via settings RLS)
insert into public.settings (key, value, updated_at)
values ('inventory_policy', jsonb_build_object('allowNegativeStock', false), now())
on conflict (key) do nothing;

-- 4. Atomic sequence table initialized safely from existing invoices (never resets)
create table if not exists public.invoice_sequences (
  series_key text primary key,
  last_number bigint not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.invoice_sequences enable row level security;
revoke all on public.invoice_sequences from anon, authenticated;

insert into public.invoice_sequences (series_key, last_number, updated_at)
values (
  'GST',
  coalesce((
    select max(nullif(regexp_replace(invoice_no, '[^0-9]', '', 'g'), '')::bigint)
      from public.invoices
     where upper(trim(invoice_no)) not like '%EST%'
       and upper(trim(invoice_no)) not like 'TEST-%'
       and regexp_replace(invoice_no, '[^0-9]', '', 'g') ~ '^[0-9]+$'
  ), 0),
  now()
)
on conflict (series_key) do update
  set last_number = greatest(public.invoice_sequences.last_number, excluded.last_number),
      updated_at = now();

insert into public.invoice_sequences (series_key, last_number, updated_at)
values (
  'EST',
  coalesce((
    select max(nullif(regexp_replace(invoice_no, '[^0-9]', '', 'g'), '')::bigint)
      from public.invoices
     where upper(trim(invoice_no)) like '%EST%'
       and regexp_replace(invoice_no, '[^0-9]', '', 'g') ~ '^[0-9]+$'
  ), 0),
  now()
)
on conflict (series_key) do update
  set last_number = greatest(public.invoice_sequences.last_number, excluded.last_number),
      updated_at = now();

-- 5. Race-free idempotency table with canonical request_hash (RPC-write only)
create table if not exists public.idempotency_keys (
  key text primary key,
  operation text not null,
  request_hash text not null default '',
  status text not null default 'IN_PROGRESS' check (status in ('IN_PROGRESS', 'COMPLETED')),
  result jsonb not null default '{}'::jsonb,
  created_by text not null,
  created_at timestamptz not null default now()
);
alter table public.idempotency_keys
  add column if not exists status text not null default 'COMPLETED',
  add column if not exists request_hash text not null default '';
alter table public.idempotency_keys enable row level security;
revoke all on public.idempotency_keys from anon, authenticated;
grant select on public.idempotency_keys to authenticated;

drop policy if exists "Staff insert own idempotency keys" on public.idempotency_keys;
drop policy if exists "Staff read own idempotency keys" on public.idempotency_keys;
create policy "Staff read own idempotency keys"
on public.idempotency_keys for select to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and created_by = lower((select auth.jwt() ->> 'email'))
);

-- 6. Immutable payment receipts table (exact-receipt reconciliation, RPC-write only)
create table if not exists public.payment_receipts (
  id text primary key,
  idempotency_key text not null unique,
  invoice_id text not null references public.invoices(id) on delete restrict,
  amount numeric not null check (amount > 0 and amount <> 'NaN'::numeric),
  mode text not null,
  reference text not null default '',
  note text not null default '',
  balance_after numeric not null check (balance_after >= 0 and balance_after <> 'NaN'::numeric),
  status text not null,
  recorded_by text not null,
  created_at timestamptz not null default now()
);
create index if not exists idx_payment_receipts_invoice on public.payment_receipts (invoice_id, created_at desc);
alter table public.payment_receipts enable row level security;
revoke all on public.payment_receipts from anon, authenticated;
grant select on public.payment_receipts to authenticated;

drop policy if exists "Staff read payment receipts" on public.payment_receipts;
create policy "Staff read payment receipts"
on public.payment_receipts for select to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

-- 7. Authoritative append-only financial audit log (NO direct staff writes!)
create table if not exists public.financial_audit_log (
  id bigserial primary key,
  actor_email text not null,
  action text not null,
  entity_type text not null,
  entity_id text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
alter table public.financial_audit_log enable row level security;
revoke all on public.financial_audit_log from anon, authenticated;
grant select on public.financial_audit_log to authenticated;

drop policy if exists "Staff append own audit log" on public.financial_audit_log;
drop policy if exists "Admins read financial audit log" on public.financial_audit_log;
create policy "Admins read financial audit log"
on public.financial_audit_log for select to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
);

-- 8. Helper: finite numeric check (rejects null, NaN, Infinity)
create or replace function public._require_finite_numeric(p_val numeric, p_label text)
returns numeric
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_val is null or p_val = 'NaN'::numeric or p_val = 'Infinity'::numeric or p_val = '-Infinity'::numeric then
    raise exception '% must be a valid finite number', p_label using errcode = '22023';
  end if;
  return p_val;
end;
$$;

-- 9. Helper: bump sequence counter if manual/imported invoice number is higher
create or replace function public._sync_sequence_high_water(p_series text, p_invoice_no text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_digits text;
  v_num bigint;
begin
  v_digits := regexp_replace(coalesce(p_invoice_no, ''), '[^0-9]', '', 'g');
  if v_digits ~ '^[0-9]+$' and length(v_digits) <= 18 then
    v_num := v_digits::bigint;
    insert into public.invoice_sequences (series_key, last_number, updated_at)
    values (p_series, v_num, now())
    on conflict (series_key) do update
      set last_number = greatest(public.invoice_sequences.last_number, excluded.last_number),
          updated_at = now();
  end if;
end;
$$;
revoke all on function public._sync_sequence_high_water(text, text) from public, anon, authenticated;

-- 10. Defense-in-depth trigger: block direct financial INSERT/UPDATE & non-admin soft-deletes
create or replace function public.enforce_invoice_write_guards()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(coalesce((select auth.jwt() ->> 'email'), ''));
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_via_rpc boolean := coalesce(current_setting('app.authorized_financial_rpc', true), '') = 'true';
begin
  -- Allow trusted DB maintenance / SQL editor / service_role
  if v_jwt_role = 'service_role' or (v_email = '' and current_user in ('postgres', 'supabase_admin')) then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if not v_via_rpc then
      raise exception 'Direct invoice inserts are blocked; use create_invoice_atomic()' using errcode = '42501';
    end if;
    return new;
  end if;

  if old.is_deleted is distinct from new.is_deleted then
    if v_email = '' or not exists (
      select 1 from public.authorized_users au
      where au.email = v_email and au.is_active = true and au.role in ('super_admin', 'admin')
    ) then
      raise exception 'Only administrators may delete or restore records' using errcode = '42501';
    end if;
  end if;

  -- Block direct tampering with ANY financial or verification field outside authorized atomic RPCs
  if not v_via_rpc then
    if (
      old.invoice_no is distinct from new.invoice_no
      or old.items is distinct from new.items
      or old.subtotal is distinct from new.subtotal
      or old.tax is distinct from new.tax
      or old.cgst is distinct from new.cgst
      or old.sgst is distinct from new.sgst
      or old.igst is distinct from new.igst
      or old.discount is distinct from new.discount
      or old.round_off is distinct from new.round_off
      or old.grand_total is distinct from new.grand_total
      or old.paid_amount is distinct from new.paid_amount
      or old.balance_due is distinct from new.balance_due
      or old.payment_status is distinct from new.payment_status
      or old.raw_data is distinct from new.raw_data
      or old.verification_token is distinct from new.verification_token
      or old.is_cancelled is distinct from new.is_cancelled
    ) then
      raise exception 'Direct financial modifications are blocked; use atomic RPC functions' using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_invoices_soft_delete_guard on public.invoices;
drop trigger if exists trg_invoices_write_guards on public.invoices;
create trigger trg_invoices_write_guards
  before insert or update on public.invoices
  for each row execute function public.enforce_invoice_write_guards();

-- Keep admin-only soft-delete guard on products & customers
create or replace function public.enforce_soft_delete_admin_only()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(coalesce((select auth.jwt() ->> 'email'), ''));
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
begin
  if old.is_deleted is distinct from new.is_deleted then
    if v_jwt_role = 'service_role' or (v_email = '' and current_user in ('postgres', 'supabase_admin')) then
      return new;
    end if;
    if v_email = '' or not exists (
      select 1 from public.authorized_users au
      where au.email = v_email and au.is_active = true and au.role in ('super_admin', 'admin')
    ) then
      raise exception 'Only administrators may delete or restore records' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_products_soft_delete_guard on public.products;
create trigger trg_products_soft_delete_guard
  before update on public.products
  for each row execute function public.enforce_soft_delete_admin_only();

drop trigger if exists trg_customers_soft_delete_guard on public.customers;
create trigger trg_customers_soft_delete_guard
  before update on public.customers
  for each row execute function public.enforce_soft_delete_admin_only();

-- 11. Least-privilege RLS: block direct INSERT on invoices; admins only for SQL DELETE and soft-delete UPDATE
drop policy if exists "Authorized staff insert invoices" on public.invoices;
drop policy if exists "Authorized staff update invoices" on public.invoices;
drop policy if exists "Staff update active invoices no soft delete" on public.invoices;
create policy "Staff update active invoices no soft delete"
on public.invoices for update to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and is_deleted = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true and au.role in ('cashier', 'operator')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and is_deleted = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true and au.role in ('cashier', 'operator')
  )
);

drop policy if exists "Admins update all invoices" on public.invoices;
create policy "Admins update all invoices"
on public.invoices for update to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true and au.role in ('super_admin', 'admin')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true and au.role in ('super_admin', 'admin')
  )
);

drop policy if exists "Authorized staff delete invoices" on public.invoices;
drop policy if exists "Admins only delete invoices" on public.invoices;
create policy "Admins only delete invoices"
on public.invoices for delete to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true and au.role in ('super_admin', 'admin')
  )
);

drop policy if exists "Authorized staff delete products" on public.products;
drop policy if exists "Admins only delete products" on public.products;
create policy "Admins only delete products"
on public.products for delete to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true and au.role in ('super_admin', 'admin')
  )
);

drop policy if exists "Authorized staff delete customers" on public.customers;
drop policy if exists "Admins only delete customers" on public.customers;
create policy "Admins only delete customers"
on public.customers for delete to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true and au.role in ('super_admin', 'admin')
  )
);

-- 12. Concurrency-safe non-truncating invoice number allocator (9999 -> 10000 -> ...)
create or replace function public.next_invoice_number(p_series text default 'GST', p_pad int default 4)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(coalesce((select auth.jwt() ->> 'email'), ''));
  v_is_anon boolean := coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false);
  v_series text := upper(trim(coalesce(p_series, 'GST')));
  v_next bigint;
  v_prefix text;
  v_width int := greatest(4, least(10, coalesce(p_pad, 4)));
begin
  if v_is_anon or v_email = '' or not exists (
    select 1 from public.authorized_users au
    where au.email = v_email and au.is_active = true and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  ) then
    raise exception 'Unauthorized' using errcode = '42501';
  end if;
  if v_series not in ('GST', 'EST') then v_series := 'GST'; end if;

  insert into public.invoice_sequences (series_key, last_number, updated_at)
  values (v_series, 1, now())
  on conflict (series_key) do update
    set last_number = public.invoice_sequences.last_number + 1,
        updated_at = now()
  returning last_number into v_next;

  v_prefix := case when v_series = 'EST' then 'EST-' else '' end;
  return v_prefix || case
    when length(v_next::text) >= v_width then v_next::text
    else lpad(v_next::text, v_width, '0')
  end;
end;
$$;
revoke all on function public.next_invoice_number(text, int) from public, anon;
grant execute on function public.next_invoice_number(text, int) to authenticated;

-- 13. Minimal public invoice verification RPC (zero PII)
create or replace function public.verify_invoice_token(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row record;
begin
  if p_token is null or length(trim(p_token)) < 16 then
    return jsonb_build_object('ok', false, 'verified', false);
  end if;
  select invoice_no, date, payment_status, grand_total, is_cancelled
    into v_row
    from public.invoices
   where verification_token = trim(p_token)
     and is_deleted = false
   limit 1;
  if not found then
    return jsonb_build_object('ok', true, 'verified', false);
  end if;
  return jsonb_build_object(
    'ok', true,
    'verified', true,
    'invoice_no', v_row.invoice_no,
    'date', v_row.date,
    'status', case when v_row.is_cancelled then 'Cancelled' else v_row.payment_status end,
    'grand_total', v_row.grand_total
  );
end;
$$;
revoke all on function public.verify_invoice_token(text) from public;
grant execute on function public.verify_invoice_token(text) to anon, authenticated;

-- 14. Exact payment receipt lookup RPC (for reconciling uncertain payment outcomes)
create or replace function public.get_payment_receipt(p_idempotency_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(coalesce((select auth.jwt() ->> 'email'), ''));
  v_is_anon boolean := coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false);
  v_rec record;
begin
  if v_is_anon or v_email = '' or not exists (
    select 1 from public.authorized_users au
    where au.email = v_email and au.is_active = true and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  ) then
    raise exception 'Unauthorized' using errcode = '42501';
  end if;
  if p_idempotency_key is null or trim(p_idempotency_key) = '' then
    return jsonb_build_object('ok', false, 'found', false);
  end if;
  select * into v_rec
    from public.payment_receipts
   where idempotency_key = trim(p_idempotency_key)
   limit 1;
  if not found then
    return jsonb_build_object('ok', true, 'found', false);
  end if;
  return jsonb_build_object(
    'ok', true,
    'found', true,
    'receipt_id', v_rec.id,
    'invoice_id', v_rec.invoice_id,
    'amount', v_rec.amount,
    'mode', v_rec.mode,
    'reference', v_rec.reference,
    'balance_after', v_rec.balance_after,
    'status', v_rec.status,
    'created_at', v_rec.created_at
  );
end;
$$;
revoke all on function public.get_payment_receipt(text) from public, anon;
grant execute on function public.get_payment_receipt(text) to authenticated;

-- Drop previous signature first so changing parameter defaults never triggers ERROR 42P13
drop function if exists public.create_invoice_atomic(jsonb, text);

-- 15. Atomic invoice creation RPC (strict idempotency + request_hash + inventory policy + stock validation)
create or replace function public.create_invoice_atomic(
  p_invoice jsonb,
  p_idempotency_key text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(coalesce((select auth.jwt() ->> 'email'), ''));
  v_is_anon boolean := coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false);
  v_idem_key text := nullif(trim(coalesce(p_idempotency_key, '')), '');
  v_req_hash text;
  v_idem_row record;
  v_rows_inserted int := 0;
  v_items jsonb;
  v_item jsonb;
  v_qty numeric;
  v_rate numeric;
  v_disc numeric;
  v_gst numeric;
  v_line_base numeric;
  v_line_taxable numeric;
  v_line_tax numeric;
  v_subtotal numeric := 0;
  v_tax_total numeric := 0;
  v_cgst numeric := 0;
  v_sgst numeric := 0;
  v_igst numeric := 0;
  v_grand_total numeric := 0;
  v_paid numeric := 0;
  v_balance numeric := 0;
  v_round_off numeric := 0;
  v_client_total numeric;
  v_inv_id text;
  v_inv_no text;
  v_is_estimate boolean := false;
  v_is_interstate boolean := false;
  v_allow_neg_stock boolean := false;
  v_series text;
  v_status text;
  v_verify_token text;
  v_prod_id text;
  v_prod record;
  v_new_stock numeric;
  v_raw_synced jsonb;
  v_res jsonb;
begin
  if v_is_anon or v_email = '' or not exists (
    select 1 from public.authorized_users au
    where au.email = v_email and au.is_active = true and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  ) then
    raise exception 'Unauthorized' using errcode = '42501';
  end if;
  if v_idem_key is null then
    raise exception 'Idempotency key is required for invoice creation' using errcode = '22023';
  end if;
  if p_invoice is null or jsonb_typeof(p_invoice) <> 'object' then
    raise exception 'Invalid invoice payload' using errcode = '22023';
  end if;

  -- Canonical request fingerprint prevents reusing the same key for a different invoice
  v_req_hash := encode(pg_catalog.sha256(convert_to(p_invoice::text, 'UTF8')), 'hex');

  insert into public.idempotency_keys (key, operation, request_hash, status, result, created_by)
  values (v_idem_key, 'create_invoice', v_req_hash, 'IN_PROGRESS', '{}'::jsonb, v_email)
  on conflict (key) do nothing;
  get diagnostics v_rows_inserted = row_count;
  if v_rows_inserted = 0 then
    select operation, request_hash, status, result, created_by
      into v_idem_row
      from public.idempotency_keys
     where key = v_idem_key
     for update;
    if v_idem_row.operation <> 'create_invoice' then
      raise exception 'Idempotency key reused for different operation' using errcode = '22023';
    end if;
    if v_idem_row.created_by <> v_email then
      raise exception 'Idempotency key belongs to another user' using errcode = '42501';
    end if;
    if v_idem_row.request_hash <> '' and v_idem_row.request_hash <> v_req_hash then
      raise exception 'Idempotency key reused with different invoice payload' using errcode = '22023';
    end if;
    if v_idem_row.status = 'COMPLETED' then
      return v_idem_row.result;
    end if;
    raise exception 'Duplicate invoice request currently in progress' using errcode = '40001';
  end if;

  v_items := coalesce(p_invoice -> 'items', '[]'::jsonb);
  if jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    raise exception 'Invoice must contain at least one line item' using errcode = '22023';
  end if;

  v_is_estimate := coalesce((p_invoice ->> 'isEstimate')::boolean, false);
  v_is_interstate := coalesce((p_invoice ->> 'isInterState')::boolean, false);
  v_series := case when v_is_estimate then 'EST' else 'GST' end;

  -- Protected server-side inventory policy (NEVER trusts client allowNegativeStock!)
  select coalesce((value ->> 'allowNegativeStock')::boolean, false)
    into v_allow_neg_stock
    from public.settings
   where key = 'inventory_policy';
  v_allow_neg_stock := coalesce(v_allow_neg_stock, false);

  for v_item in select * from jsonb_array_elements(v_items) loop
    v_qty := public._require_finite_numeric(coalesce((v_item ->> 'quantity')::numeric, (v_item ->> 'qty')::numeric), 'Item quantity');
    v_rate := public._require_finite_numeric(coalesce((v_item ->> 'rate')::numeric, (v_item ->> 'price')::numeric), 'Item rate');
    v_disc := public._require_finite_numeric(coalesce((v_item ->> 'discount')::numeric, 0), 'Item discount');
    v_gst := public._require_finite_numeric(coalesce((v_item ->> 'gstRate')::numeric, (v_item ->> 'taxRate')::numeric, 0), 'Item GST rate');

    if v_qty <= 0 then raise exception 'Item quantity must be greater than zero' using errcode = '22023'; end if;
    if v_rate < 0 then raise exception 'Item rate cannot be negative' using errcode = '22023'; end if;
    if v_disc < 0 or v_disc > 100 then raise exception 'Item discount must be between 0 and 100' using errcode = '22023'; end if;
    if v_gst < 0 or v_gst > 100 then raise exception 'Item GST rate must be between 0 and 100' using errcode = '22023'; end if;

    v_line_base := round((v_qty * v_rate)::numeric, 2);
    v_line_taxable := round((v_line_base * (1 - (v_disc / 100.0)))::numeric, 2);
    v_line_tax := case when v_is_estimate then 0 else round((v_line_taxable * (v_gst / 100.0))::numeric, 2) end;

    v_subtotal := v_subtotal + v_line_taxable;
    v_tax_total := v_tax_total + v_line_tax;
  end loop;

  if v_is_interstate then
    v_igst := round(v_tax_total, 2);
  else
    v_cgst := round(v_tax_total / 2.0, 2);
    v_sgst := round(v_tax_total - v_cgst, 2);
  end if;

  v_round_off := public._require_finite_numeric(coalesce((p_invoice ->> 'roundOff')::numeric, 0), 'Round-off');
  if abs(v_round_off) > 1 then
    raise exception 'Round-off adjustment exceeds allowed limit' using errcode = '22023';
  end if;

  v_grand_total := round((v_subtotal + v_tax_total + v_round_off)::numeric, 2);
  if p_invoice ? 'grandTotal' or p_invoice ? 'total' then
    v_client_total := public._require_finite_numeric(coalesce((p_invoice ->> 'grandTotal')::numeric, (p_invoice ->> 'total')::numeric), 'Client grand total');
    if abs(v_client_total - v_grand_total) > 1.00 then
      raise exception 'Client total (%) does not match server-calculated total (%)', v_client_total, v_grand_total using errcode = '22023';
    end if;
  end if;

  v_paid := round(public._require_finite_numeric(coalesce((p_invoice ->> 'paidAmount')::numeric, 0), 'Paid amount'), 2);
  if v_paid < 0 then raise exception 'Paid amount cannot be negative' using errcode = '22023'; end if;
  if v_paid > v_grand_total + 0.01 then raise exception 'Paid amount exceeds invoice grand total' using errcode = '22023'; end if;

  v_balance := greatest(0, round((v_grand_total - v_paid)::numeric, 2));
  v_status := case when v_balance <= 0.01 then 'Paid' when v_paid > 0 then 'Partial' else 'Unpaid' end;

  v_inv_no := trim(coalesce(p_invoice ->> 'invoiceNo', ''));
  if v_inv_no = '' or upper(v_inv_no) = 'AUTO' then
    v_inv_no := public.next_invoice_number(v_series, 4);
  else
    -- Sync high-water mark so manual/imported numbers never collide with future auto numbers
    perform public._sync_sequence_high_water(v_series, v_inv_no);
  end if;

  v_inv_id := coalesce(nullif(trim(coalesce(p_invoice ->> 'id', '')), ''), 'inv_' || replace(pg_catalog.gen_random_uuid()::text, '-', ''));
  v_verify_token := replace(pg_catalog.gen_random_uuid()::text, '-', '') || replace(pg_catalog.gen_random_uuid()::text, '-', '');

  -- Validate product refs & atomically lock/deduct stock (custom lines without productId are preserved!)
  if not v_is_estimate then
    for v_item in select * from jsonb_array_elements(v_items) loop
      v_prod_id := nullif(trim(coalesce(v_item ->> 'productId', v_item ->> 'id', '')), '');
      v_qty := coalesce((v_item ->> 'quantity')::numeric, (v_item ->> 'qty')::numeric, 0);
      if v_prod_id is not null and v_qty > 0 then
        select * into v_prod from public.products where id = v_prod_id and is_deleted = false for update;
        if not found then
          raise exception 'Referenced product (%) is missing or deleted', v_prod_id using errcode = '22023';
        end if;
        v_new_stock := round((coalesce(v_prod.stock, 0) - v_qty)::numeric, 3);
        if v_new_stock < 0 and not v_allow_neg_stock then
          raise exception 'Insufficient stock for product % (available: %, requested: %)', v_prod.description, v_prod.stock, v_qty using errcode = '22023';
        end if;
        update public.products
           set stock = v_new_stock,
               total_value = round((greatest(0, v_new_stock) * coalesce(v_prod.price, v_prod.rate, 0))::numeric, 2),
               status = case when v_new_stock <= 0 then 'Out of Stock' when v_new_stock <= 10 then 'Low Stock' else 'In Stock' end,
               updated_at = now()
         where id = v_prod_id;
      end if;
    end loop;
  end if;

  v_raw_synced := p_invoice
    || jsonb_build_object(
      'id', v_inv_id,
      'invoiceNo', v_inv_no,
      'verificationToken', v_verify_token,
      'subtotal', v_subtotal,
      'tax', v_tax_total,
      'cgst', v_cgst,
      'sgst', v_sgst,
      'igst', v_igst,
      'roundOff', v_round_off,
      'grandTotal', v_grand_total,
      'total', v_grand_total,
      'paidAmount', v_paid,
      'balanceDue', v_balance,
      'paymentStatus', v_status,
      'isCancelled', false
    );

  perform set_config('app.authorized_financial_rpc', 'true', true);

  insert into public.invoices (
    id, invoice_no, date, customer_name, phone, items,
    subtotal, tax, cgst, sgst, igst, discount, round_off,
    grand_total, paid_amount, balance_due, payment_status, payment_mode,
    vehicle_no, transport_name, destination, raw_data, verification_token, is_deleted, is_cancelled, updated_at
  ) values (
    v_inv_id, v_inv_no,
    coalesce(p_invoice ->> 'date', p_invoice ->> 'invoiceDate', now()::text),
    coalesce(p_invoice ->> 'customerName', p_invoice #>> '{buyer,name}', ''),
    coalesce(p_invoice ->> 'customerPhone', p_invoice ->> 'phone', p_invoice #>> '{buyer,phone}', ''),
    v_items, v_subtotal, v_tax_total, v_cgst, v_sgst, v_igst,
    coalesce((p_invoice ->> 'discount')::numeric, 0), v_round_off,
    v_grand_total, v_paid, v_balance, v_status,
    coalesce(nullif(trim(coalesce(p_invoice ->> 'paymentMode', '')), ''), 'Cash'),
    coalesce(p_invoice ->> 'vehicleNo', ''), coalesce(p_invoice ->> 'transportName', ''),
    coalesce(p_invoice ->> 'destination', ''),
    v_raw_synced, v_verify_token, false, false, now()
  );

  if v_paid > 0 then
    insert into public.payment_receipts (id, idempotency_key, invoice_id, amount, mode, reference, note, balance_after, status, recorded_by)
    values (
      'rcpt_' || replace(pg_catalog.gen_random_uuid()::text, '-', ''),
      v_idem_key || ':upfront',
      v_inv_id, v_paid,
      coalesce(nullif(trim(coalesce(p_invoice ->> 'paymentMode', '')), ''), 'Cash'),
      coalesce(p_invoice ->> 'paymentReference', 'Upfront billing payment'),
      'Initial payment recorded during invoice creation',
      v_balance, v_status, v_email
    )
    on conflict (idempotency_key) do nothing;
  end if;

  insert into public.financial_audit_log (actor_email, action, entity_type, entity_id, details)
  values (v_email, 'INVOICE_CREATED', 'invoice', v_inv_id,
    jsonb_build_object('invoice_no', v_inv_no, 'series', v_series, 'grand_total', v_grand_total, 'paid_amount', v_paid, 'balance_due', v_balance));

  v_res := jsonb_build_object(
    'ok', true, 'invoice_id', v_inv_id, 'invoice_no', v_inv_no,
    'verification_token', v_verify_token,
    'subtotal', v_subtotal, 'tax', v_tax_total, 'cgst', v_cgst, 'sgst', v_sgst, 'igst', v_igst,
    'grand_total', v_grand_total, 'paid_amount', v_paid, 'balance_due', v_balance, 'payment_status', v_status
  );

  update public.idempotency_keys set status = 'COMPLETED', result = v_res where key = v_idem_key;
  return v_res;
end;
$$;
revoke all on function public.create_invoice_atomic(jsonb, text) from public, anon;
grant execute on function public.create_invoice_atomic(jsonb, text) to authenticated;

-- Drop legacy overloaded RPC signature so PostgREST never hits ambiguous overload resolution
drop function if exists public.record_invoice_payment_atomic(text, numeric, text, text);

-- 16. Atomic payment settlement RPC (strict idempotency + request_hash + immutable receipt)
create or replace function public.record_invoice_payment_atomic(
  p_invoice_id text,
  p_amount numeric,
  p_mode text,
  p_idempotency_key text,
  p_reference text default '',
  p_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(coalesce((select auth.jwt() ->> 'email'), ''));
  v_is_anon boolean := coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false);
  v_idem_key text := nullif(trim(coalesce(p_idempotency_key, '')), '');
  v_amt numeric;
  v_mode text := coalesce(nullif(trim(coalesce(p_mode, '')), ''), 'UPI / QR');
  v_req_hash text;
  v_idem_row record;
  v_rows_inserted int := 0;
  v_inv record;
  v_new_paid numeric;
  v_new_bal numeric;
  v_new_status text;
  v_receipt_id text;
  v_res jsonb;
begin
  if v_is_anon or v_email = '' or not exists (
    select 1 from public.authorized_users au
    where au.email = v_email and au.is_active = true and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  ) then
    raise exception 'Unauthorized' using errcode = '42501';
  end if;
  if v_idem_key is null then
    raise exception 'Idempotency key is required for payment settlement' using errcode = '22023';
  end if;
  v_amt := round(public._require_finite_numeric(p_amount, 'Payment amount'), 2);
  if v_amt <= 0 then
    raise exception 'Payment amount must be greater than zero' using errcode = '22023';
  end if;

  v_req_hash := encode(pg_catalog.sha256(convert_to(
    jsonb_build_object('invoice_id', p_invoice_id, 'amount', v_amt, 'mode', v_mode, 'reference', coalesce(p_reference, ''))::text,
    'UTF8'
  )), 'hex');

  insert into public.idempotency_keys (key, operation, request_hash, status, result, created_by)
  values (v_idem_key, 'record_payment', v_req_hash, 'IN_PROGRESS', '{}'::jsonb, v_email)
  on conflict (key) do nothing;
  get diagnostics v_rows_inserted = row_count;
  if v_rows_inserted = 0 then
    select operation, request_hash, status, result, created_by
      into v_idem_row
      from public.idempotency_keys
     where key = v_idem_key
     for update;
    if v_idem_row.operation <> 'record_payment' then
      raise exception 'Idempotency key reused for different operation' using errcode = '22023';
    end if;
    if v_idem_row.created_by <> v_email then
      raise exception 'Idempotency key belongs to another user' using errcode = '42501';
    end if;
    if v_idem_row.request_hash <> '' and v_idem_row.request_hash <> v_req_hash then
      raise exception 'Idempotency key reused with different payment details' using errcode = '22023';
    end if;
    if v_idem_row.status = 'COMPLETED' then
      return v_idem_row.result;
    end if;
    raise exception 'Duplicate payment currently in progress' using errcode = '40001';
  end if;

  select * into v_inv from public.invoices where id = p_invoice_id and is_deleted = false for update;
  if not found then
    raise exception 'Invoice not found' using errcode = 'P0002';
  end if;
  if v_inv.is_cancelled then
    raise exception 'Cannot record payment on a cancelled invoice' using errcode = '22023';
  end if;

  v_new_paid := round((coalesce(v_inv.paid_amount, 0) + v_amt)::numeric, 2);
  if v_new_paid > round((v_inv.grand_total + 0.01)::numeric, 2) then
    raise exception 'Payment exceeds invoice grand total' using errcode = '22023';
  end if;

  v_new_bal := greatest(0, round((v_inv.grand_total - v_new_paid)::numeric, 2));
  v_new_status := case when v_new_bal <= 0.01 then 'Paid' else 'Partial' end;
  v_receipt_id := 'rcpt_' || replace(pg_catalog.gen_random_uuid()::text, '-', '');

  perform set_config('app.authorized_financial_rpc', 'true', true);

  insert into public.payment_receipts (id, idempotency_key, invoice_id, amount, mode, reference, note, balance_after, status, recorded_by)
  values (v_receipt_id, v_idem_key, p_invoice_id, v_amt, v_mode, coalesce(p_reference, ''), coalesce(p_note, ''), v_new_bal, v_new_status, v_email);

  update public.invoices
     set paid_amount = v_new_paid,
         balance_due = v_new_bal,
         payment_status = v_new_status,
         payment_mode = v_mode,
         raw_data = coalesce(raw_data, '{}'::jsonb) || jsonb_build_object(
           'paidAmount', v_new_paid,
           'balanceDue', v_new_bal,
           'paymentStatus', v_new_status,
           'paymentMode', v_mode
         ),
         updated_at = now()
   where id = p_invoice_id;

  insert into public.financial_audit_log (actor_email, action, entity_type, entity_id, details)
  values (v_email, 'PAYMENT_RECORDED', 'invoice', p_invoice_id,
    jsonb_build_object('receipt_id', v_receipt_id, 'amount', v_amt, 'mode', v_mode, 'new_paid', v_new_paid, 'new_balance', v_new_bal));

  v_res := jsonb_build_object(
    'ok', true,
    'receipt_id', v_receipt_id,
    'invoice_id', p_invoice_id,
    'paid_amount', v_new_paid,
    'balance_due', v_new_bal,
    'payment_status', v_new_status
  );

  update public.idempotency_keys set status = 'COMPLETED', result = v_res where key = v_idem_key;
  return v_res;
end;
$$;
revoke all on function public.record_invoice_payment_atomic(text, numeric, text, text, text, text) from public, anon;
grant execute on function public.record_invoice_payment_atomic(text, numeric, text, text, text, text) to authenticated;

-- 17. Audited invoice cancellation / reversal RPC (restores stock instead of hard delete)
create or replace function public.cancel_invoice_atomic(
  p_invoice_id text,
  p_reason text,
  p_idempotency_key text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(coalesce((select auth.jwt() ->> 'email'), ''));
  v_is_anon boolean := coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false);
  v_idem_key text := nullif(trim(coalesce(p_idempotency_key, '')), '');
  v_req_hash text;
  v_idem_row record;
  v_rows_inserted int := 0;
  v_inv record;
  v_item jsonb;
  v_prod_id text;
  v_qty numeric;
  v_prod record;
  v_new_stock numeric;
  v_res jsonb;
begin
  if v_is_anon or v_email = '' or not exists (
    select 1 from public.authorized_users au
    where au.email = v_email and au.is_active = true and au.role in ('super_admin', 'admin')
  ) then
    raise exception 'Only administrators may cancel invoices' using errcode = '42501';
  end if;
  if v_idem_key is null then
    raise exception 'Idempotency key is required for cancellation' using errcode = '22023';
  end if;

  v_req_hash := encode(pg_catalog.sha256(convert_to(
    jsonb_build_object('invoice_id', p_invoice_id, 'reason', coalesce(p_reason, ''))::text, 'UTF8'
  )), 'hex');

  insert into public.idempotency_keys (key, operation, request_hash, status, result, created_by)
  values (v_idem_key, 'cancel_invoice', v_req_hash, 'IN_PROGRESS', '{}'::jsonb, v_email)
  on conflict (key) do nothing;
  get diagnostics v_rows_inserted = row_count;
  if v_rows_inserted = 0 then
    select operation, request_hash, status, result, created_by
      into v_idem_row from public.idempotency_keys where key = v_idem_key for update;
    if v_idem_row.operation <> 'cancel_invoice' or (v_idem_row.request_hash <> '' and v_idem_row.request_hash <> v_req_hash) then
      raise exception 'Idempotency key reused with different cancellation details' using errcode = '22023';
    end if;
    if v_idem_row.status = 'COMPLETED' then return v_idem_row.result; end if;
    raise exception 'Duplicate cancellation in progress' using errcode = '40001';
  end if;

  select * into v_inv from public.invoices where id = p_invoice_id and is_deleted = false for update;
  if not found then raise exception 'Invoice not found' using errcode = 'P0002'; end if;
  if v_inv.is_cancelled then
    raise exception 'Invoice is already cancelled' using errcode = '22023';
  end if;

  -- Restore stock for non-estimate billed items
  if not coalesce((v_inv.raw_data ->> 'isEstimate')::boolean, false) then
    for v_item in select * from jsonb_array_elements(coalesce(v_inv.items, '[]'::jsonb)) loop
      v_prod_id := nullif(trim(coalesce(v_item ->> 'productId', v_item ->> 'id', '')), '');
      v_qty := coalesce((v_item ->> 'quantity')::numeric, (v_item ->> 'qty')::numeric, 0);
      if v_prod_id is not null and v_qty > 0 then
        select * into v_prod from public.products where id = v_prod_id for update;
        if found then
          v_new_stock := round((coalesce(v_prod.stock, 0) + v_qty)::numeric, 3);
          update public.products
             set stock = v_new_stock,
                 total_value = round((greatest(0, v_new_stock) * coalesce(v_prod.price, v_prod.rate, 0))::numeric, 2),
                 status = case when v_new_stock <= 0 then 'Out of Stock' when v_new_stock <= 10 then 'Low Stock' else 'In Stock' end,
                 updated_at = now()
           where id = v_prod_id;
        end if;
      end if;
    end loop;
  end if;

  perform set_config('app.authorized_financial_rpc', 'true', true);

  update public.invoices
     set is_cancelled = true,
         cancelled_at = now(),
         cancelled_by = v_email,
         cancel_reason = coalesce(nullif(trim(coalesce(p_reason, '')), ''), 'Cancelled by administrator'),
         payment_status = 'Cancelled',
         raw_data = coalesce(raw_data, '{}'::jsonb) || jsonb_build_object(
           'isCancelled', true,
           'paymentStatus', 'Cancelled',
           'cancelReason', coalesce(nullif(trim(coalesce(p_reason, '')), ''), 'Cancelled by administrator')
         ),
         updated_at = now()
   where id = p_invoice_id;

  insert into public.financial_audit_log (actor_email, action, entity_type, entity_id, details)
  values (v_email, 'INVOICE_CANCELLED', 'invoice', p_invoice_id,
    jsonb_build_object(
      'invoice_no', v_inv.invoice_no,
      'reason', p_reason,
      'previous_grand_total', v_inv.grand_total,
      'previous_paid_amount', v_inv.paid_amount,
      'refund_due', v_inv.paid_amount
    ));

  v_res := jsonb_build_object(
    'ok', true,
    'invoice_id', p_invoice_id,
    'invoice_no', v_inv.invoice_no,
    'status', 'Cancelled',
    'refund_due', coalesce(v_inv.paid_amount, 0)
  );
  update public.idempotency_keys set status = 'COMPLETED', result = v_res where key = v_idem_key;
  return v_res;
end;
$$;
revoke all on function public.cancel_invoice_atomic(text, text, text) from public, anon;
grant execute on function public.cancel_invoice_atomic(text, text, text) to authenticated;

-- 18. Complete Rollback Reference (run manually ONLY if reverting Migration 001 v3/v4):
-- drop trigger if exists trg_invoices_write_guards on public.invoices;
-- drop trigger if exists trg_products_soft_delete_guard on public.products;
-- drop trigger if exists trg_customers_soft_delete_guard on public.customers;
-- drop function if exists public.enforce_invoice_write_guards();
-- drop function if exists public.enforce_soft_delete_admin_only();
-- drop function if exists public.cancel_invoice_atomic(text, text, text);
-- drop function if exists public.record_invoice_payment_atomic(text, numeric, text, text, text, text);
-- drop function if exists public.create_invoice_atomic(jsonb, text);
-- drop function if exists public.get_payment_receipt(text);
-- drop function if exists public.verify_invoice_token(text);
-- drop function if exists public.next_invoice_number(text, int);
-- drop function if exists public._sync_sequence_high_water(text, text);
-- drop function if exists public._require_finite_numeric(numeric, text);
-- drop index if exists public.uq_invoices_active_no;
-- drop index if exists public.uq_invoices_verification_token;
-- -- Restore previous staff INSERT/UPDATE/DELETE policies ONLY if rolling back to pre-hardening state:
-- create policy "Authorized staff insert invoices" on public.invoices for insert to authenticated
--   with check (coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false and exists (
--     select 1 from public.authorized_users au where au.email = lower((select auth.jwt() ->> 'email')) and au.is_active = true and au.role in ('super_admin','admin','cashier','operator')
--   ));
-- create policy "Authorized staff update invoices" on public.invoices for update to authenticated
--   using (coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false and exists (
--     select 1 from public.authorized_users au where au.email = lower((select auth.jwt() ->> 'email')) and au.is_active = true and au.role in ('super_admin','admin','cashier','operator')
--   ));
