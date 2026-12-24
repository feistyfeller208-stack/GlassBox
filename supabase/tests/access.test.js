import test from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./db.js";

const db = await makeDb();
const g = await db.addGroup(["Amina", "Baraka", "Chiku"]); await g.payAll(); await g.lend("Baraka", 1000);
const outsider = await db.addUser("Outsider"), anon = db.as(null, "anon"), member = g.user("Baraka");
const tables = (await db.rows("select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'")).map(r => r.relname);
const denied = /permission denied|row-level security/;

test("signed out: nothing can be read, written or run", async () => {
  for (const t of tables) await assert.rejects(anon.run(`select 1 from ${t}`), denied, t);
  const fns = await db.rows("select proname from pg_proc where pronamespace = 'public'::regnamespace and has_function_privilege('anon', oid, 'execute')");
  assert.deepEqual(fns, []);
});

test("only Close Cycle and the other actions can write: no user can change a table directly", async () => {
  for (const u of [g.admin, member, outsider]) for (const t of tables) {
    await assert.rejects(u.run(`update ${t} set id = id where true`), denied, "update " + t);
    if (t !== "messages") await assert.rejects(u.run(`insert into ${t} default values`), denied, "insert " + t);
    if (t !== "groups") await assert.rejects(u.run(`delete from ${t} where true`), denied, "delete " + t);
  }
});

test("you see your own profile, and nobody's email code, not even your own", async () => {
  assert.deepEqual((await member.run("select id, name, phone, email from profiles")).map(r => r.id), [member.id]);
  for (const c of ["email_otp", "email_otp_expires_at", "email_otp_attempts"]) await assert.rejects(member.run(`select ${c} from profiles`), denied);
});

test("someone outside the group sees none of it except its public listing", async () => {
  for (const t of tables.filter(t => t !== "profiles")) assert.equal((await outsider.run(`select 1 from ${t}`)).length, 0, t);
  const [row] = await outsider.run("select * from browse_groups() where id = $1", [g.id]);
  assert.deepEqual(Object.keys(row).sort(), ["admin_name", "contribution_amount", "description", "id", "is_admin", "is_example", "member_count", "name", "payout_schedule"]);
  assert.deepEqual([row.admin_name, row.is_admin, row.member_count], ["Amina", false, 3]);
  assert.equal((await g.admin.run("select is_admin from browse_groups() where id = $1", [g.id]))[0].is_admin, true);
});

test("ordinary members and outsiders can't run admin actions", async () => {
  const cycle = (await g.cycle()).id, loan = (await g.loan()).id;
  const actions = [["record_payment", { p_member_id: g.members.Amina, p_amount: 1 }], ["record_loan_payment", { p_loan_id: loan, p_amount: 1 }], ["close_cycle", { p_cycle_id: cycle }], ["close_cycle_plan", { p_cycle_id: cycle }],
    ["disburse_loan", { p_loan_id: loan }], ["start_round", { p_group_id: g.id, p_queue: [g.members.Amina] }], ["add_member", { p_group_id: g.id, p_phone: outsider.phone }],
    ["start_removal", { p_member_id: g.members.Chiku }], ["create_vote", { p_group_id: g.id, p_question: "?" }], ["update_group_settings", { p_group_id: g.id, p_name: "x", p_description: "" }]];
  for (const [fn, args] of actions) for (const u of [member, outsider]) await assert.rejects(u.rpc(fn, args), /Only the group admin/, fn);
  await assert.rejects(outsider.rpc("request_loan", { p_group_id: g.id, p_amount: 1, p_cycles: 1, p_reason: "x" }), /Only members/);
  await assert.rejects(g.admin.rpc("close_cycle", { p_cycle_id: crypto.randomUUID() }), /Only the group admin/);
  await assert.rejects(member.run("select private.say($1, 'fake')", [g.id]), denied);
});

test("chat: as yourself only, never as System", async () => {
  const send = (u, o = {}) => { const m = { group_id: g.id, user_id: u.id, user_name: u.name, text: "hi", system: false, ...o }; return u.run("insert into messages (group_id, user_id, user_name, text, system) values ($1, $2, $3, $4, $5) returning id", Object.values(m)); };
  assert.equal((await send(member)).length, 1);
  await assert.rejects(send(member, { system: true }), denied); await assert.rejects(send(member, { user_name: "System" }), denied);
  await assert.rejects(send(member, { user_name: "Amina" }), denied); await assert.rejects(send(member, { user_id: g.admin.id }), denied); await assert.rejects(send(outsider), denied);
});

test("only the admin can delete a group", async () => {
  const h = await db.addGroup(["Amina", "Baraka"], { percent: 50 }); await h.payAll(); await h.close();
  assert.equal((await h.user("Baraka").run("delete from groups where id = $1 returning id", [h.id])).length, 0);
  assert.equal((await h.admin.run("delete from groups where id = $1 returning id", [h.id])).length, 1);
});

test("a sign-up that stopped halfway gets its profile on the next sign-in", async () => {
  const [{ id }] = await db.rows("insert into auth.users (email, raw_user_meta_data) values ('255799000111@glassbox.app', '{\"name\":\" Zawadi \"}') returning id");
  const p = await db.as(id).rpc("ensure_profile");
  assert.deepEqual([p.name, p.phone, p.email_verified], ["Zawadi", "255799000111", false]);
  assert.equal("email_otp" in p, false); assert.equal((await db.as(id).rpc("ensure_profile")).id, id);
  const [other] = await db.rows("insert into auth.users (email) values ('someone@example.com') returning id");
  await assert.rejects(db.as(other.id).rpc("ensure_profile"), /no phone number/);
});

test("email codes: five tries, then a new code is needed", async () => {
  const u = await db.addUser("Zuri", { verified: false }); const verify = c => u.rpc("verify_email", { p_code: c });
  const code = () => db.rows("update profiles set email_otp = '123456', email_otp_attempts = 0, email_otp_expires_at = now() + interval '10 minutes' where id = $1", [u.id]);
  const create = () => u.rpc("create_group", { p_name: "G", p_description: "", p_contribution_amount: 1, p_payout_schedule: "weekly", p_payout_percent: 25, p_interest_rate: 0, p_max_loan_multiplier: 0 });
  assert.equal(await verify("123456"), "expired"); await assert.rejects(create(), /Verify your email/);
  await code(); for (let i = 0; i < 5; i++) assert.equal(await verify("000000"), "wrong");
  assert.equal(await verify("123456"), "locked");
  await code(); assert.equal(await verify(" 123456 "), "verified"); assert.equal(await verify("123456"), "expired"); assert.ok(await create());
});

test("step 1 on its own leaves the app that is live now working, but its Close Cycle can't leave false payout rows", async () => {
  const old = await makeDb({ upTo: "server_functions" }); const h = await old.addGroup(["Amina", "Baraka"]); const a = h.admin, c = await h.cycle();
  await a.run("insert into contributions (group_id, member_id, user_id, member_name, amount, type, cycle_id) values ($1, $2, $3, 'Baraka', 100000, 'contribution', $4)", [h.id, h.members.Baraka, h.user("Baraka").id, c.id]);
  assert.equal((await a.run("update slots set paid = 100000, status = 'paid' where cycle_id = $1 and member_id = $2 returning id", [c.id, h.members.Baraka])).length, 1);
  assert.equal((await old.as(null, "anon").run("select id, name, phone from profiles where phone = $1", [h.user("Baraka").phone])).length, 1);
  await assert.rejects(old.as(null, "anon").run("select email_otp from profiles"), denied);
  await assert.rejects(a.run("insert into tranches (group_id, member_id, member_name, cycle_id, amount, number, total_tranches, release_cycle) values ($1, $2, 'Amina', $3, 1, 1, 2, 1)", [h.id, h.members.Amina, c.id]), denied);
});
