# Database and rollout

`migrations/` holds the database changes, `functions/` the email function, and `tests/` checks both the money rules and who can see or change what (`npm test`).

## Putting this version live

Do these in order. Nothing here deletes payments, members, groups or loans.

1. **Prepare the database.** Done on 24 December 2026 with `20261224170243_server_functions.sql`. The app that was live before keeps working. It also marks the four sample groups, which the new app lists last, under "What a group looks like".
2. **Update the email function, then the app.**
   - The email function: done on 24 December 2026. The live copy has the sender address written into it as a fallback, because the address doesn't belong in this public repo. Before deploying `functions/send-email-otp` from here, add the function secret `SENDER_EMAIL` (the address Brevo sends from), or no emails go out.
   - Publish the new app and check that you can sign in, open a group and record a payment.
3. **Lock the tables.** Run `20261224180100_lock_down_tables.sql`. From here the old app no longer works, so anyone with it still open has to reopen it.

`20261224161754_block_anon_reading_profile_emails_and_codes.sql` is already live.

## In the Supabase dashboard

- **Authentication → Providers → Email: turn off "Confirm email".** Logins are made from phone numbers, so a confirmation email never arrives and new members can't get in.
- **Edge Functions: delete `hyper-worker`.** The app doesn't use it, and it lets any caller change another member's email.

## How money is recorded

| Type in `contributions` | Pool |
|---|---|
| `contribution`, `loan-repayment` | goes up |
| `payout`, `tranche-release`, `loan-disbursement` | goes down |
| `loan-deduction` (kept back from a payout to cover a loan) | no change, the money never left |
