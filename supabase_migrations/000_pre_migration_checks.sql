-- ============================================================================
-- 000_pre_migration_checks.sql
-- READ-ONLY Pre-Migration Audit for Aaryan Aqua Needs (Migration 001 v3)
-- SAFE TO RUN: Contains SELECT statements only; modifies zero records.
-- Run this in Supabase SQL Editor (staging first, then production) BEFORE
-- applying supabase_migrations/001_hardening_rls_transactions.sql.
-- ============================================================================

-- 1. Row counts & soft-deleted vs active overview
select 'invoices' as table_name,
       count(*) as total_rows,
       count(*) filter (where is_deleted = false) as active_rows,
       count(*) filter (where is_deleted = true) as deleted_rows
  from public.invoices
union all
select 'products',
       count(*),
       count(*) filter (where is_deleted = false),
       count(*) filter (where is_deleted = true)
  from public.products
union all
select 'customers',
       count(*),
       count(*) filter (where is_deleted = false),
       count(*) filter (where is_deleted = true)
  from public.customers
union all
select 'authorized_users',
       count(*),
       count(*) filter (where is_active = true),
       count(*) filter (where is_active = false)
  from public.authorized_users;

-- 2. Duplicate active invoice numbers (MUST be 0 rows before creating unique index uq_invoices_active_no)
select upper(trim(invoice_no)) as normalized_invoice_no,
       count(*) as duplicate_count,
       array_agg(id order by created_at) as conflicting_ids
  from public.invoices
 where is_deleted = false
 group by upper(trim(invoice_no))
having count(*) > 1
 order by duplicate_count desc;

-- 3. Inconsistent financial totals / negative / overpaid / null balances
select id,
       invoice_no,
       grand_total,
       paid_amount,
       balance_due,
       payment_status,
       case
         when grand_total is null or paid_amount is null or balance_due is null then 'NULL_AMOUNT'
         when grand_total < 0 or paid_amount < 0 or balance_due < 0 then 'NEGATIVE_AMOUNT'
         when paid_amount > grand_total + 0.01 then 'OVERPAID'
         when abs((grand_total - paid_amount) - balance_due) > 0.05 then 'BALANCE_MISMATCH'
         else 'CHECK'
       end as issue_type
  from public.invoices
 where is_deleted = false
   and (
     grand_total is null or paid_amount is null or balance_due is null
     or grand_total < 0 or paid_amount < 0 or balance_due < 0
     or paid_amount > grand_total + 0.01
     or abs((grand_total - paid_amount) - balance_due) > 0.05
   )
 order by created_at desc
 limit 100;

-- 4. Products with negative or invalid pricing / GST / discount
select id, description, rate, price, discount, gst_rate, stock
  from public.products
 where is_deleted = false
   and (
     rate is null or price is null or rate < 0 or price < 0
     or discount < 0 or discount > 100
     or gst_rate < 0 or gst_rate > 100
   )
 limit 100;

-- 5. Current highest invoice numbers (confirms sequence initialization starting point)
select 'GST' as series_key,
       coalesce(max(nullif(regexp_replace(invoice_no, '[^0-9]', '', 'g'), '')::bigint), 0) as current_max_number
  from public.invoices
 where upper(trim(invoice_no)) not like '%EST%'
   and upper(trim(invoice_no)) not like 'TEST-%'
   and regexp_replace(invoice_no, '[^0-9]', '', 'g') ~ '^[0-9]+$'
union all
select 'EST',
       coalesce(max(nullif(regexp_replace(invoice_no, '[^0-9]', '', 'g'), '')::bigint), 0)
  from public.invoices
 where upper(trim(invoice_no)) like '%EST%'
   and regexp_replace(invoice_no, '[^0-9]', '', 'g') ~ '^[0-9]+$';

-- 6. Existing RLS policies on public schema
select tablename, policyname, cmd, roles
  from pg_policies
 where schemaname = 'public'
 order by tablename, cmd, policyname;

-- 7. Existing SECURITY DEFINER functions in public schema (review search_path & execute grants)
select p.proname as function_name,
       pg_get_function_identity_arguments(p.oid) as args,
       p.prosecdef as is_security_definer,
       p.proconfig as config_settings
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.prosecdef = true
 order by p.proname;
