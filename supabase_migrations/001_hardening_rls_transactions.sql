-- ============================================================================
-- Migration 001 (v2 — Post-Remediation Audit Hardened)
-- Least-Privilege RLS (incl. Soft-Delete Protection), Financial Constraints,
-- Safe Sequence Initialization, Race-Free Atomic Idempotency Reservations,
-- Authoritative Audit Log (No Direct Staff Inserts), Atomic Billing & Payment
-- RPCs, and Minimal Zero-PII Token Verification.
--
-- STATUS: REVIEW & TEST IN STAGING BEFORE RUNNING IN PRODUCTION!
-- NOTE: Take a Supabase PostgreSQL backup before applying. Do NOT push blindly.
-- ============================================================================

-- 1. Unique active invoice number constraint (prevents duplicate invoice numbers under concurrency)
create unique index if not exists uq_invoices_active_no
  on public.invoices (upper(trim(invoice_no)))
  where is_deleted = false;

-- 2. Non-destructive financial invariant CHECK constraints (NOT VALID avoids failing legacy rows)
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

-- Backfill verification tokens for existing rows that do not yet have one (idempotent)
update public.invoices
   set verification_token = replace(pg_catalog.gen_random_uuid()::text, '-', '') || replace(pg_catalog.gen_random_uuid()::text, '-', '')
 where verification_token is null;

-- 4. Atomic sequence table for concurrency-safe GST/EST invoice numbering
create table if not exists public.invoice_sequences (
  series_key text primary key,
  last_number bigint not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.invoice_sequences enable row level security;
revoke all on public.invoice_sequences from anon, authenticated;

-- Safely initialize sequence counters from existing invoices so next_invoice_number() never collides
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

-- 5. Race-free idempotency table (ONLY controlled SECURITY DEFINER RPCs may write!)
create table if not exists public.idempotency_keys (
  key text primary key,
  operation text not null,
  status text not null default 'IN_PROGRESS' check (status in ('IN_PROGRESS', 'COMPLETED')),
  result jsonb not null default '{}'::jsonb,
  created_by text not null,
  created_at timestamptz not null default now()
);
alter table public.idempotency_keys
  add column if not exists status text not null default 'COMPLETED';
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

-- 6. Authoritative append-only financial audit log (NO direct staff INSERT/UPDATE/DELETE!)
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

-- 7. Least-privilege HARD DELETE + SOFT DELETE protection (SEC-07 & Audit Issue 4):
--    Cashiers/Operators can edit active rows ONLY (is_deleted must remain false).
--    ONLY active super_admin/admin may soft-delete (is_deleted: false -> true), restore, or SQL DELETE!

-- 7a. Invoices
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
      and au.is_active = true
      and au.role in ('cashier', 'operator')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and is_deleted = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('cashier', 'operator')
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
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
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
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
);

-- 7b. Products
drop policy if exists "Authorized staff update products" on public.products;
drop policy if exists "Staff update active products no soft delete" on public.products;
create policy "Staff update active products no soft delete"
on public.products for update to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and is_deleted = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('cashier', 'operator')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and is_deleted = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('cashier', 'operator')
  )
);

drop policy if exists "Admins update all products" on public.products;
create policy "Admins update all products"
on public.products for update to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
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
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
);

-- 7c. Customers
drop policy if exists "Authorized staff update customers" on public.customers;
drop policy if exists "Staff update active customers no soft delete" on public.customers;
create policy "Staff update active customers no soft delete"
on public.customers for update to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and is_deleted = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('cashier', 'operator')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and is_deleted = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('cashier', 'operator')
  )
);

drop policy if exists "Admins update all customers" on public.customers;
create policy "Admins update all customers"
on public.customers for update to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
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
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
);

-- 7d. Defense-in-depth trigger blocking soft-delete/restore flips by non-admins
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
    -- Permit trusted server maintenance / SQL editor / service_role only when no user JWT is present
    if v_jwt_role = 'service_role' or (v_email = '' and current_user in ('postgres', 'supabase_admin')) then
      return new;
    end if;

    if v_email = '' or not exists (
      select 1 from public.authorized_users au
      where au.email = v_email
        and au.is_active = true
        and au.role in ('super_admin', 'admin')
    ) then
      raise exception 'Only administrators may delete or restore records' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_invoices_soft_delete_guard on public.invoices;
create trigger trg_invoices_soft_delete_guard
  before update on public.invoices
  for each row execute function public.enforce_soft_delete_admin_only();

drop trigger if exists trg_products_soft_delete_guard on public.products;
create trigger trg_products_soft_delete_guard
  before update on public.products
  for each row execute function public.enforce_soft_delete_admin_only();

drop trigger if exists trg_customers_soft_delete_guard on public.customers;
create trigger trg_customers_soft_delete_guard
  before update on public.customers
  for each row execute function public.enforce_soft_delete_admin_only();

-- 8. Concurrency-safe invoice number allocator (checks existing max so it never collides)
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
begin
  if v_is_anon or v_email = '' or not exists (
    select 1 from public.authorized_users au
    where au.email = v_email and au.is_active = true and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  ) then
    raise exception 'Unauthorized' using errcode = '42501';
  end if;

  if v_series not in ('GST', 'EST') then
    v_series := 'GST';
  end if;

  insert into public.invoice_sequences (series_key, last_number, updated_at)
  values (v_series, 1, now())
  on conflict (series_key) do update
    set last_number = public.invoice_sequences.last_number + 1,
        updated_at = now()
  returning last_number into v_next;

  v_prefix := case when v_series = 'EST' then 'EST-' else '' end;
  -- Note: PostgreSQL lpad() truncates strings longer than target width, so only pad when shorter!
  return v_prefix || case
    when length(v_next::text) >= greatest(4, least(10, coalesce(p_pad, 4))) then v_next::text
    else lpad(v_next::text, greatest(4, least(10, coalesce(p_pad, 4))), '0')
  end;
end;
$$;
revoke all on function public.next_invoice_number(text, int) from public, anon;
grant execute on function public.next_invoice_number(text, int) to authenticated;

-- 9. Minimal public invoice verification RPC (SEC-10: token-only, ZERO PII!)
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

-- 10. Atomic invoice-and-inventory creation RPC (server-side math + stock lock + audit + race-free idempotency)
create or replace function public.create_invoice_atomic(
  p_invoice jsonb,
  p_idempotency_key text default null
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
  v_idem_row record;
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
  v_res jsonb;
  v_rows_inserted int := 0;
begin
  if v_is_anon or v_email = '' or not exists (
    select 1 from public.authorized_users au
    where au.email = v_email and au.is_active = true and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  ) then
    raise exception 'Unauthorized' using errcode = '42501';
  end if;

  if p_invoice is null or jsonb_typeof(p_invoice) <> 'object' then
    raise exception 'Invalid invoice payload' using errcode = '22023';
  end if;

  -- Race-free idempotency key reservation FIRST inside the transaction
  if v_idem_key is not null then
    insert into public.idempotency_keys (key, operation, status, result, created_by)
    values (v_idem_key, 'create_invoice', 'IN_PROGRESS', '{}'::jsonb, v_email)
    on conflict (key) do nothing;
    get diagnostics v_rows_inserted = row_count;
    if v_rows_inserted = 0 then
      select operation, status, result, created_by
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
      if v_idem_row.status = 'COMPLETED' then
        return v_idem_row.result;
      end if;
      raise exception 'Duplicate request currently in progress' using errcode = '40001';
    end if;
  end if;

  v_items := coalesce(p_invoice -> 'items', '[]'::jsonb);
  if jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    raise exception 'Invoice must contain at least one line item' using errcode = '22023';
  end if;

  v_is_estimate := coalesce((p_invoice ->> 'isEstimate')::boolean, false);
  v_is_interstate := coalesce((p_invoice ->> 'isInterState')::boolean, false);
  v_allow_neg_stock := coalesce((p_invoice ->> 'allowNegativeStock')::boolean, false);
  v_series := case when v_is_estimate then 'EST' else 'GST' end;

  -- Recalculate financial totals strictly server-side
  for v_item in select * from jsonb_array_elements(v_items) loop
    v_qty := coalesce((v_item ->> 'quantity')::numeric, (v_item ->> 'qty')::numeric, 0);
    v_rate := coalesce((v_item ->> 'rate')::numeric, (v_item ->> 'price')::numeric, 0);
    v_disc := coalesce((v_item ->> 'discount')::numeric, 0);
    v_gst := coalesce((v_item ->> 'gstRate')::numeric, (v_item ->> 'taxRate')::numeric, 0);

    if v_qty <= 0 then
      raise exception 'Item quantity must be greater than zero' using errcode = '22023';
    end if;
    if v_rate < 0 then
      raise exception 'Item rate cannot be negative' using errcode = '22023';
    end if;
    if v_disc < 0 or v_disc > 100 then
      raise exception 'Item discount must be between 0 and 100' using errcode = '22023';
    end if;
    if v_gst < 0 or v_gst > 100 then
      raise exception 'Item GST rate must be between 0 and 100' using errcode = '22023';
    end if;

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

  v_round_off := coalesce((p_invoice ->> 'roundOff')::numeric, 0);
  if abs(v_round_off) > 1 then
    raise exception 'Round-off adjustment exceeds allowed limit' using errcode = '22023';
  end if;

  v_grand_total := round((v_subtotal + v_tax_total + v_round_off)::numeric, 2);
  if p_invoice ? 'grandTotal' or p_invoice ? 'total' then
    v_client_total := coalesce((p_invoice ->> 'grandTotal')::numeric, (p_invoice ->> 'total')::numeric);
    if v_client_total is not null and abs(v_client_total - v_grand_total) > 1.00 then
      raise exception 'Client total (%) does not match server-calculated total (%)', v_client_total, v_grand_total using errcode = '22023';
    end if;
  end if;

  v_paid := round(coalesce((p_invoice ->> 'paidAmount')::numeric, 0), 2);
  if v_paid < 0 then
    raise exception 'Paid amount cannot be negative' using errcode = '22023';
  end if;
  if v_paid > v_grand_total + 0.01 then
    raise exception 'Paid amount exceeds invoice grand total' using errcode = '22023';
  end if;

  v_balance := greatest(0, round((v_grand_total - v_paid)::numeric, 2));
  v_status := case when v_balance <= 0.01 then 'Paid' when v_paid > 0 then 'Partial' else 'Unpaid' end;

  -- Allocate concurrency-safe invoice number unless an explicit non-AUTO unique number is provided
  v_inv_no := trim(coalesce(p_invoice ->> 'invoiceNo', ''));
  if v_inv_no = '' or upper(v_inv_no) = 'AUTO' then
    v_inv_no := public.next_invoice_number(v_series, 4);
  end if;

  v_inv_id := coalesce(nullif(trim(coalesce(p_invoice ->> 'id', '')), ''), 'inv_' || replace(pg_catalog.gen_random_uuid()::text, '-', ''));
  v_verify_token := replace(pg_catalog.gen_random_uuid()::text, '-', '') || replace(pg_catalog.gen_random_uuid()::text, '-', '');

  -- Atomically lock and adjust inventory stock for billed (non-estimate) items
  if not v_is_estimate then
    for v_item in select * from jsonb_array_elements(v_items) loop
      v_prod_id := nullif(trim(coalesce(v_item ->> 'productId', v_item ->> 'id', '')), '');
      v_qty := coalesce((v_item ->> 'quantity')::numeric, (v_item ->> 'qty')::numeric, 0);
      if v_prod_id is not null and v_qty > 0 then
        select * into v_prod from public.products where id = v_prod_id and is_deleted = false for update;
        if found then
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
      end if;
    end loop;
  end if;

  insert into public.invoices (
    id, invoice_no, date, customer_name, phone, items,
    subtotal, tax, cgst, sgst, igst, discount, round_off,
    grand_total, paid_amount, balance_due, payment_status, payment_mode,
    vehicle_no, transport_name, destination, raw_data, verification_token, is_deleted, updated_at
  ) values (
    v_inv_id,
    v_inv_no,
    coalesce(p_invoice ->> 'date', p_invoice ->> 'invoiceDate', now()::text),
    coalesce(p_invoice ->> 'customerName', p_invoice #>> '{buyer,name}', ''),
    coalesce(p_invoice ->> 'customerPhone', p_invoice ->> 'phone', p_invoice #>> '{buyer,phone}', ''),
    v_items,
    v_subtotal,
    v_tax_total,
    v_cgst,
    v_sgst,
    v_igst,
    coalesce((p_invoice ->> 'discount')::numeric, 0),
    v_round_off,
    v_grand_total,
    v_paid,
    v_balance,
    v_status,
    coalesce(nullif(trim(coalesce(p_invoice ->> 'paymentMode', '')), ''), 'Cash'),
    coalesce(p_invoice ->> 'vehicleNo', ''),
    coalesce(p_invoice ->> 'transportName', ''),
    coalesce(p_invoice ->> 'destination', ''),
    jsonb_set(
      jsonb_set(
        jsonb_set(p_invoice, '{invoiceNo}', to_jsonb(v_inv_no)),
        '{verificationToken}', to_jsonb(v_verify_token)
      ),
      '{grandTotal}', to_jsonb(v_grand_total)
    ),
    v_verify_token,
    false,
    now()
  );

  insert into public.financial_audit_log (actor_email, action, entity_type, entity_id, details)
  values (
    v_email,
    'INVOICE_CREATED',
    'invoice',
    v_inv_id,
    jsonb_build_object(
      'invoice_no', v_inv_no,
      'series', v_series,
      'grand_total', v_grand_total,
      'paid_amount', v_paid,
      'balance_due', v_balance
    )
  );

  v_res := jsonb_build_object(
    'ok', true,
    'invoice_id', v_inv_id,
    'invoice_no', v_inv_no,
    'verification_token', v_verify_token,
    'subtotal', v_subtotal,
    'tax', v_tax_total,
    'cgst', v_cgst,
    'sgst', v_sgst,
    'igst', v_igst,
    'grand_total', v_grand_total,
    'paid_amount', v_paid,
    'balance_due', v_balance,
    'payment_status', v_status
  );

  if v_idem_key is not null then
    update public.idempotency_keys
       set status = 'COMPLETED',
           result = v_res
     where key = v_idem_key;
  end if;

  return v_res;
end;
$$;
revoke all on function public.create_invoice_atomic(jsonb, text) from public, anon;
grant execute on function public.create_invoice_atomic(jsonb, text) to authenticated;

-- 11. Atomic invoice payment settlement RPC (race-free idempotency reservation + row lock + audit)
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
  v_idem_key text := nullif(trim(coalesce(p_idempotency_key, '')), '');
  v_idem_row record;
  v_rows_inserted int := 0;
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

  -- Race-free idempotency reservation FIRST inside the transaction
  if v_idem_key is not null then
    insert into public.idempotency_keys (key, operation, status, result, created_by)
    values (v_idem_key, 'record_payment', 'IN_PROGRESS', '{}'::jsonb, v_email)
    on conflict (key) do nothing;
    get diagnostics v_rows_inserted = row_count;
    if v_rows_inserted = 0 then
      select operation, status, result, created_by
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
      if v_idem_row.status = 'COMPLETED' then
        return v_idem_row.result;
      end if;
      raise exception 'Duplicate payment currently in progress' using errcode = '40001';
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
  values (
    v_email,
    'PAYMENT_RECORDED',
    'invoice',
    p_invoice_id,
    jsonb_build_object('amount', p_amount, 'mode', p_mode, 'new_paid', v_new_paid, 'new_balance', v_new_bal)
  );

  v_res := jsonb_build_object(
    'ok', true,
    'invoice_id', p_invoice_id,
    'paid_amount', v_new_paid,
    'balance_due', v_new_bal,
    'payment_status', v_new_status
  );

  if v_idem_key is not null then
    update public.idempotency_keys
       set status = 'COMPLETED',
           result = v_res
     where key = v_idem_key;
  end if;

  return v_res;
end;
$$;
revoke all on function public.record_invoice_payment_atomic(text, numeric, text, text) from public, anon;
grant execute on function public.record_invoice_payment_atomic(text, numeric, text, text) to authenticated;

-- 12. Rollback reference (run manually ONLY if reverting Migration 001):
-- drop trigger if exists trg_invoices_soft_delete_guard on public.invoices;
-- drop trigger if exists trg_products_soft_delete_guard on public.products;
-- drop trigger if exists trg_customers_soft_delete_guard on public.customers;
-- drop function if exists public.enforce_soft_delete_admin_only();
-- drop function if exists public.create_invoice_atomic(jsonb, text);
-- drop function if exists public.record_invoice_payment_atomic(text, numeric, text, text);
-- drop function if exists public.verify_invoice_token(text);
-- drop function if exists public.next_invoice_number(text, int);
-- drop index if exists public.uq_invoices_active_no;
-- drop index if exists public.uq_invoices_verification_token;
