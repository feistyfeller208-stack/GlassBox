-- Step 3 of 3 (see supabase/README.md). Run this only once the new app is live:
-- the old app writes to these tables itself, and stops working here.
--
-- After this the app can read what its user may see, and send chat messages.
-- Everything else goes through the functions from step 1.

revoke all on all tables in schema public from anon, authenticated;

grant select on public.audit_log, public.contributions, public.cycles, public.groups, public.loans, public.members,
  public.messages, public.slots, public.tranches, public.vote_choices, public.votes to authenticated;
grant select (id, name, phone, role, created_at, email, email_verified) on public.profiles to authenticated;
grant insert (group_id, user_id, user_name, text, system) on public.messages to authenticated;

create or replace function public.is_group_admin(gid uuid) returns boolean language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.groups where id = gid and admin_id = auth.uid()) $$;
create or replace function public.is_group_member(gid uuid) returns boolean language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.members where group_id = gid and user_id = auth.uid() and status in ('active', 'pending-cycle')) $$;
revoke execute on function public.is_group_admin(uuid), public.is_group_member(uuid) from public, anon;
grant execute on function public.is_group_admin(uuid), public.is_group_member(uuid) to authenticated;

-- You see your own profile. Names of group admins come from browse_groups().
drop policy "Users can read any profile" on public.profiles;
create policy "Users can read own profile" on public.profiles for select to authenticated using (id = auth.uid());
drop policy "Users can insert own profile" on public.profiles;
drop policy "Users can update own profile" on public.profiles;

drop policy "Authenticated users can view all groups" on public.groups;
create policy "Members can view their groups" on public.groups for select to authenticated using (admin_id = auth.uid() or public.is_group_member(id));
drop policy "Authenticated users can create groups" on public.groups;
drop policy "Admin can update their group" on public.groups;
drop policy "Admin can delete their group" on public.groups; -- the group decides, see delete_group()

-- Chat: only as yourself, and never as "System"
drop policy "System can insert messages" on public.messages;
drop policy "Members can send messages" on public.messages;
create policy "Members can send messages as themselves" on public.messages for insert to authenticated with check (
  user_id = auth.uid() and not system and (public.is_group_member(group_id) or public.is_group_admin(group_id))
  and user_name = (select p.name from public.profiles p where p.id = auth.uid()));

drop policy "Group participants can insert audit entries" on public.audit_log;
drop policy "Group participants can insert contributions" on public.contributions;
drop policy "Admin can insert cycles" on public.cycles;
drop policy "Admin can update cycles" on public.cycles;
drop policy "Members can insert loan requests" on public.loans;
drop policy "Admin can update loans" on public.loans;
drop policy "Members can update loan status" on public.loans;
drop policy "Admin can insert members" on public.members;
drop policy "Admin can update members" on public.members;
drop policy "Admin can insert slots" on public.slots;
drop policy "Admin can update slots" on public.slots;
drop policy "Admin can insert tranches" on public.tranches;
drop policy "Admin can update tranches" on public.tranches;
drop policy "Members can insert own vote choice" on public.vote_choices;
drop policy "Members can create votes" on public.votes;
drop policy "Admin can update votes" on public.votes;
drop policy "Members can close votes" on public.votes;
