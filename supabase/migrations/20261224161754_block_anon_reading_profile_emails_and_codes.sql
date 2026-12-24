-- Applied to the live database on 24 December 2026.
-- People who are not signed in keep the columns the sign-in screen uses,
-- but can no longer read email, email_otp or email_otp_expires_at.
revoke select on public.profiles from anon;
grant select (id, name, phone, role, created_at, email_verified) on public.profiles to anon;
