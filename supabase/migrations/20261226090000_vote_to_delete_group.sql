-- Deleting a group wipes its records for everyone in it, so everyone has to agree.
-- The admin asks, each other member answers, and one No keeps the group.
-- Only adds things, so the app that is live before it keeps working.

alter table public.votes add column deletes_group boolean not null default false;

-- Acts on the answers so far to an open request to delete the group
create function private.settle_deletion(g public.groups) returns void language plpgsql set search_path = '' as $$
declare v public.votes; others int; yeas int; nays int;
begin
  select * into v from public.votes where group_id = g.id and deletes_group and status = 'open';
  if v.id is null then return; end if;
  select count(*), count(*) filter (where vc.choice = 'yea'), count(*) filter (where vc.choice = 'nay') into others, yeas, nays
  from public.members m left join public.vote_choices vc on vc.vote_id = v.id and vc.user_id = m.user_id
  where m.group_id = g.id and m.status <> 'removed' and m.user_id <> g.admin_id;
  if nays > 0 then
    update public.votes set status = 'closed', closed_at = now() where id = v.id;
    perform private.say(g.id, 'The group stays. Not everyone agreed to delete it.');
  elsif yeas > 0 and yeas = others then
    delete from public.groups where id = g.id;
  end if;
end $$;

-- Returns 'deleted' when the admin is the only one in the group, or 'voting' once the others have been asked
create function public.delete_group(p_group_id uuid) returns text language plpgsql security definer set search_path = '' as $$
declare g public.groups := private.enter_group(p_group_id, true); pool bigint; owed bigint;
begin
  if not exists (select 1 from public.members where group_id = g.id and status <> 'removed' and user_id <> g.admin_id) then
    -- Removing people first is not a way around asking them
    if exists (select 1 from public.contributions c join public.members m on m.id = c.member_id where c.group_id = g.id and m.user_id <> g.admin_id) then
      raise exception 'This group has records of other people''s money, so it can''t be deleted.';
    end if;
    delete from public.groups where id = g.id;
    return 'deleted';
  end if;
  if exists (select 1 from public.votes where group_id = g.id and deletes_group and status = 'open') then
    raise exception 'The group is already voting on this.';
  end if;
  pool := private.pool(g.id);
  select coalesce(sum(total_owed - total_repaid), 0) into owed from public.loans where group_id = g.id and status = 'active';
  insert into public.votes (group_id, question, description, created_by, created_by_name, status, deletes_group)
  values (g.id, 'Delete this group?', 'All its records go, for everyone, and can''t be brought back. It only happens if every member says yes.'
    || case when pool > 0 then format(' There was %s in the pool when this was asked, so agree on who gets it first.', private.tzs(pool)) else '' end
    || case when owed > 0 then format(' %s in loans was not repaid yet.', private.tzs(owed)) else '' end,
    auth.uid(), private.my_name(), 'open', true);
  perform private.audit(g.id, 'DELETE_VOTE_CREATED', json_build_object('loansOwed', owed, 'pool', pool), private.my_name() || ' asked the group to agree to delete it');
  perform private.say(g.id, private.my_name() || ' asked to delete this group. It is only deleted if every member agrees. Go to Votes to answer.');
  return 'voting';
end $$;
revoke execute on function public.delete_group(uuid) from public, anon;
grant execute on function public.delete_group(uuid) to authenticated;

-- The same as before, with the answers to a request to delete the group
-- Any member's vote can be the deciding one, and the decision takes effect with it.
create or replace function public.cast_vote(p_vote_id uuid, p_choice text) returns void language plpgsql security definer set search_path = '' as $$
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
  if v.deletes_group and g.admin_id = auth.uid() then raise exception 'You asked for this, so your answer is already yes.'; end if;
  insert into public.vote_choices (vote_id, user_id, choice) values (v.id, auth.uid(), p_choice) on conflict (vote_id, user_id) do nothing;
  if not found then raise exception 'You have already voted.'; end if;

  if subject.id is null then
    perform private.audit(g.id, 'VOTE_CAST', json_build_object('voteId', v.id, 'choice', p_choice), format('%s voted %s', private.my_name(), case p_choice when 'yea' then 'Yes' else 'No' end));
    if v.deletes_group then perform private.settle_deletion(g); end if;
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
    if yeas >= needed then
      perform private.remove_member(g, subject);
      perform private.settle_deletion(g); -- they may have been the last one still to answer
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
