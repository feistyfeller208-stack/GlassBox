-- Lets someone who can't sign in choose a new PIN, with a code sent to the email they confirmed.
-- Only adds things, so the app that is live before it keeps working.

-- A changed email has to be confirmed again, whatever changed it. Otherwise anyone who
-- could change a member's email could have that member's reset code sent to themselves.
create function private.unconfirm_changed_email() returns trigger language plpgsql set search_path = '' as $$
begin
  new.email_verified := false;
  return new;
end $$;
create trigger unconfirm_changed_email before update on public.profiles
for each row when (new.email is distinct from old.email) execute function private.unconfirm_changed_email();

-- Kept out of profiles, where signed-in members could read the codes
create table private.pin_resets (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  code_hash bytea, -- empty once the code has been used
  sent_at timestamptz not null default '-infinity',
  attempts int not null default 0,
  day_started timestamptz not null default now(),
  sent_today int not null default 0
);

-- Remembers the code and returns the email to send it to, or null when nothing should be sent.
-- One code a minute and five a day, with five tries each, so a code can't be guessed.
create function public.start_pin_reset(p_phone text, p_code text) returns text language plpgsql security definer set search_path = '' as $$
declare p public.profiles; r private.pin_resets;
begin
  select * into p from public.profiles where phone = private.clean_phone(p_phone) and email_verified and email <> '';
  if p.id is null then return null; end if;
  insert into private.pin_resets (user_id) values (p.id) on conflict (user_id) do nothing;
  select * into r from private.pin_resets where user_id = p.id for update;
  if r.day_started < now() - interval '1 day' then r.day_started := now(); r.sent_today := 0; end if;
  if r.sent_at > now() - interval '1 minute' or r.sent_today >= 5 then return null; end if;
  update private.pin_resets set code_hash = sha256(convert_to(p_code, 'UTF8')), sent_at = now(), attempts = 0,
    day_started = r.day_started, sent_today = r.sent_today + 1 where user_id = p.id;
  return p.email;
end $$;

-- Uses the code up. The result is 'ok' with whose PIN to change, 'wrong' or 'expired'.
create function public.use_pin_reset(p_phone text, p_code text) returns json language plpgsql security definer set search_path = '' as $$
declare r private.pin_resets;
begin
  select pr.* into r from private.pin_resets pr join public.profiles p on p.id = pr.user_id
  where p.phone = private.clean_phone(p_phone) for update of pr;
  if r.code_hash is null then return json_build_object('result', 'wrong'); end if;
  if r.sent_at < now() - interval '10 minutes' or r.attempts >= 5 then return json_build_object('result', 'expired'); end if;
  if r.code_hash is distinct from sha256(convert_to(trim(p_code), 'UTF8')) then
    update private.pin_resets set attempts = attempts + 1 where user_id = r.user_id;
    return json_build_object('result', 'wrong');
  end if;
  update private.pin_resets set code_hash = null where user_id = r.user_id;
  return json_build_object('result', 'ok', 'user_id', r.user_id);
end $$;

-- Only the reset-pin function on the server may call these
revoke execute on function public.start_pin_reset(text, text), public.use_pin_reset(text, text) from public, anon, authenticated;
grant execute on function public.start_pin_reset(text, text), public.use_pin_reset(text, text) to service_role;
