-- Every M-Pesa payment has its own reference, so the same one twice may be one payment counted
-- twice. It is still allowed, because one payment can cover two people or a contribution and a
-- loan. The group is told instead, in the chat and in the audit log.

-- What to add to the message when this reference is already in the group's records, or nothing
create function private.used_before(p_group_id uuid, p_ref text) returns text language sql stable set search_path = '' as $$
  select coalesce((
    select format('. This reference was already used for %s''s %s on %s.', c.member_name, private.tzs(c.amount),
      to_char(c.created_at at time zone 'Africa/Dar_es_Salaam', 'DD Mon YYYY'))
    from public.contributions c
    where c.group_id = p_group_id and p_ref <> ''
      and upper(regexp_replace(c.mpesa_ref, '\s', '', 'g')) = upper(regexp_replace(p_ref, '\s', '', 'g'))
    order by c.created_at limit 1), '')
$$;

-- The same as before, with that added
create or replace function public.record_payment(p_member_id uuid, p_amount bigint, p_mpesa_ref text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.members; g public.groups; c public.cycles; s public.slots; total bigint; done boolean; ref text; used text;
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
  used := private.used_before(g.id, ref);

  perform private.record(m, 'contribution', p_amount, c.id, p_ref => ref);
  update public.slots set paid = total, status = case when done then 'paid' else 'pending' end, paid_at = case when done then now() end where id = s.id;
  update public.members set total_contributed = total_contributed + p_amount where id = m.id;
  perform private.audit(g.id, 'CONTRIBUTION', json_build_object('amount', p_amount, 'mpesaRef', ref, 'partial', not done, 'totalPaid', total),
    case when done then format('%s completed contribution of %s', m.name, private.tzs(p_amount)) || case when s.paid > 0 then format(' (total: %s)', private.tzs(total)) else '' end
      else format('%s partial payment of %s — %s of %s paid', m.name, private.tzs(p_amount), private.tzs(total), private.tzs(s.expected)) end
    || case when ref <> '' then ' · Ref: ' || ref || used else '' end);
  perform private.say(g.id,
    case when done then format('%s paid %s for Cycle %s. Contribution complete.', m.name, private.tzs(p_amount), c.number)
      else format('%s paid %s (partial). %s still owed this cycle.', m.name, private.tzs(p_amount), private.tzs(s.expected - total)) end
    || case when ref <> '' then ' Ref: ' || ref || used else '' end);
  if done and not exists (select 1 from public.slots where cycle_id = c.id and status <> 'paid') then
    perform private.say(g.id, 'All members have fully contributed this cycle.');
  end if;
end $$;

create or replace function public.record_loan_payment(p_loan_id uuid, p_amount bigint, p_mpesa_ref text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare l public.loans; g public.groups; m public.members; c public.cycles; total bigint; done boolean; ref text; used text;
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
  used := private.used_before(g.id, ref);
  select * into m from public.members where id = l.member_id;
  c := private.open_cycle(g.id);

  perform private.record(m, 'loan-repayment', p_amount, c.id, p_loan => l.id, p_ref => ref);
  update public.loans set total_repaid = total, status = case when done then 'settled' else 'active' end, settled_at = case when done then now() end where id = l.id;
  perform private.audit(g.id, 'LOAN_REPAID', json_build_object('amount', p_amount, 'loanId', l.id, 'mpesaRef', ref, 'totalRepaid', total),
    format('%s repaid %s of their loan — %s of %s repaid', m.name, private.tzs(p_amount), private.tzs(total), private.tzs(l.total_owed))
    || case when ref <> '' then ' · Ref: ' || ref || used else '' end);
  perform private.say(g.id, format('%s repaid %s on their loan. ', m.name, private.tzs(p_amount))
    || case when done then 'Loan fully settled.' else private.tzs(l.total_owed - total) || ' remaining.' end
    || case when ref <> '' then ' Ref: ' || ref || used else '' end);
end $$;
