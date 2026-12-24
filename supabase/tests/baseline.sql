-- The live database as it was on 24 December 2026, before the migrations. Only the tests use this.
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text unique, raw_user_meta_data jsonb default '{}');
create function auth.uid() returns uuid language sql stable as $$ select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
grant usage on schema auth, public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;

create table profiles (id uuid primary key references auth.users(id) on delete cascade, name text not null, phone text not null unique, role text not null default 'member', created_at timestamptz not null default now(), email text, email_verified bool not null default false, email_otp text, email_otp_expires_at timestamptz);
create table groups (id uuid primary key default gen_random_uuid(), admin_id uuid not null references profiles(id), name text not null, description text, contribution_amount int8 not null, payout_schedule text not null default 'monthly', payout_percent int4 not null default 25, interest_rate int4 not null default 10, max_loan_multiplier int4 not null default 2, status text not null default 'active', recipient_queue uuid[] not null default '{}', current_recipient_id uuid, round_number int4 not null default 1, created_at timestamptz not null default now(), total_members int4 default 1, location text, purpose text, member_count int4 not null default 1);
create table members (id uuid primary key default gen_random_uuid(), group_id uuid not null references groups(id) on delete cascade, user_id uuid not null references profiles(id), name text not null, phone text not null, status text not null default 'active', total_contributed int8 not null default 0, total_received int8 not null default 0, joined_at timestamptz not null default now(), removed_at timestamptz, unique (group_id, user_id));
create table cycles (id uuid primary key default gen_random_uuid(), group_id uuid not null references groups(id) on delete cascade, number int4 not null, recipient_id uuid references members(id), recipient_name text, status text not null default 'open', payout_amount int8, start_date timestamptz not null default now(), end_date timestamptz, closed_at timestamptz, created_at timestamptz not null default now());
create table slots (id uuid primary key default gen_random_uuid(), group_id uuid not null references groups(id) on delete cascade, cycle_id uuid not null references cycles(id) on delete cascade, member_id uuid not null references members(id), member_name text not null, expected int8 not null, paid int8 not null default 0, status text not null default 'pending', paid_at timestamptz, created_at timestamptz not null default now(), unique (cycle_id, member_id));
create table contributions (id uuid primary key default gen_random_uuid(), group_id uuid not null references groups(id) on delete cascade, member_id uuid not null references members(id), user_id uuid not null references profiles(id), member_name text not null, amount int8 not null, type text not null, cycle_id uuid references cycles(id), tranche_id uuid, loan_id uuid, mpesa_ref text, created_at timestamptz not null default now());
create table tranches (id uuid primary key default gen_random_uuid(), group_id uuid not null references groups(id) on delete cascade, member_id uuid not null references members(id), member_name text not null, cycle_id uuid not null references cycles(id), amount int8 not null, number int4 not null, total_tranches int4 not null, release_cycle int4 not null, is_last bool not null default false, status text not null default 'held', released_at timestamptz, forfeited_at timestamptz, created_at timestamptz not null default now());
create table loans (id uuid primary key default gen_random_uuid(), group_id uuid not null references groups(id) on delete cascade, member_id uuid not null references members(id), member_name text not null, amount int8 not null, interest_rate int4 not null default 0, total_owed int8 not null, total_repaid int8 not null default 0, installment int8 not null, repayment_cycles int4 not null default 1, reason text not null, status text not null default 'voting', vote_id uuid, approved_at timestamptz, settled_at timestamptz, requested_at timestamptz not null default now(), created_at timestamptz not null default now());
create table votes (id uuid primary key default gen_random_uuid(), group_id uuid not null references groups(id) on delete cascade, question text not null, description text, created_by uuid not null references profiles(id), created_by_name text not null, status text not null default 'open', loan_id uuid references loans(id), removal_member_id uuid references members(id), created_at timestamptz not null default now(), closed_at timestamptz);
create table vote_choices (id uuid primary key default gen_random_uuid(), vote_id uuid not null references votes(id) on delete cascade, user_id uuid not null references profiles(id), choice text not null, voted_at timestamptz not null default now(), unique (vote_id, user_id));
create table messages (id uuid primary key default gen_random_uuid(), group_id uuid not null references groups(id) on delete cascade, user_id uuid not null references profiles(id), user_name text not null, text text not null, system bool not null default false, created_at timestamptz not null default now());
create table audit_log (id uuid primary key default gen_random_uuid(), group_id uuid not null references groups(id) on delete cascade, action text not null, description text not null, data jsonb, user_id uuid not null references profiles(id), user_name text not null, prev_hash text not null, hash text not null, created_at timestamptz not null default now());

create function is_group_admin(gid uuid) returns boolean language sql security definer as $$ select exists (select 1 from groups where id = gid and admin_id = auth.uid()) $$;
create function is_group_member(gid uuid) returns boolean language sql security definer as $$ select exists (select 1 from members where group_id = gid and user_id = auth.uid() and status in ('active', 'pending-cycle')) $$;

do $$ declare t text; begin
  foreach t in array array['audit_log','contributions','cycles','groups','loans','members','messages','profiles','slots','tranches','vote_choices','votes'] loop
    execute format('alter table %I enable row level security', t);
  end loop;
end $$;

create policy "Group participants can insert audit entries" on audit_log for insert with check (auth.uid() = user_id and (is_group_member(group_id) or is_group_admin(group_id)));
create policy "Group members can view audit log" on audit_log for select using (is_group_member(group_id) or is_group_admin(group_id));
create policy "Group participants can insert contributions" on contributions for insert with check (is_group_admin(group_id) or is_group_member(group_id));
create policy "Group members can view contributions" on contributions for select using (is_group_member(group_id) or is_group_admin(group_id));
create policy "Admin can insert cycles" on cycles for insert with check (is_group_admin(group_id));
create policy "Group members can view cycles" on cycles for select using (is_group_member(group_id) or is_group_admin(group_id));
create policy "Admin can update cycles" on cycles for update using (is_group_admin(group_id));
create policy "Admin can delete their group" on groups for delete using (auth.uid() = admin_id);
create policy "Authenticated users can create groups" on groups for insert with check (auth.uid() = admin_id);
create policy "Authenticated users can view all groups" on groups for select using (auth.uid() is not null);
create policy "Admin can update their group" on groups for update using (auth.uid() = admin_id) with check (auth.uid() = admin_id);
create policy "Members can insert loan requests" on loans for insert with check (is_group_member(group_id) or is_group_admin(group_id));
create policy "Group members can view loans" on loans for select using (is_group_member(group_id) or is_group_admin(group_id));
create policy "Admin can update loans" on loans for update using (is_group_admin(group_id)) with check (is_group_admin(group_id));
create policy "Members can update loan status" on loans for update using (is_group_member(group_id));
create policy "Admin can insert members" on members for insert with check (is_group_admin(group_id));
create policy "Group members can view members" on members for select using (is_group_member(group_id) or is_group_admin(group_id));
create policy "Admin can update members" on members for update using (is_group_admin(group_id)) with check (is_group_admin(group_id));
create policy "Members can send messages" on messages for insert with check (auth.uid() = user_id and (is_group_member(group_id) or is_group_admin(group_id)));
create policy "System can insert messages" on messages for insert with check (true);
create policy "Group members can view messages" on messages for select using (is_group_member(group_id) or is_group_admin(group_id));
create policy "Users can insert own profile" on profiles for insert with check (auth.uid() = id);
create policy "Users can read any profile" on profiles for select using (true);
create policy "Users can update own profile" on profiles for update using (auth.uid() = id);
create policy "Admin can insert slots" on slots for insert with check (is_group_admin(group_id));
create policy "Group members can view slots" on slots for select using (is_group_member(group_id) or is_group_admin(group_id));
create policy "Admin can update slots" on slots for update using (is_group_admin(group_id)) with check (is_group_admin(group_id));
create policy "Admin can insert tranches" on tranches for insert with check (is_group_admin(group_id));
create policy "Group members can view tranches" on tranches for select using (is_group_member(group_id) or is_group_admin(group_id));
create policy "Admin can update tranches" on tranches for update using (is_group_admin(group_id)) with check (is_group_admin(group_id));
create policy "Members can insert own vote choice" on vote_choices for insert with check (auth.uid() = user_id);
create policy "Group members can view vote choices" on vote_choices for select using (exists (select 1 from votes v where v.id = vote_choices.vote_id and (is_group_member(v.group_id) or is_group_admin(v.group_id))));
create policy "Members can create votes" on votes for insert with check (is_group_member(group_id) or is_group_admin(group_id));
create policy "Group members can view votes" on votes for select using (is_group_member(group_id) or is_group_admin(group_id));
create policy "Admin can update votes" on votes for update using (is_group_admin(group_id)) with check (is_group_admin(group_id));
create policy "Members can close votes" on votes for update using (is_group_member(group_id));
