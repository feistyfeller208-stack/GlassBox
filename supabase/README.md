# Database and rollout

`migrations/` holds the database changes, `functions/` the two functions that send emails, and `tests/` checks both the money rules and who can see or change what (`npm test`).

## Putting this version live

Do these in order. Nothing here deletes payments, members, groups or loans.

1. **Prepare the database.** Done on 24 December 2026 with `20261224170243_server_functions.sql`. The app that was live before keeps working. It also marks the four sample groups (`is_example`), which the app lists with the other groups.
2. **Update the email function, then the app.**
   - The email function: done on 24 December 2026. The live copy has the sender address written into it as a fallback, because the address doesn't belong in this public repo. Before deploying `functions/send-email-otp` from here, add the function secret `SENDER_EMAIL` (the address Brevo sends from), or no emails go out.
   - The delete vote: done on 26 December 2026 with `20261226081820_vote_to_delete_group.sql`. The new app's "Delete group" needs it.
   - The new app was published on 26 December 2026.
   - Resetting a PIN by email: done on 26 December 2026 with `20261226085309_reset_pin_by_email.sql` and `functions/reset-pin`. The live function has the same sender address fallback as the other one, so set `SENDER_EMAIL` before deploying it from here.
3. **Lock the tables.** Done on 26 December 2026 with `20261226094950_lock_down_tables.sql`. The app can only read what its user may see and send chat messages, and everything else goes through the functions. The rules from before are in `tests/baseline.sql`, in case they are ever needed.
4. **Warn about a payment reference used twice.** Done on 26 December 2026 with `20261226100043_repeated_payment_reference.sql`, and the app was published after it.

`20261224161754_block_anon_reading_profile_emails_and_codes.sql` is already live.

## In the Supabase dashboard

- **Authentication → Providers → Email: turn off "Confirm email".** Logins are made from phone numbers, so a confirmation email never arrives and new members can't get in.
- **Edge Functions: delete `hyper-worker`.** The app doesn't use it, and it lets any caller change another member's email.

## Resetting a PIN

Someone who is signed out can ask for a code. `reset-pin` only ever sends it to the email that account confirmed, and gives the same answer when there is no account or no confirmed email. Codes last 10 minutes, with five tries each, one a minute and five a day. They are kept in `private.pin_resets`, where nobody signed in can read them. An email that changes has to be confirmed again before it can reset anything.

People without a confirmed email see the contacts in `HELP` in `App.jsx`. Before resetting a PIN for someone by hand, make sure it is really them.

## Deleting a group

An admin on their own can delete at once. Otherwise `delete_group` asks everyone else: it goes only when every member has said yes, and one No keeps it. An admin who has removed everybody can't delete a group whose records hold other people's money.

## Payment references

Every M-Pesa payment has its own reference, so the same one twice may be one payment counted twice. The admin is warned before recording it, and the chat and audit log say where it was used before. It isn't blocked, because one payment can cover two people, or a contribution and a loan. The app can't check with M-Pesa that a reference is real.

## How money is recorded

| Type in `contributions` | Pool |
|---|---|
| `contribution`, `loan-repayment` | goes up |
| `payout`, `tranche-release`, `loan-disbursement` | goes down |
| `loan-deduction` (kept back from a payout to cover a loan) | no change, the money never left |
