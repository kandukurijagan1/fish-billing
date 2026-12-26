-- Supabase Database Schema for Aaryan Aqua Needs (Fish Billing)

-- 1. Invoices Table
create table if not exists public.invoices (
  id text primary key,
  invoice_no text not null,
  date text,
  customer_name text,
  phone text,
  items jsonb default '[]'::jsonb,
  subtotal numeric default 0,
  tax numeric default 0,
  cgst numeric default 0,
  sgst numeric default 0,
  igst numeric default 0,
  discount numeric default 0,
  round_off numeric default 0,
  grand_total numeric default 0,
  paid_amount numeric default 0,
  balance_due numeric default 0,
  payment_status text default 'PAID',
  payment_mode text default 'UPI / QR',
  vehicle_no text,
  transport_name text,
  destination text,
  raw_data jsonb default '{}'::jsonb,
  is_deleted boolean default false,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- 2. Products / Inventory Table
create table if not exists public.products (
  id text primary key,
  description text not null,
  hsn text default '',
  pack_size text default '',
  unit text default 'NOS',
  rate numeric default 0,
  discount numeric default 0,
  price numeric default 0,
  stock numeric default 0,
  total_value numeric default 0,
  status text default 'In Stock',
  is_deleted boolean default false,
  updated_at timestamptz default now()
);

-- 3. Customers Table
create table if not exists public.customers (
  id text primary key,
  name text not null,
  phone text default '',
  email text default '',
  address text default '',
  gstin text default '',
  balance numeric default 0,
  is_deleted boolean default false,
  updated_at timestamptz default now()
);

-- 4. Global Settings Table
create table if not exists public.settings (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz default now()
);

-- Indexes for performance
create index if not exists idx_invoices_no on public.invoices (invoice_no);
create index if not exists idx_invoices_date on public.invoices (date);
create index if not exists idx_invoices_phone on public.invoices (phone);
create index if not exists idx_invoices_created_at on public.invoices (created_at desc);
create index if not exists idx_invoices_active_created on public.invoices (created_at desc) where is_deleted = false;
create index if not exists idx_invoices_updated on public.invoices (updated_at);
create index if not exists idx_products_updated on public.products (updated_at);
create index if not exists idx_products_active_desc on public.products (description) where is_deleted = false;
create index if not exists idx_customers_phone on public.customers (phone);
create index if not exists idx_customers_updated on public.customers (updated_at);
create index if not exists idx_customers_active_name on public.customers (name) where is_deleted = false;

-- Ensure optional columns referenced by the adapter exist idempotently
alter table public.products add column if not exists barcode text default '';
alter table public.products add column if not exists cost_price numeric default 0;
alter table public.products add column if not exists gst_rate numeric default 0;
alter table public.customers add column if not exists company text default '';
alter table public.customers add column if not exists customer_type text default 'receiver';
alter table public.customers add column if not exists city text default '';
alter table public.customers add column if not exists state text default 'Andhra Pradesh';
alter table public.customers add column if not exists state_code text default '37';

-- Keep updated_at current on every update (SECURITY INVOKER, pinned search_path)
create or replace function public.set_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_invoices_updated_at on public.invoices;
create trigger trg_invoices_updated_at before update on public.invoices
  for each row execute function public.set_updated_at();

drop trigger if exists trg_products_updated_at on public.products;
create trigger trg_products_updated_at before update on public.products
  for each row execute function public.set_updated_at();

drop trigger if exists trg_customers_updated_at on public.customers;
create trigger trg_customers_updated_at before update on public.customers
  for each row execute function public.set_updated_at();

drop trigger if exists trg_settings_updated_at on public.settings;
create trigger trg_settings_updated_at before update on public.settings
  for each row execute function public.set_updated_at();

-- Row Level Security (RLS) & Authorized Staff Allowlist (Option A: Supabase Auth + RLS)
-- Dashboard requirements:
--   1. Authentication -> Providers -> Google: enable with your Google OAuth Client ID & Secret
--   2. Authentication -> URL Configuration: add your Site URL & Redirect URLs
--      (e.g. https://kandukurijagan1.github.io/fish-billing/ , https://aaryanaqua.netlify.app/ , http://localhost:3000)
--   3. Authentication -> Settings: keep "Allow anonymous sign-ins" OFF and "Confirm email" ON

create table if not exists public.authorized_users (
  email text primary key check (email = lower(email)),
  role text not null default 'cashier' check (role in ('super_admin', 'admin', 'cashier', 'operator', 'viewer')),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

-- Seed the primary store owner account (safe to re-run)
insert into public.authorized_users (email, role, is_active)
values ('kandukurijagan99@gmail.com', 'super_admin', true)
on conflict (email) do nothing;

alter table public.authorized_users enable row level security;
alter table public.invoices enable row level security;
alter table public.products enable row level security;
alter table public.customers enable row level security;
alter table public.settings enable row level security;

-- Revoke all access from anonymous callers across every table
revoke all on public.authorized_users from anon, authenticated;
revoke all on public.invoices from anon;
revoke all on public.products from anon;
revoke all on public.customers from anon;
revoke all on public.settings from anon;

-- Grant minimum required privileges to authenticated role (RLS enforces row-level authorization)
grant select, insert, update, delete on public.authorized_users to authenticated;
grant select, insert, update, delete on public.invoices to authenticated;
grant select, insert, update, delete on public.products to authenticated;
grant select, insert, update, delete on public.customers to authenticated;
grant select, insert, update, delete on public.settings to authenticated;

-- Remove any legacy permissive policies
drop policy if exists "Allow all on invoices" on public.invoices;
drop policy if exists "Allow all on products" on public.products;
drop policy if exists "Allow all on customers" on public.customers;
drop policy if exists "Allow all on settings" on public.settings;

-- Authorized users: each signed-in non-anonymous user may read only their own row;
-- primary owner (kandukurijagan99@gmail.com) manages all non-owner allowlist rows directly from Settings UI.
drop policy if exists "Users read own allowlist entry" on public.authorized_users;
create policy "Users read own allowlist entry"
on public.authorized_users
for select
to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and (
    email = lower((select auth.jwt() ->> 'email'))
    or lower((select auth.jwt() ->> 'email')) = 'kandukurijagan99@gmail.com'
  )
);

drop policy if exists "Owner inserts authorized_users" on public.authorized_users;
create policy "Owner inserts authorized_users"
on public.authorized_users
for insert
to authenticated
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and lower((select auth.jwt() ->> 'email')) = 'kandukurijagan99@gmail.com'
  and email <> 'kandukurijagan99@gmail.com'
);

drop policy if exists "Owner updates authorized_users" on public.authorized_users;
create policy "Owner updates authorized_users"
on public.authorized_users
for update
to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and lower((select auth.jwt() ->> 'email')) = 'kandukurijagan99@gmail.com'
  and email <> 'kandukurijagan99@gmail.com'
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and lower((select auth.jwt() ->> 'email')) = 'kandukurijagan99@gmail.com'
  and email <> 'kandukurijagan99@gmail.com'
);

drop policy if exists "Owner deletes authorized_users" on public.authorized_users;
create policy "Owner deletes authorized_users"
on public.authorized_users
for delete
to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and lower((select auth.jwt() ->> 'email')) = 'kandukurijagan99@gmail.com'
  and email <> 'kandukurijagan99@gmail.com'
);

-- Helper expression repeated inline (no SECURITY DEFINER needed; never uses user_metadata or auth.role()):
-- Active staff/admin check: role in ('super_admin', 'admin', 'cashier', 'operator')
-- Admin-only check: role in ('super_admin', 'admin')

-- 1. Invoices policies
drop policy if exists "Authorized staff read invoices" on public.invoices;
create policy "Authorized staff read invoices"
on public.invoices for select to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

drop policy if exists "Authorized staff insert invoices" on public.invoices;
create policy "Authorized staff insert invoices"
on public.invoices for insert to authenticated
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

drop policy if exists "Authorized staff update invoices" on public.invoices;
create policy "Authorized staff update invoices"
on public.invoices for update to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

drop policy if exists "Authorized staff delete invoices" on public.invoices;
create policy "Authorized staff delete invoices"
on public.invoices for delete to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

-- 2. Products policies
drop policy if exists "Authorized staff read products" on public.products;
create policy "Authorized staff read products"
on public.products for select to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

drop policy if exists "Authorized staff insert products" on public.products;
create policy "Authorized staff insert products"
on public.products for insert to authenticated
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

drop policy if exists "Authorized staff update products" on public.products;
create policy "Authorized staff update products"
on public.products for update to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

drop policy if exists "Authorized staff delete products" on public.products;
create policy "Authorized staff delete products"
on public.products for delete to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

-- 3. Customers policies
drop policy if exists "Authorized staff read customers" on public.customers;
create policy "Authorized staff read customers"
on public.customers for select to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

drop policy if exists "Authorized staff insert customers" on public.customers;
create policy "Authorized staff insert customers"
on public.customers for insert to authenticated
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

drop policy if exists "Authorized staff update customers" on public.customers;
create policy "Authorized staff update customers"
on public.customers for update to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

drop policy if exists "Authorized staff delete customers" on public.customers;
create policy "Authorized staff delete customers"
on public.customers for delete to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

-- 4. Settings policies (staff can read settings & update parties_list; only admins modify global_settings or delete)
drop policy if exists "Authorized staff read settings" on public.settings;
create policy "Authorized staff read settings"
on public.settings for select to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

drop policy if exists "Authorized users insert settings" on public.settings;
create policy "Authorized users insert settings"
on public.settings for insert to authenticated
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and (
        au.role in ('super_admin', 'admin')
        or (key = 'parties_list' and au.role in ('cashier', 'operator'))
      )
  )
);

drop policy if exists "Authorized users update settings" on public.settings;
create policy "Authorized users update settings"
on public.settings for update to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and (
        au.role in ('super_admin', 'admin')
        or (key = 'parties_list' and au.role in ('cashier', 'operator'))
      )
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and (
        au.role in ('super_admin', 'admin')
        or (key = 'parties_list' and au.role in ('cashier', 'operator'))
      )
  )
);

drop policy if exists "Admins delete settings" on public.settings;
create policy "Admins delete settings"
on public.settings for delete to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
);

-- To add staff/cashiers later (run in Supabase SQL Editor):
-- insert into public.authorized_users (email, role, is_active)
-- values ('cashier@example.com', 'cashier', true)
-- on conflict (email) do update set role = excluded.role, is_active = excluded.is_active;

-- 5. User Login Activity Table (lets every authorized role update ONLY their own last_login_at safely under RLS)
create table if not exists public.user_activity (
  email text primary key check (email = lower(email)),
  display_name text not null default '',
  role text not null default 'customer',
  last_login_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists trg_user_activity_updated_at on public.user_activity;
create trigger trg_user_activity_updated_at before update on public.user_activity
  for each row execute function public.set_updated_at();

alter table public.user_activity enable row level security;
revoke all on public.user_activity from anon;
grant select, insert, update, delete on public.user_activity to authenticated;

drop policy if exists "Authorized users read user_activity" on public.user_activity;
create policy "Authorized users read user_activity"
on public.user_activity for select to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and (
        au.role in ('super_admin', 'admin')
        or (
          au.role in ('cashier', 'operator', 'viewer')
          and public.user_activity.email = lower((select auth.jwt() ->> 'email'))
        )
      )
  )
);

drop policy if exists "Authorized users insert own user_activity" on public.user_activity;
create policy "Authorized users insert own user_activity"
on public.user_activity for insert to authenticated
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and email = lower((select auth.jwt() ->> 'email'))
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator', 'viewer')
  )
);

drop policy if exists "Authorized users update own user_activity" on public.user_activity;
create policy "Authorized users update own user_activity"
on public.user_activity for update to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and email = lower((select auth.jwt() ->> 'email'))
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator', 'viewer')
  )
)
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and email = lower((select auth.jwt() ->> 'email'))
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator', 'viewer')
  )
);

drop policy if exists "Admins delete user_activity" on public.user_activity;
create policy "Admins delete user_activity"
on public.user_activity for delete to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin')
  )
);

-- ============================================================================
-- REALTIME PUBLICATION & PRIVATE BROADCAST AUTHORIZATION (<1s Cross-Device Sync)
-- ============================================================================
-- 1. Add core tables to supabase_realtime publication (idempotent)
do $$
declare
  t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['invoices', 'products', 'customers', 'settings', 'user_activity'] loop
      if not exists (
        select 1
        from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = t
      ) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

-- 2. Private Broadcast channel RLS policies on realtime.messages
-- (RLS is already enabled on realtime.messages by Supabase; do NOT alter table ownership.)
drop policy if exists "Authorized staff receive live sync broadcasts" on realtime.messages;
create policy "Authorized staff receive live sync broadcasts"
on realtime.messages for select to authenticated
using (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and realtime.topic() = 'aaryan_aqua_live_sync'
  and realtime.messages.extension = 'broadcast'
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);

drop policy if exists "Authorized staff send live sync broadcasts" on realtime.messages;
create policy "Authorized staff send live sync broadcasts"
on realtime.messages for insert to authenticated
with check (
  coalesce((select (auth.jwt() ->> 'is_anonymous')::boolean), false) = false
  and realtime.topic() = 'aaryan_aqua_live_sync'
  and realtime.messages.extension = 'broadcast'
  and exists (
    select 1 from public.authorized_users au
    where au.email = lower((select auth.jwt() ->> 'email'))
      and au.is_active = true
      and au.role in ('super_admin', 'admin', 'cashier', 'operator')
  )
);
