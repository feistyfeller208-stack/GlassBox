-- Step 1 of 3 (see supabase/README.md). Only adds things, so the app that is live now keeps working.
--
-- Everything that moves money or changes a group becomes one function that either happens
-- completely or not at all. Each one locks the group first, so two actions can't overlap.

alter table public.groups add column is_example boolean not null default false;
update public.groups set is_example = true where id in (
  '526782b9-a401-4449-9fbb-7c3ef529de13', '6f877e47-41d7-4ee0-85dc-876e7c357598',
  '75468eb6-24d1-4ce0-aeb1-81ad44300b5a', 'da877dfe-2976-42b9-9cdd-c4a0ac082e87');

alter table public.profiles add column email_otp_attempts int not null default 0;

-- The old Close Cycle always fails after writing payout rows for money that never moved.
-- Without this right it fails before writing them.
revoke insert on public.tranches from anon, authenticated;

-- ── Helpers. The app can't call anything in this schema. ─────────────────────
create schema private;
revoke all on schema private from public;

create function private.tzs(n bigint) returns text language sql immutable set search_path = '' as
$$ select 'TZS ' || to_char(n, 'FM999,999,999,999,999,999') $$;

-- Rows written by one action share a clock reading, so keep them in the order they were written
create function private.after(prev timestamptz) returns timestamptz language sql volatile set search_path = '' as
$$ select greatest(clock_timestamp(), prev + interval '1 microsecond') $$;

create function private.clean_phone(p text) returns text language sql immutable set search_path = '' as
$$ select regexp_replace(regexp_replace(regexp_replace(p, '\s', '', 'g'), '^\+', ''), '^0', '255') $$;

create function private.my_name() returns text language sql stable set search_path = '' as
$$ select name from public.profiles where id = auth.uid() $$;

-- Checks the caller may act in this group, and locks it until the action is finished
create function private.enter_group(p_group_id uuid, p_admin_only boolean) returns public.groups
language plpgsql set search_path = '' as $$
declare g public.groups;
begin
  select * into g from public.groups where id = p_group_id for update;
  if g.admin_id = auth.uid() then return g; end if;
  if p_admin_only then raise exception 'Only the group admin can do this.'; end if;
  if not exists (select 1 from public.members where group_id = g.id and user_id = auth.uid() and status <> 'removed') then
    raise exception 'Only members of this group can do this.';
  end if;
  return g;
end $$;

create function private.say(p_group_id uuid, p_text text) returns void language sql set search_path = '' as $$
  insert into public.messages (group_id, user_id, user_name, text, system, created_at)
  values (p_group_id, auth.uid(), 'System', p_text, true,
    private.after((select max(created_at) from public.messages where group_id = p_group_id)))
$$;

-- JSON written the way JavaScript writes it, because the app checks these hashes
create function private.compact(j json) returns text language plpgsql immutable set search_path = '' as $$
begin
  return case json_typeof(j)
    when 'object' then '{' || coalesce((select string_agg(to_json(e.key)::text || ':' || private.compact(e.value), ',' order by e.n)
      from json_each(j) with ordinality as e(key, value, n)), '') || '}'
    when 'array' then '[' || coalesce((select string_agg(private.compact(e.value), ',' order by e.n)
      from json_array_elements(j) with ordinality as e(value, n)), '') || ']'
    else j::text end;
end $$;

-- Adds an entry to the group's audit chain. verifyChain in ledger.js checks it.
create function private.audit(p_group_id uuid, p_action text, p_data json, p_description text) returns void
language plpgsql set search_path = '' as $$
declare last public.audit_log; prev text; me text := private.my_name();
begin
  select * into last from public.audit_log where group_id = p_group_id order by created_at desc, id desc limit 1;
  prev := coalesce(last.hash, 'GENESIS');
  insert into public.audit_log (group_id, action, description, data, user_id, user_name, prev_hash, hash, created_at)
  values (p_group_id, p_action, p_description, p_data::jsonb, auth.uid(), me, prev,
    encode(sha256(convert_to(
      '{"action":' || to_json(p_action)::text || ',"data":' || private.compact(p_data)
      || ',"user_id":' || to_json(auth.uid())::text || ',"user_name":' || to_json(me)::text
      || ',"group_id":' || to_json(p_group_id)::text || ',"description":' || to_json(p_description)::text
      || ',"prev_hash":' || to_json(prev)::text || ',"prev":' || to_json(prev)::text || '}', 'UTF8')), 'hex'),
    private.after(last.created_at));
end $$;

-- One line in the group's money ledger
create function private.record(m public.members, p_type text, p_amount bigint, p_cycle uuid,
  p_loan uuid default null, p_tranche uuid default null, p_ref text default null) returns void
language sql set search_path = '' as $$
  insert into public.contributions (group_id, member_id, user_id, member_name, amount, type, cycle_id, loan_id, tranche_id, mpesa_ref, created_at)
  values (m.group_id, m.id, m.user_id, m.name, p_amount, p_type, p_cycle, p_loan, p_tranche, nullif(trim(p_ref), ''),
    private.after((select max(created_at) from public.contributions where group_id = m.group_id)))
$$;

-- Cash in the pool. A loan-deduction is not here: that money was kept back and never left the pool.
create function private.pool(p_group_id uuid) returns bigint language sql stable set search_path = '' as $$
  select coalesce(sum(case
    when type in ('contribution', 'loan-repayment') then amount
    when type in ('payout', 'tranche-release', 'loan-disbursement') then -amount else 0 end), 0)::bigint
  from public.contributions where group_id = p_group_id
$$;

create function private.held(p_group_id uuid) returns bigint language sql stable set search_path = '' as
$$ select coalesce(sum(amount), 0)::bigint from public.tranches where group_id = p_group_id and status = 'held' $$;

create function private.open_cycle(p_group_id uuid) returns public.cycles language sql stable set search_path = '' as
$$ select * from public.cycles where group_id = p_group_id and status = 'open' order by created_at desc limit 1 $$;

-- Members who have had their turn. Cycle numbers restart each round, so this round is the last (number - 1) closed cycles.
create function private.served(c public.cycles) returns uuid[] language sql stable set search_path = '' as $$
  select coalesce(array_agg(r.recipient_id) filter (where r.recipient_id is not null), '{}')
  from (select recipient_id from public.cycles where group_id = c.group_id and status = 'closed'
    order by closed_at desc nulls last limit greatest(c.number - 1, 0)) r
$$;

-- Members still waiting for their turn, in order
create function private.upcoming(g public.groups, c public.cycles) returns uuid[] language sql stable set search_path = '' as $$
  select coalesce(array_agg(q.id order by q.n), '{}')
  from unnest(g.recipient_queue) with ordinality as q(id, n)
  where q.id is distinct from c.recipient_id and not q.id = any (private.served(c))
    and exists (select 1 from public.members m where m.id = q.id and m.group_id = g.id and m.status <> 'removed')
$$;

-- Opens a cycle and asks every current member to pay
create function private.start_cycle(g public.groups, p_number int, p_recipient uuid) returns int
language plpgsql set search_path = '' as $$
declare new_id uuid; asked int;
begin
  update public.members set status = 'active' where group_id = g.id and status = 'pending-cycle';
  insert into public.cycles (group_id, number, recipient_id, recipient_name, status, end_date)
  select g.id, p_number, m.id, m.name, 'open',
    now() + case g.payout_schedule when 'weekly' then interval '7 days' else interval '1 month' end
  from public.members m where m.id = p_recipient returning id into new_id;
  insert into public.slots (group_id, cycle_id, member_id, member_name, expected, paid, status, created_at)
  select g.id, new_id, m.id, m.name, g.contribution_amount, 0, 'pending',
    now() + row_number() over (order by m.joined_at, m.id) * interval '1 microsecond'
  from public.members m where m.group_id = g.id and m.status <> 'removed';
  get diagnostics asked = row_count;
  update public.groups set current_recipient_id = p_recipient where id = g.id;
  return asked;
end $$;

create function private.check_terms(p_amount bigint, p_schedule text, p_percent int, p_interest int, p_multiplier int) returns void
language plpgsql set search_path = '' as $$
begin
  if p_amount is null or p_amount <= 0 then raise exception 'Enter a contribution amount above zero.'; end if;
  if p_schedule is null or p_schedule not in ('weekly', 'monthly') or p_percent is null or p_percent not in (25, 50, 100)
    or p_interest is null or p_interest not between 0 and 100 or p_multiplier is null or p_multiplier < 0 then
    raise exception 'These group settings are not valid.';
  end if;
end $$;

-- ── Account ──────────────────────────────────────────────────────────────────

-- Your own profile. Creates it if signing up stopped halfway, which used to lock people out for good.
create function public.ensure_profile() returns json language plpgsql security definer set search_path = '' as $$
declare u auth.users;
begin
  if not exists (select 1 from public.profiles where id = auth.uid()) then
    select * into u from auth.users where id = auth.uid();
    if u.email is null or u.email !~ '^[0-9]+@glassbox\.app$' then raise exception 'This login has no phone number.'; end if;
    insert into public.profiles (id, name, phone, role)
    values (u.id, coalesce(nullif(trim(u.raw_user_meta_data ->> 'name'), ''), 'Member'), split_part(u.email, '@', 1), 'member')
    on conflict (id) do nothing;
  end if;
  return (select json_build_object('id', id, 'name', name, 'phone', phone, 'role', role, 'created_at', created_at,
    'email', email, 'email_verified', email_verified) from public.profiles where id = auth.uid());
end $$;

-- Returns 'verified', 'wrong', 'expired' or 'locked'. The code itself never leaves the server.
create function public.verify_email(p_code text) returns text language plpgsql security definer set search_path = '' as $$
declare p public.profiles;
begin
  select * into p from public.profiles where id = auth.uid() for update;
  if p.email_otp is null or p.email_otp_expires_at is null or p.email_otp_expires_at < now() then return 'expired'; end if;
  if p.email_otp_attempts >= 5 then return 'locked'; end if;
  if p.email_otp is distinct from trim(p_code) then
    update public.profiles set email_otp_attempts = email_otp_attempts + 1 where id = p.id;
    return 'wrong';
  end if;
  update public.profiles set email_verified = true, email_otp = null, email_otp_expires_at = null, email_otp_attempts = 0 where id = p.id;
  return 'verified';
end $$;

-- What anyone signed in may see about every group
create function public.browse_groups() returns table (id uuid, name text, description text, contribution_amount bigint,
  payout_schedule text, member_count int, is_example boolean, admin_name text, is_admin boolean)
language sql stable security definer set search_path = '' as $$
  select g.id, g.name, g.description, g.contribution_amount, g.payout_schedule, g.member_count, g.is_example, p.name, g.admin_id = auth.uid()
  from public.groups g join public.profiles p on p.id = g.admin_id
  where auth.uid() is not null order by g.created_at desc
$$;

-- ── Groups and members ───────────────────────────────────────────────────────

create function public.create_group(p_name text, p_description text, p_contribution_amount bigint, p_payout_schedule text,
  p_payout_percent int, p_interest_rate int, p_max_loan_multiplier int) returns uuid
language plpgsql security definer set search_path = '' as $$
declare me public.profiles; g public.groups; m public.members;
begin
  select * into me from public.profiles where id = auth.uid();
  if me.id is null then raise exception 'Sign in first.'; end if;
  if not me.email_verified then raise exception 'Verify your email first.'; end if;
  if coalesce(trim(p_name), '') = '' then raise exception 'Enter a group name.'; end if;
  perform private.check_terms(p_contribution_amount, p_payout_schedule, p_payout_percent, p_interest_rate, p_max_loan_multiplier);

  insert into public.groups (admin_id, name, description, contribution_amount, payout_schedule, payout_percent, interest_rate, max_loan_multiplier, status, round_number, member_count)
  values (me.id, trim(p_name), p_description, p_contribution_amount, p_payout_schedule, p_payout_percent, p_interest_rate, p_max_loan_multiplier, 'active', 1, 1) returning * into g;
  insert into public.members (group_id, user_id, name, phone, status) values (g.id, me.id, me.name, me.phone, 'active') returning * into m;
  update public.groups set recipient_queue = array[m.id] where id = g.id;
  perform private.start_cycle(g, 1, m.id);
  perform private.audit(g.id, 'GROUP_CREATED', json_build_object('groupId', g.id), format('Group "%s" created by %s', g.name, me.name));
  perform private.say(g.id, format('Welcome to %s. Cycle 1 is open. Contribution: %s per member. First recipient: %s.', g.name, private.tzs(g.contribution_amount), m.name));
  return g.id;
end $$;

-- Leave the money settings out once payments have been recorded
create function public.update_group_settings(p_group_id uuid, p_name text, p_description text, p_contribution_amount bigint default null,
  p_payout_schedule text default null, p_payout_percent int default null, p_interest_rate int default null, p_max_loan_multiplier int default null) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := private.enter_group(p_group_id, true);
begin
  if coalesce(trim(p_name), '') = '' then raise exception 'Enter a group name.'; end if;
  update public.groups set name = trim(p_name), description = p_description where id = g.id;
  if num_nonnulls(p_contribution_amount, p_payout_schedule, p_payout_percent, p_interest_rate, p_max_loan_multiplier) = 0 then return; end if;

  if exists (select 1 from public.contributions where group_id = g.id) then
    raise exception 'Financial settings cannot be changed after payments have been recorded.';
  end if;
  perform private.check_terms(p_contribution_amount, p_payout_schedule, p_payout_percent, p_interest_rate, p_max_loan_multiplier);
  update public.groups set contribution_amount = p_contribution_amount, payout_schedule = p_payout_schedule, payout_percent = p_payout_percent,
    interest_rate = p_interest_rate, max_loan_multiplier = p_max_loan_multiplier where id = g.id;
  -- Nobody has paid yet, so what each member owes this cycle follows the new amount
  update public.slots set expected = p_contribution_amount where group_id = g.id and status = 'pending';
end $$;

create function public.add_member(p_group_id uuid, p_phone text) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := private.enter_group(p_group_id, true);
  who public.profiles; m public.members; served uuid[] := private.served(private.open_cycle(p_group_id));
begin
  select * into who from public.profiles where phone = private.clean_phone(p_phone);
  if who.id is null then raise exception 'No account found for this number.'; end if;
  select * into m from public.members where group_id = g.id and user_id = who.id;
  if m.status <> 'removed' then raise exception 'Already a member.'; end if;

  if m.id is null then
    insert into public.members (group_id, user_id, name, phone, status) values (g.id, who.id, who.name, who.phone, 'pending-cycle') returning * into m;
  else -- coming back: they keep their history
    update public.members set status = 'pending-cycle', removed_at = null, joined_at = now(), name = who.name, phone = who.phone where id = m.id;
  end if;
  -- Last in line for this round, but ahead of members who have already had their turn
  update public.groups set
    recipient_queue = array(select q.id from unnest(g.recipient_queue) with ordinality q(id, n) where q.id <> m.id and not q.id = any (served) order by q.n)
      || m.id || array(select q.id from unnest(g.recipient_queue) with ordinality q(id, n) where q.id <> m.id and q.id = any (served) order by q.n),
    member_count = (select count(*) from public.members where group_id = g.id and status <> 'removed')
  where id = g.id;
  perform private.audit(g.id, 'MEMBER_ADDED', json_build_object('memberId', m.id), format('%s added by %s', who.name, private.my_name()));
  perform private.say(g.id, format('%s has joined the group. They will be included from the next cycle.', who.name));
end $$;

-- ── Money ────────────────────────────────────────────────────────────────────

create function public.record_payment(p_member_id uuid, p_amount bigint, p_mpesa_ref text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.members; g public.groups; c public.cycles; s public.slots; total bigint; done boolean; ref text;
begin
  select * into m from public.members where id = p_member_id;
  g := private.enter_group(m.group_id, true);
  c := private.open_cycle(g.id);
  select * into s from public.slots where cycle_id = c.id and member_id = m.id;
  if s.id is null then raise exception 'This member has no payment due this cycle.'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Enter an amount above zero.'; end if;
  total := s.paid + p_amount;
  if total > s.expected then raise exception 'Amount exceeds what is still owed.'; end if;
  done := total = s.expected;
  ref := coalesce(trim(p_mpesa_ref), '');

  perform private.record(m, 'contribution', p_amount, c.id, p_ref => ref);
  update public.slots set paid = total, status = case when done then 'paid' else 'pending' end, paid_at = case when done then now() end where id = s.id;
  update public.members set total_contributed = total_contributed + p_amount where id = m.id;
  perform private.audit(g.id, 'CONTRIBUTION', json_build_object('amount', p_amount, 'mpesaRef', ref, 'partial', not done, 'totalPaid', total),
    case when done then format('%s completed contribution of %s', m.name, private.tzs(p_amount)) || case when s.paid > 0 then format(' (total: %s)', private.tzs(total)) else '' end
      else format('%s partial payment of %s — %s of %s paid', m.name, private.tzs(p_amount), private.tzs(total), private.tzs(s.expected)) end
    || case when ref <> '' then ' · Ref: ' || ref else '' end);
  perform private.say(g.id,
    case when done then format('%s paid %s for Cycle %s. Contribution complete.', m.name, private.tzs(p_amount), c.number)
      else format('%s paid %s (partial). %s still owed this cycle.', m.name, private.tzs(p_amount), private.tzs(s.expected - total)) end
    || case when ref <> '' then ' Ref: ' || ref else '' end);
  if done and not exists (select 1 from public.slots where cycle_id = c.id and status <> 'paid') then
    perform private.say(g.id, 'All members have fully contributed this cycle.');
  end if;
end $$;

-- Loan money handed back. It goes into the pool and only ever counts towards the loan.
create function public.record_loan_payment(p_loan_id uuid, p_amount bigint, p_mpesa_ref text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare l public.loans; g public.groups; m public.members; c public.cycles; total bigint; done boolean; ref text;
begin
  select * into l from public.loans where id = p_loan_id;
  g := private.enter_group(l.group_id, true);
  select * into l from public.loans where id = p_loan_id;
  if l.status <> 'active' then raise exception 'This loan is not being repaid.'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Enter an amount above zero.'; end if;
  total := l.total_repaid + p_amount;
  if total > l.total_owed then raise exception 'Only % is left on this loan.', private.tzs(l.total_owed - l.total_repaid); end if;
  done := total = l.total_owed;
  ref := coalesce(trim(p_mpesa_ref), '');
  select * into m from public.members where id = l.member_id;
  c := private.open_cycle(g.id);

  perform private.record(m, 'loan-repayment', p_amount, c.id, p_loan => l.id, p_ref => ref);
  update public.loans set total_repaid = total, status = case when done then 'settled' else 'active' end, settled_at = case when done then now() end where id = l.id;
  perform private.audit(g.id, 'LOAN_REPAID', json_build_object('amount', p_amount, 'loanId', l.id, 'mpesaRef', ref, 'totalRepaid', total),
    format('%s repaid %s of their loan — %s of %s repaid', m.name, private.tzs(p_amount), private.tzs(total), private.tzs(l.total_owed))
    || case when ref <> '' then ' · Ref: ' || ref else '' end);
  perform private.say(g.id, format('%s repaid %s on their loan. ', m.name, private.tzs(p_amount))
    || case when done then 'Loan fully settled.' else private.tzs(l.total_owed - total) || ' remaining.' end
    || case when ref <> '' then ' Ref: ' || ref else '' end);
end $$;

-- Works out everything that closing this cycle does, without changing anything
create function private.close_plan(g public.groups, c public.cycles) returns json
language plpgsql stable set search_path = '' as $$
declare
  up uuid[] := private.upcoming(g, c);
  final_cycle boolean := cardinality(up) = 0;
  last_cycle int := c.number + cardinality(up);
  forfeited uuid[]; released uuid[]; r public.members; l public.loans;
  pool bigint := private.pool(g.id); payable bigint := 0; deduction bigint := 0; net bigint; parts int; part bigint;
begin
  -- Earlier recipients' held money: released when due, forfeited if they did not pay this cycle
  forfeited := array(select t.id from public.tranches t where t.group_id = g.id and t.status = 'held' and t.release_cycle <= c.number and not t.is_last
    and not exists (select 1 from public.slots s where s.cycle_id = c.id and s.member_id = t.member_id and s.status = 'paid'));
  released := array(select t.id from public.tranches t where t.group_id = g.id and t.status = 'held' and (final_cycle or t.release_cycle <= c.number)
    and not t.id = any (forfeited) order by t.created_at, t.number);

  -- The payout is what is left once all money still owed to earlier recipients is set aside
  select * into r from public.members where id = c.recipient_id and status <> 'removed';
  if r.id is not null then
    payable := greatest(0, pool - (select coalesce(sum(t.amount), 0) from public.tranches t where t.group_id = g.id and t.status = 'held' and not t.id = any (forfeited)));
    -- What the recipient still owes on a loan is kept back and stays in the pool
    select * into l from public.loans where group_id = g.id and member_id = r.id and status = 'active' order by requested_at limit 1;
    if l.id is not null then deduction := least(l.total_owed - l.total_repaid, payable); end if;
  end if;
  net := payable - deduction;

  -- The final cycle has no later cycle to hold money for, so it pays out in full
  parts := case when final_cycle or g.payout_percent = 100 then 1 when g.payout_percent = 50 then 2 else 4 end;
  part := net / parts;
  return json_build_object(
    'isLast', final_cycle, 'pool', pool, 'held', private.held(g.id), 'recipientId', r.id, 'recipientName', r.name,
    'net', net, 'deduction', deduction, 'loanId', l.id, 'forfeited', forfeited, 'released', released,
    'payout', case when net > 0 then (select json_agg(json_build_object(
        'number', i, 'amount', case when i = parts then net - part * (parts - 1) else part end, 'isLast', i = parts,
        'releaseCycle', case when i = parts then last_cycle else c.number + i - 1 end) order by i) from generate_series(1, parts) i) else '[]'::json end,
    'unpaid', coalesce((select json_agg(s.member_name order by s.created_at) from public.slots s where s.cycle_id = c.id and s.status = 'pending'), '[]'::json),
    'nextRecipientId', up[1],
    'nextQueue', up || array(select q.id from unnest(g.recipient_queue) with ordinality q(id, n) where not q.id = any (up) order by q.n));
end $$;

-- What the admin sees before confirming
create function public.close_cycle_plan(p_cycle_id uuid) returns json language plpgsql security definer set search_path = '' as $$
declare c public.cycles; g public.groups;
begin
  select * into c from public.cycles where id = p_cycle_id;
  g := private.enter_group(c.group_id, true);
  select * into c from public.cycles where id = p_cycle_id;
  if c.status <> 'open' then raise exception 'This cycle is already closed.'; end if;
  return private.close_plan(g, c);
end $$;

create function public.close_cycle(p_cycle_id uuid) returns void language plpgsql security definer set search_path = '' as $$
declare c public.cycles; g public.groups; plan json; r public.members; m public.members; l public.loans; t public.tranches; p json;
  parts int; paid_now bigint; settled boolean; asked int;
begin
  select * into c from public.cycles where id = p_cycle_id;
  g := private.enter_group(c.group_id, true);
  select * into c from public.cycles where id = p_cycle_id;
  if c.status <> 'open' then raise exception 'This cycle is already closed.'; end if;
  plan := private.close_plan(g, c);
  parts := json_array_length(plan -> 'payout');
  paid_now := coalesce((plan -> 'payout' -> 0 ->> 'amount')::bigint, 0);
  select * into r from public.members where id = (plan ->> 'recipientId')::uuid;

  update public.slots set status = 'overdue' where cycle_id = c.id and status = 'pending';
  if json_array_length(plan -> 'unpaid') > 0 then
    perform private.say(g.id, format('Closing Cycle %s. Members who did not contribute: %s.', c.number,
      (select string_agg(n, ', ') from json_array_elements_text(plan -> 'unpaid') n)));
  end if;

  -- What the recipient still owes on a loan comes out of their payout
  if (plan ->> 'deduction')::bigint > 0 then
    update public.loans set total_repaid = total_repaid + (plan ->> 'deduction')::bigint where id = (plan ->> 'loanId')::uuid returning * into l;
    settled := l.total_repaid >= l.total_owed;
    if settled then update public.loans set status = 'settled', settled_at = now() where id = l.id; end if;
    perform private.record(r, 'loan-deduction', (plan ->> 'deduction')::bigint, c.id, p_loan => l.id);
    perform private.say(g.id, format('%s''s payout: %s deducted for outstanding loan.%s %s left to pay out.', r.name, private.tzs((plan ->> 'deduction')::bigint),
      case when settled then ' Loan fully settled.' else '' end, private.tzs((plan ->> 'net')::bigint)));
  end if;

  -- Earlier recipients' held money
  for t in update public.tranches set status = 'forfeited', forfeited_at = now()
    where id in (select x::uuid from json_array_elements_text(plan -> 'forfeited') x) returning * loop
    perform private.say(g.id, format('%s did not contribute. Their held tranche of %s was redirected to the pool.', t.member_name, private.tzs(t.amount)));
  end loop;
  for t in select tr.* from json_array_elements_text(plan -> 'released') with ordinality x(id, n) join public.tranches tr on tr.id = x.id::uuid order by x.n loop
    update public.tranches set status = 'released', released_at = now() where id = t.id;
    update public.members set total_received = total_received + t.amount where id = t.member_id returning * into m;
    perform private.record(m, 'tranche-release', t.amount, c.id, p_tranche => t.id);
    perform private.say(g.id, format('%s%s received tranche %s/%s — %s', case when (plan ->> 'isLast')::boolean then 'Final settlement: ' else '' end,
      t.member_name, t.number, t.total_tranches, private.tzs(t.amount)));
  end loop;

  -- This cycle's payout: the first part now, the rest held
  for p in select value from json_array_elements(plan -> 'payout') loop
    insert into public.tranches (group_id, member_id, member_name, cycle_id, amount, number, total_tranches, release_cycle, is_last, status, released_at)
    values (g.id, r.id, r.name, c.id, (p ->> 'amount')::bigint, (p ->> 'number')::int, parts, (p ->> 'releaseCycle')::int, (p ->> 'isLast')::boolean,
      case when (p ->> 'number')::int = 1 then 'released' else 'held' end, case when (p ->> 'number')::int = 1 then now() end) returning * into t;
    if t.number = 1 then
      perform private.record(r, 'payout', t.amount, c.id, p_tranche => t.id);
      update public.members set total_received = total_received + t.amount where id = r.id;
    end if;
  end loop;
  perform private.say(g.id, case
    when parts = 0 then format('No payout this cycle%s. Nothing was left in the pool after held tranches and loan deductions.', ' for ' || r.name)
    when parts = 1 then format('%s received %s — paid in full.', r.name, private.tzs(paid_now))
    else format('%s received %s — Tranche 1 of %s. %s tranche(s) held.', r.name, private.tzs(paid_now), parts, parts - 1) end);

  update public.cycles set status = 'closed', closed_at = clock_timestamp(), payout_amount = (plan ->> 'net')::bigint where id = c.id;
  perform private.audit(g.id, 'CYCLE_CLOSED', json_build_object('cycleId', c.id, 'pool', (plan ->> 'pool')::bigint, 'payout', paid_now),
    format('Cycle %s closed. Pool: %s. Payout to %s: %s', c.number, private.tzs((plan ->> 'pool')::bigint), coalesce(r.name, 'nobody'), private.tzs(paid_now)));

  if (plan ->> 'isLast')::boolean then
    update public.groups set status = 'round-complete', current_recipient_id = null where id = g.id;
    perform private.say(g.id, format('Round %s complete. All members have received their payouts and all tranches have been settled. Discuss the next round order in chat, then admin can start a new round from Group Details.', g.round_number));
  else
    update public.groups set recipient_queue = array(select x::uuid from json_array_elements_text(plan -> 'nextQueue') with ordinality q(x, n) order by n) where id = g.id;
    asked := private.start_cycle(g, c.number + 1, (plan ->> 'nextRecipientId')::uuid);
    perform private.say(g.id, format('Cycle %s closed. Cycle %s is now open. Next recipient: %s. %s members expected to contribute.', c.number, c.number + 1,
      (select name from public.members where id = (plan ->> 'nextRecipientId')::uuid), asked));
  end if;
end $$;

create function public.start_round(p_group_id uuid, p_queue uuid[]) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := private.enter_group(p_group_id, true); names text[];
begin
  if g.status <> 'round-complete' then raise exception 'The current round is not finished.'; end if;
  if array(select unnest(p_queue) order by 1) is distinct from array(select id from public.members where group_id = g.id and status <> 'removed' order by 1) then
    raise exception 'The order has to include every member once. Open it again and check.';
  end if;
  names := array(select m.name from unnest(p_queue) with ordinality q(id, n) join public.members m on m.id = q.id order by q.n);
  update public.groups set status = 'active', recipient_queue = p_queue, round_number = g.round_number + 1 where id = g.id;
  perform private.start_cycle(g, 1, p_queue[1]);
  perform private.audit(g.id, 'ROUND_STARTED', json_build_object('round', g.round_number + 1, 'queue', to_json(names)),
    format('Round %s started. Queue: %s', g.round_number + 1, array_to_string(names, ', ')));
  perform private.say(g.id, format('Round %s has started. Agreed order: %s. First recipient: %s. Contribution: %s/member.', g.round_number + 1,
    (select string_agg(n || '. ' || x, ', ' order by n) from unnest(names) with ordinality q(x, n)), names[1], private.tzs(g.contribution_amount)));
end $$;

-- ── Loans ────────────────────────────────────────────────────────────────────

create function public.request_loan(p_group_id uuid, p_amount bigint, p_cycles int, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := private.enter_group(p_group_id, false); m public.members; l public.loans; v uuid;
  free bigint; total bigint; installment bigint; why text := trim(p_reason);
begin
  select * into m from public.members where group_id = g.id and user_id = auth.uid() and status <> 'removed';
  if m.id is null then raise exception 'You are not an active member.'; end if;
  if g.status = 'round-complete' then raise exception 'Loans open again when the next round starts.'; end if;
  if exists (select 1 from public.loans where member_id = m.id and status in ('voting', 'approved', 'active')) then raise exception 'You already have an active or pending loan.'; end if;
  if exists (select 1 from public.votes where removal_member_id = m.id and status = 'open') then raise exception 'You cannot request a loan while the group is voting on your membership.'; end if;
  if (select count(*) from public.members where group_id = g.id and status <> 'removed') < 2 then raise exception 'Another member has to be in the group to vote on your loan.'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Enter a valid amount.'; end if;
  if p_cycles is null or p_cycles not between 1 and 6 then raise exception 'Choose between 1 and 6 cycles.'; end if;
  if coalesce(why, '') = '' then raise exception 'Please provide a reason.'; end if;
  free := greatest(0, private.pool(g.id) - private.held(g.id));
  if p_amount > free then raise exception 'Only % of the pool is free to lend.', private.tzs(free); end if;
  if g.max_loan_multiplier > 0 and p_amount > g.max_loan_multiplier * g.contribution_amount then
    raise exception 'Maximum loan is %.', private.tzs(g.max_loan_multiplier * g.contribution_amount);
  end if;

  total := round(p_amount * (100 + g.interest_rate) / 100.0);
  installment := ceil(total::numeric / p_cycles);
  insert into public.loans (group_id, member_id, member_name, amount, interest_rate, total_owed, installment, repayment_cycles, reason, status)
  values (g.id, m.id, m.name, p_amount, g.interest_rate, total, installment, p_cycles, why, 'voting') returning * into l;
  insert into public.votes (group_id, question, description, created_by, created_by_name, status, loan_id)
  values (g.id, format('Loan request: %s requests %s', m.name, private.tzs(p_amount)),
    format('Reason: %s. Repayment: %s/cycle over %s cycle(s). Interest: %s%%. Total: %s.', why, private.tzs(installment), p_cycles, g.interest_rate, private.tzs(total)),
    auth.uid(), m.name, 'open', l.id) returning id into v;
  update public.loans set vote_id = v where id = l.id;
  perform private.audit(g.id, 'LOAN_REQUESTED', json_build_object('loanId', l.id, 'amount', p_amount), format('%s requested a loan of %s', m.name, private.tzs(p_amount)));
  perform private.say(g.id, format('%s has requested a loan of %s. Reason: %s. Members can vote in the Loans section.', m.name, private.tzs(p_amount), why));
end $$;

create function public.disburse_loan(p_loan_id uuid) returns void language plpgsql security definer set search_path = '' as $$
declare l public.loans; g public.groups; m public.members; c public.cycles; free bigint;
begin
  select * into l from public.loans where id = p_loan_id;
  g := private.enter_group(l.group_id, true);
  select * into l from public.loans where id = p_loan_id;
  if l.status <> 'approved' then raise exception 'This loan is not waiting to be paid out.'; end if;
  free := greatest(0, private.pool(g.id) - private.held(g.id));
  if l.amount > free then
    raise exception 'Only % of the pool is free to lend right now. The rest is held for earlier recipients or already paid out.', private.tzs(free);
  end if;
  select * into m from public.members where id = l.member_id;
  c := private.open_cycle(g.id);
  update public.loans set status = 'active' where id = l.id;
  perform private.record(m, 'loan-disbursement', l.amount, c.id, p_loan => l.id);
  perform private.audit(g.id, 'LOAN_DISBURSED', json_build_object('loanId', l.id, 'amount', l.amount), format('Admin disbursed loan of %s to %s.', private.tzs(l.amount), m.name));
  perform private.say(g.id, format('%s received %s loan disbursement. Repayment: %s/cycle for %s cycle(s), paid separately from the contribution.',
    m.name, private.tzs(l.amount), private.tzs(l.installment), l.repayment_cycles));
end $$;

-- ── Votes ────────────────────────────────────────────────────────────────────

create function public.create_vote(p_group_id uuid, p_question text, p_description text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := private.enter_group(p_group_id, true);
begin
  if coalesce(trim(p_question), '') = '' then raise exception 'Enter a question.'; end if;
  insert into public.votes (group_id, question, description, created_by, created_by_name, status)
  values (g.id, trim(p_question), p_description, auth.uid(), private.my_name(), 'open');
  perform private.say(g.id, format('Vote: "%s" — Cast your vote in the Votes section.', trim(p_question)));
end $$;

create function public.close_vote(p_vote_id uuid) returns void language plpgsql security definer set search_path = '' as $$
declare v public.votes;
begin
  select * into v from public.votes where id = p_vote_id;
  perform private.enter_group(v.group_id, true);
  if v.loan_id is not null or v.removal_member_id is not null then raise exception 'This vote closes by itself when the group has decided.'; end if;
  update public.votes set status = 'closed', closed_at = now() where id = v.id and status = 'open';
end $$;

create function public.start_removal(p_member_id uuid) returns void language plpgsql security definer set search_path = '' as $$
declare m public.members; g public.groups;
begin
  select * into m from public.members where id = p_member_id;
  g := private.enter_group(m.group_id, true);
  select * into m from public.members where id = p_member_id;
  if m.status = 'removed' then raise exception 'This member has already been removed.'; end if;
  if m.user_id = g.admin_id then raise exception 'The group admin cannot be removed.'; end if;
  if exists (select 1 from public.loans where member_id = m.id and status in ('voting', 'approved', 'active')) then raise exception 'Cannot remove a member with an active or pending loan.'; end if;
  if exists (select 1 from public.votes where removal_member_id = m.id and status = 'open') then raise exception 'A vote about this member is already open.'; end if;
  insert into public.votes (group_id, question, description, created_by, created_by_name, status, removal_member_id)
  values (g.id, format('Remove %s from the group?', m.name), 'Contributions already made stay in the pool. Any held tranches will be forfeited back to the pool.',
    auth.uid(), private.my_name(), 'open', m.id);
  perform private.audit(g.id, 'REMOVAL_VOTE_CREATED', json_build_object('memberId', m.id), format('Removal vote created for %s', m.name));
  perform private.say(g.id, format('A vote has been raised to remove %s. Go to Members to cast your vote.', m.name));
end $$;

create function private.remove_member(g public.groups, m public.members) returns void
language plpgsql set search_path = '' as $$
declare c public.cycles := private.open_cycle(g.id); next_id uuid; forfeited bigint;
begin
  with f as (update public.tranches set status = 'forfeited', forfeited_at = now() where member_id = m.id and status = 'held' returning amount)
  select coalesce(sum(amount), 0) into forfeited from f;
  update public.members set status = 'removed', removed_at = now() where id = m.id;
  delete from public.slots where cycle_id = c.id and member_id = m.id and paid = 0; -- no longer asked to pay
  -- If it was their turn, the next member in line takes this cycle
  if c.recipient_id = m.id then
    next_id := (private.upcoming(g, c))[1];
    if next_id is not null then
      update public.cycles set recipient_id = next_id, recipient_name = (select name from public.members where id = next_id) where id = c.id;
    end if;
    update public.groups set current_recipient_id = next_id where id = g.id;
  end if;
  update public.groups set recipient_queue = array_remove(recipient_queue, m.id),
    member_count = (select count(*) from public.members where group_id = g.id and status <> 'removed') where id = g.id;
  perform private.audit(g.id, 'MEMBER_REMOVED', json_build_object('memberId', m.id, 'forfeitedTotal', forfeited),
    m.name || ' removed.' || case when forfeited > 0 then format(' %s forfeited to pool.', private.tzs(forfeited)) else '' end);
  perform private.say(g.id, m.name || ' has been removed from the group.'
    || case when forfeited > 0 then format(' Their %s in held tranches was returned to the pool.', private.tzs(forfeited)) else '' end);
end $$;

-- Any member's vote can be the deciding one, and the decision takes effect with it.
create function public.cast_vote(p_vote_id uuid, p_choice text) returns void language plpgsql security definer set search_path = '' as $$
declare v public.votes; g public.groups; me public.members; l public.loans; subject public.members; total int; voters int; needed int; yeas int; cast_count int;
begin
  select * into v from public.votes where id = p_vote_id;
  g := private.enter_group(v.group_id, false);
  select * into v from public.votes where id = p_vote_id;
  if v.status <> 'open' then raise exception 'This vote is closed.'; end if;
  if p_choice is null or p_choice not in ('yea', 'nay') then raise exception 'Choose yes or no.'; end if;
  select * into me from public.members where group_id = g.id and user_id = auth.uid() and status <> 'removed';
  if me.id is null then raise exception 'Only members can vote.'; end if;
  select * into l from public.loans where id = v.loan_id;
  select * into subject from public.members where id = coalesce(l.member_id, v.removal_member_id);
  if me.id = subject.id then raise exception 'You cannot vote on this one, because it is about you.'; end if;
  insert into public.vote_choices (vote_id, user_id, choice) values (v.id, auth.uid(), p_choice) on conflict (vote_id, user_id) do nothing;
  if not found then raise exception 'You have already voted.'; end if;

  if subject.id is null then
    perform private.audit(g.id, 'VOTE_CAST', json_build_object('voteId', v.id, 'choice', p_choice), format('%s voted %s', private.my_name(), case p_choice when 'yea' then 'Yes' else 'No' end));
    return;
  end if;

  -- Passes with a majority of the whole group. The member it concerns cannot vote,
  -- so in very small groups the votes needed are capped at the number of people who can.
  select count(*), count(*) filter (where m.id <> subject.id), count(vc.id) filter (where vc.choice = 'yea'), count(vc.id)
  into total, voters, yeas, cast_count
  from public.members m left join public.vote_choices vc on vc.vote_id = v.id and vc.user_id = m.user_id
  where m.group_id = g.id and m.status <> 'removed';
  needed := least(total / 2 + 1, voters);
  if yeas < needed and yeas + voters - cast_count >= needed then return; end if; -- still undecided

  update public.votes set status = 'closed', closed_at = now() where id = v.id;
  if v.removal_member_id is not null then
    if yeas >= needed then perform private.remove_member(g, subject);
    else perform private.say(g.id, 'Removal vote failed. Member stays in the group.'); end if;
  elsif l.status = 'voting' then
    if yeas >= needed then
      update public.loans set status = 'approved', approved_at = now() where id = l.id;
      perform private.audit(g.id, 'LOAN_VOTE_PASSED', json_build_object('loanId', l.id, 'amount', l.amount),
        format('Vote passed for loan of %s to %s. Awaiting admin disbursement.', private.tzs(l.amount), l.member_name));
      perform private.say(g.id, format('The group has approved %s''s loan request of %s. Admin must now confirm the disbursement in the Loans section.', l.member_name, private.tzs(l.amount)));
    else
      update public.loans set status = 'rejected' where id = l.id;
      perform private.say(g.id, 'Loan request rejected by the group.');
    end if;
  end if;
end $$;

-- Supabase lets everyone run new functions in "public" by default. These need a signed-in user.
do $$
declare f regprocedure;
begin
  for f in select oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace and proname in (
    'ensure_profile', 'verify_email', 'browse_groups', 'create_group', 'update_group_settings', 'add_member', 'record_payment', 'record_loan_payment',
    'close_cycle_plan', 'close_cycle', 'start_round', 'request_loan', 'disburse_loan', 'create_vote', 'close_vote', 'start_removal', 'cast_vote') loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
