-- EVOLUTION GYM — Production Supabase PostgreSQL Schema & Strict RLS
-- Safe to run repeatedly (idempotent). Uses dedicated evo_* tables to avoid
-- colliding with any pre-existing tables in the Supabase project.

create table if not exists public.evo_members (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade default auth.uid(),
  full_name text not null,
  phone text not null,
  plan text not null,
  monthly_fee numeric(10,2) not null default 0 check (monthly_fee >= 0),
  joined_on date not null,
  expires_on date not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.evo_payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade default auth.uid(),
  member_id uuid not null references public.evo_members(id) on delete cascade,
  amount numeric(10,2) not null check (amount > 0),
  paid_on date not null,
  note text,
  created_at timestamptz not null default now()
);

create table if not exists public.keep_alive (
  id serial primary key,
  pinged_at timestamptz not null default now()
);

create index if not exists idx_evo_members_user_id on public.evo_members(user_id);
create index if not exists idx_evo_members_expires_on on public.evo_members(expires_on);
create index if not exists idx_evo_payments_user_id on public.evo_payments(user_id);
create index if not exists idx_evo_payments_member_id on public.evo_payments(member_id);

alter table public.evo_members enable row level security;
alter table public.evo_payments enable row level security;
alter table public.keep_alive enable row level security;

grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.evo_members to authenticated;
grant select, insert, update, delete on public.evo_payments to authenticated;
grant select on public.keep_alive to anon, authenticated;

-- Strict owner-scoped RLS policies for evo_members
drop policy if exists "evo_members_select_own" on public.evo_members;
create policy "evo_members_select_own"
  on public.evo_members for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "evo_members_insert_own" on public.evo_members;
create policy "evo_members_insert_own"
  on public.evo_members for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "evo_members_update_own" on public.evo_members;
create policy "evo_members_update_own"
  on public.evo_members for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "evo_members_delete_own" on public.evo_members;
create policy "evo_members_delete_own"
  on public.evo_members for delete
  to authenticated
  using ((select auth.uid()) = user_id);

-- Strict owner-scoped RLS policies for evo_payments
drop policy if exists "evo_payments_select_own" on public.evo_payments;
create policy "evo_payments_select_own"
  on public.evo_payments for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "evo_payments_insert_own" on public.evo_payments;
create policy "evo_payments_insert_own"
  on public.evo_payments for insert
  to authenticated
  with check (
    (select auth.uid()) = user_id
    and exists (
      select 1 from public.evo_members m
      where m.id = member_id and m.user_id = (select auth.uid())
    )
  );

drop policy if exists "evo_payments_update_own" on public.evo_payments;
create policy "evo_payments_update_own"
  on public.evo_payments for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "evo_payments_delete_own" on public.evo_payments;
create policy "evo_payments_delete_own"
  on public.evo_payments for delete
  to authenticated
  using ((select auth.uid()) = user_id);

-- Read-only heartbeat policy for keep_alive
drop policy if exists "keep_alive_read_ping" on public.keep_alive;
create policy "keep_alive_read_ping"
  on public.keep_alive for select
  to anon, authenticated
  using (true);

insert into public.keep_alive (pinged_at)
select now()
where not exists (select 1 from public.keep_alive);
