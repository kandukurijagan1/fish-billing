-- ============================================================================
-- Migration 001: Least-Privilege RLS, Financial Constraints, Atomic Transactions,
-- Idempotency Keys, Concurrency-Safe Invoice Numbers & Minimal Token Verification
-- STATUS: REVIEW & TEST IN STAGING BEFORE RUNNING IN PRODUCTION!
-- NOTE: Do NOT run blindly without taking a Supabase database backup first.
-- ============================================================================

-- 1. Unique active invoice number constraint (prevents duplicate invoice numbers under concurrency)
create unique index if not exists uq_invoices_active_no
  on public.invoices (upper(trim(invoice_no)))
  where is_deleted = false;

-- 2. Non-destructive financial invariant CHECK constraints (NOT VALID prevents failing legacy rows)
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'chk_invoices_non_negative_totals') then
    alter table public.invoices
      add constraint chk_invoices_non_negative_totals
      check (grand_total >= 0 and paid_amount >= 0 and balance_due >= 0 and discount >= 0) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'chk_invoices_no_overpayment') then
    alter table public.invoices
      add constraint chk_invoices_no_overpayment
      check (paid_amount <= grand_total + 0.01) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'chk_products_valid_pricing') then
    alter table public.products
      add constraint chk_products_valid_pricing
      check (rate >= 0 and price >= 0 and discount >= 0 and discount <= 100 and gst_rate >= 0 and gst_rate <= 100) not valid;
  end if;
end $$;

-- 3. Public invoice verification token column (cryptographically random, unguessable)
alter table public.invoices
  add column if not exists verification_token text;

create unique index if not exists uq_invoices_verification_token
  on public.invoices (verification_token)
  where verification_token is not null;

-- 4. Atomic sequence table for concurrency-safe GST invoice numbering
create table if not exists public.invoice_sequences (
  series_key text primary key,
  last_number bigint not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.invoice_sequences enable row level security;
revoke all on public.invoice_sequences from anon, authenticated;

-- 5. Idempotency table (prevents duplicate invoices or double payment settlements on retry)
create table if not exists public.idempotency_keys (
  key text primary key,
  operation text not null,
  result jsonb not null default '{}'::jsonb,
  created_by text not null,
  created_at timestamptz not null default now()
);
alter table public.idempotency_keys enable row level security;
revoke all on public.idempotency_keys from anon;
grant select, insert on public.idempotency_keys to authenticated;

drop policy if exists "Staff read own idempotency keys" on public.idempotency_keys;
create policy "Staff read own idempotency keys"
on public.idempotency_keys for select to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and created_by = lower((select auth.jwt() ->> 'email'))
);

drop policy if exists "Staff insert own idempotency keys" on public.idempotency_keys;
create policy "Staff insert own idempotency keys"
on public.idempotency_keys for insert to authenticated
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and created_by = lower((select auth.jwt() ->> 'email'))
);

-- 6. Financial audit log (append-only; admins read, no edits/deletes allowed for staff)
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
revoke all on public.financial_audit_log from anon;
grant select, insert on public.financial_audit_log to authenticated;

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

drop policy if exists "Staff append own audit log" on public.financial_audit_log;
create policy "Staff append own audit log"
on public.financial_audit_log for insert to authenticated
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and actor_email = lower((select auth.jwt() ->> 'email'))
);

-- 7. Least-privilege tightening (SEC-07):
--    Cashiers/Operators can create & update normal records, but ONLY super_admin/admin may DELETE invoices/products/customers!
drop policy if exists "Authorized staff delete invoices" on public.invoices;
create policy "Admins only delete invoices"
on public.invoices for delete to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
);

drop policy if exists "Authorized staff delete products" on public.products;
create policy "Admins only delete products"
on public.products for delete to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
);

drop policy if exists "Authorized staff delete customers" on public.customers;
create policy "Admins only delete customers"
on public.customers for delete to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
);

-- 8. Concurrency-safe invoice number allocator (callable by authenticated staff via SECURITY INVOKER? No, sequence table locked;
--    keep revoked from anon and strictly validate active staff role + pinned search_path!)
create or replace function public.next_invoice_number(p_series text default 'GST', p_pad int default 4)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(coalesce((select auth.jwt() ->> 'email'), ''));
  v_is_anon boolean := coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false);
  v_next bigint;
begin
  if v_is_anon or v_email = '' or not exists (
    select 1 from public.authorized_users au
    where au.email = v_email and au.is_active = true and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  ) then
    raise exception 'Unauthorized' using errcode = '42501';
  end if;

  insert into public.invoice_sequences (series_key, last_number, updated_at)
  values (upper(trim(coalesce(p_series, 'GST'))), 1, now())
  on conflict (series_key) do update
    set last_number = public.invoice_sequences.last_number + 1,
        updated_at = now()
  returning last_number into v_next;

  return lpad(v_next::text, greatest(4, coalesce(p_pad, 4)), '0');
end;
$$;
revoke all on function public.next_invoice_number(text, int) from public, anon;
grant execute on function public.next_invoice_number(text, int) to authenticated;

-- 9. Minimal public invoice verification RPC (SEC-10: token-only, ZERO phone/address/ledger PII!)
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

  select invoice_no, date, payment_status, grand_total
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
    'status', v_row.payment_status,
    'grand_total', v_row.grand_total
  );
end;
$$;
revoke all on function public.verify_invoice_token(text) from public;
grant execute on function public.verify_invoice_token(text) to anon, authenticated;

-- 10. Atomic invoice payment settlement RPC (prevents negative/overpayment & duplicate settlements)
create or replace function public.record_invoice_payment_atomic(
  p_invoice_id text,
  p_amount numeric,
  p_mode text,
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
  v_existing jsonb;
  v_inv record;
  v_new_paid numeric;
  v_new_bal numeric;
  v_new_status text;
  v_res jsonb;
begin
  if v_is_anon or v_email = '' or not exists (
    select 1 from public.authorized_users au
    where au.email = v_email and au.is_active = true and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  ) then
    raise exception 'Unauthorized' using errcode = '42501';
  end if;

  if p_amount is null or p_amount <= 0 then
    raise exception 'Payment amount must be greater than zero' using errcode = '22023';
  end if;

  if p_idempotency_key is not null and trim(p_idempotency_key) <> '' then
    select result into v_existing from public.idempotency_keys where key = trim(p_idempotency_key);
    if found then
      return v_existing;
    end if;
  end if;

  select * into v_inv from public.invoices where id = p_invoice_id and is_deleted = false for update;
  if not found then
    raise exception 'Invoice not found' using errcode = 'P0002';
  end if;

  v_new_paid := round((coalesce(v_inv.paid_amount, 0) + p_amount)::numeric, 2);
  if v_new_paid > round((v_inv.grand_total + 0.01)::numeric, 2) then
    raise exception 'Payment exceeds invoice grand total' using errcode = '22023';
  end if;

  v_new_bal := greatest(0, round((v_inv.grand_total - v_new_paid)::numeric, 2));
  v_new_status := case when v_new_bal <= 0.01 then 'Paid' else 'Partial' end;

  update public.invoices
     set paid_amount = v_new_paid,
         balance_due = v_new_bal,
         payment_status = v_new_status,
         payment_mode = coalesce(nullif(trim(p_mode), ''), v_inv.payment_mode),
         updated_at = now()
   where id = p_invoice_id;

  insert into public.financial_audit_log (actor_email, action, entity_type, entity_id, details)
  values (v_email, 'PAYMENT_RECORDED', 'invoice', p_invoice_id,
          jsonb_build_object('amount', p_amount, 'mode', p_mode, 'new_paid', v_new_paid, 'new_balance', v_new_bal));

  v_res := jsonb_build_object('ok', true, 'invoice_id', p_invoice_id, 'paid_amount', v_new_paid, 'balance_due', v_new_bal, 'payment_status', v_new_status);

  if p_idempotency_key is not null and trim(p_idempotency_key) <> '' then
    insert into public.idempotency_keys (key, operation, result, created_by)
    values (trim(p_idempotency_key), 'record_payment', v_res, v_email)
    on conflict (key) do nothing;
  end if;

  return v_res;
end;
$$;
revoke all on function public.record_invoice_payment_atomic(text, numeric, text, text) from public, anon;
grant execute on function public.record_invoice_payment_atomic(text, numeric, text, text) to authenticated;

-- 11. Atomic rollback reference (run manually ONLY if needed to revert least-privilege DELETE policies):
-- drop function if exists public.record_invoice_payment_atomic(text, numeric, text, text);
-- drop function if exists public.verify_invoice_token(text);
-- drop function if exists public.next_invoice_number(text, int);
-- drop index if exists public.uq_invoices_active_no;
-- drop index if exists public.uq_invoices_verification_token;
