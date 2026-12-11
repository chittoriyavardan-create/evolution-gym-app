-- EVOLUTION GYM — Production Supabase PostgreSQL Schema, Strict RLS & SaaS Subscription Lock
-- Safe to run repeatedly (idempotent).

create table if not exists public.evo_super_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists public.evo_subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  client_email text not null,
  gym_name text not null default 'EVOLUTION GYM',
  plan_type text not null default 'monthly' check (plan_type in ('monthly', 'half_yearly', 'yearly')),
  status text not null default 'suspended' check (status in ('active', 'suspended')),
  expires_at timestamptz not null default now(),
  last_paid_amount numeric(10,2) not null default 0 check (last_paid_amount >= 0),
  payment_note text,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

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

create index if not exists idx_evo_subscriptions_status_expires on public.evo_subscriptions(status, expires_at);
create index if not exists idx_evo_members_user_id on public.evo_members(user_id);
create index if not exists idx_evo_members_expires_on on public.evo_members(expires_on);
create index if not exists idx_evo_payments_user_id on public.evo_payments(user_id);
create index if not exists idx_evo_payments_member_id on public.evo_payments(member_id);

alter table public.evo_super_admins enable row level security;
alter table public.evo_subscriptions enable row level security;
alter table public.evo_members enable row level security;
alter table public.evo_payments enable row level security;
alter table public.keep_alive enable row level security;

grant usage on schema public to anon, authenticated;
grant select on public.evo_super_admins to authenticated;
grant select, insert, update, delete on public.evo_subscriptions to authenticated;
grant select, insert, update, delete on public.evo_members to authenticated;
grant select, insert, update, delete on public.evo_payments to authenticated;
grant select on public.keep_alive to anon, authenticated;

-- Super admin lookup policy (self-read only)
drop policy if exists "evo_super_admins_select_self" on public.evo_super_admins;
create policy "evo_super_admins_select_self"
  on public.evo_super_admins for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- Subscriptions policies:
-- Clients can read their own row and self-register ONLY as suspended/expired.
-- Only Super Admins can view all rows, activate, extend, or suspend clients.
drop policy if exists "evo_subscriptions_select" on public.evo_subscriptions;
create policy "evo_subscriptions_select"
  on public.evo_subscriptions for select
  to authenticated
  using (
    (select auth.uid()) = user_id
    or exists (
      select 1 from public.evo_super_admins sa
      where sa.user_id = (select auth.uid())
    )
  );

drop policy if exists "evo_subscriptions_insert" on public.evo_subscriptions;
create policy "evo_subscriptions_insert"
  on public.evo_subscriptions for insert
  to authenticated
  with check (
    exists (
      select 1 from public.evo_super_admins sa
      where sa.user_id = (select auth.uid())
    )
    or (
      (select auth.uid()) = user_id
      and status = 'suspended'
      and expires_at <= now()
    )
  );

drop policy if exists "evo_subscriptions_update_super_admin" on public.evo_subscriptions;
create policy "evo_subscriptions_update_super_admin"
  on public.evo_subscriptions for update
  to authenticated
  using (
    exists (
      select 1 from public.evo_super_admins sa
      where sa.user_id = (select auth.uid())
    )
  )
  with check (
    exists (
      select 1 from public.evo_super_admins sa
      where sa.user_id = (select auth.uid())
    )
  );

drop policy if exists "evo_subscriptions_delete_super_admin" on public.evo_subscriptions;
create policy "evo_subscriptions_delete_super_admin"
  on public.evo_subscriptions for delete
  to authenticated
  using (
    exists (
      select 1 from public.evo_super_admins sa
      where sa.user_id = (select auth.uid())
    )
  );

-- Strict owner-scoped + active-subscription-enforced RLS for evo_members
drop policy if exists "evo_members_select_own" on public.evo_members;
create policy "evo_members_select_own"
  on public.evo_members for select
  to authenticated
  using (
    (select auth.uid()) = user_id
    and (
      exists (
        select 1 from public.evo_subscriptions s
        where s.user_id = (select auth.uid())
          and s.status = 'active'
          and s.expires_at > now()
      )
      or exists (
        select 1 from public.evo_super_admins sa
        where sa.user_id = (select auth.uid())
      )
    )
  );

drop policy if exists "evo_members_insert_own" on public.evo_members;
create policy "evo_members_insert_own"
  on public.evo_members for insert
  to authenticated
  with check (
    (select auth.uid()) = user_id
    and (
      exists (
        select 1 from public.evo_subscriptions s
        where s.user_id = (select auth.uid())
          and s.status = 'active'
          and s.expires_at > now()
      )
      or exists (
        select 1 from public.evo_super_admins sa
        where sa.user_id = (select auth.uid())
      )
    )
  );

drop policy if exists "evo_members_update_own" on public.evo_members;
create policy "evo_members_update_own"
  on public.evo_members for update
  to authenticated
  using (
    (select auth.uid()) = user_id
    and (
      exists (
        select 1 from public.evo_subscriptions s
        where s.user_id = (select auth.uid())
          and s.status = 'active'
          and s.expires_at > now()
      )
      or exists (
        select 1 from public.evo_super_admins sa
        where sa.user_id = (select auth.uid())
      )
    )
  )
  with check (
    (select auth.uid()) = user_id
    and (
      exists (
        select 1 from public.evo_subscriptions s
        where s.user_id = (select auth.uid())
          and s.status = 'active'
          and s.expires_at > now()
      )
      or exists (
        select 1 from public.evo_super_admins sa
        where sa.user_id = (select auth.uid())
      )
    )
  );

drop policy if exists "evo_members_delete_own" on public.evo_members;
create policy "evo_members_delete_own"
  on public.evo_members for delete
  to authenticated
  using (
    (select auth.uid()) = user_id
    and (
      exists (
        select 1 from public.evo_subscriptions s
        where s.user_id = (select auth.uid())
          and s.status = 'active'
          and s.expires_at > now()
      )
      or exists (
        select 1 from public.evo_super_admins sa
        where sa.user_id = (select auth.uid())
      )
    )
  );

-- Strict owner-scoped + active-subscription-enforced RLS for evo_payments
drop policy if exists "evo_payments_select_own" on public.evo_payments;
create policy "evo_payments_select_own"
  on public.evo_payments for select
  to authenticated
  using (
    (select auth.uid()) = user_id
    and (
      exists (
        select 1 from public.evo_subscriptions s
        where s.user_id = (select auth.uid())
          and s.status = 'active'
          and s.expires_at > now()
      )
      or exists (
        select 1 from public.evo_super_admins sa
        where sa.user_id = (select auth.uid())
      )
    )
  );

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
    and (
      exists (
        select 1 from public.evo_subscriptions s
        where s.user_id = (select auth.uid())
          and s.status = 'active'
          and s.expires_at > now()
      )
      or exists (
        select 1 from public.evo_super_admins sa
        where sa.user_id = (select auth.uid())
      )
    )
  );

drop policy if exists "evo_payments_update_own" on public.evo_payments;
create policy "evo_payments_update_own"
  on public.evo_payments for update
  to authenticated
  using (
    (select auth.uid()) = user_id
    and (
      exists (
        select 1 from public.evo_subscriptions s
        where s.user_id = (select auth.uid())
          and s.status = 'active'
          and s.expires_at > now()
      )
      or exists (
        select 1 from public.evo_super_admins sa
        where sa.user_id = (select auth.uid())
      )
    )
  )
  with check (
    (select auth.uid()) = user_id
    and (
      exists (
        select 1 from public.evo_subscriptions s
        where s.user_id = (select auth.uid())
          and s.status = 'active'
          and s.expires_at > now()
      )
      or exists (
        select 1 from public.evo_super_admins sa
        where sa.user_id = (select auth.uid())
      )
    )
  );

drop policy if exists "evo_payments_delete_own" on public.evo_payments;
create policy "evo_payments_delete_own"
  on public.evo_payments for delete
  to authenticated
  using (
    (select auth.uid()) = user_id
    and (
      exists (
        select 1 from public.evo_subscriptions s
        where s.user_id = (select auth.uid())
          and s.status = 'active'
          and s.expires_at > now()
      )
      or exists (
        select 1 from public.evo_super_admins sa
        where sa.user_id = (select auth.uid())
      )
    )
  );

-- Read-only heartbeat policy for keep_alive
drop policy if exists "keep_alive_read_ping" on public.keep_alive;
create policy "keep_alive_read_ping"
  on public.keep_alive for select
  to anon, authenticated
  using (true);

insert into public.keep_alive (pinged_at)
select now()
where not exists (select 1 from public.keep_alive);
