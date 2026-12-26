import test from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./db.js";
import { verifyChain } from "../../ledger.js";

const db = await makeDb();
const four = ["Amina", "Baraka", "Chiku", "Daudi"];
const removeVote = (g, name) => g.admin.rpc("start_removal", { p_member_id: g.members[name] });

test("removal: an ordinary member's deciding vote really removes them, and held money returns to the pool", async () => {
  const g = await db.addGroup(["Baraka", "Amina", "Chiku", "Daudi"], { percent: 25 });
  await db.rows("update groups set admin_id = $2 where id = $1", [g.id, g.user("Amina").id]); g.admin = g.user("Amina");
  await g.payAll().catch(() => {}); // recorded by the old admin's session below
  const amina = g.user("Amina");
  for (const n of Object.keys(g.members)) await amina.rpc("record_payment", { p_member_id: g.members[n], p_amount: 100000 });
  await amina.rpc("close_cycle", { p_cycle_id: (await g.cycle()).id });
  assert.equal(await g.held(), 300000);
  await amina.rpc("start_removal", { p_member_id: g.members.Baraka });
  await assert.rejects(g.vote_("Baraka", "nay"), /about you/);
  await g.vote_("Amina"); await g.vote_("Chiku");
  assert.equal((await g.member("Baraka")).status, "active");
  await g.vote_("Daudi");
  assert.equal((await g.member("Baraka")).status, "removed");
  assert.equal(await g.held(), 0);
  assert.equal((await g.group()).member_count, 3);
  assert.ok(!(await g.group()).recipient_queue.includes(g.members.Baraka));
  assert.match((await g.messages()).at(-1), /Baraka has been removed from the group\. Their TZS 300,000/);
  assert.equal((await db.rows("select 1 from slots where cycle_id = $1 and member_id = $2", [(await g.cycle()).id, g.members.Baraka])).length, 0, "no longer asked to pay");
  // They can't see the group any more
  assert.equal((await g.user("Baraka").run("select 1 from groups where id = $1", [g.id])).length, 0);
  assert.equal((await g.user("Baraka").run("select 1 from members where group_id = $1", [g.id])).length, 0);
  await assert.rejects(g.user("Baraka").rpc("cast_vote", { p_vote_id: (await g.vote()).id, p_choice: "yea" }), /Only members/);
  assert.equal(await verifyChain(await amina.run("select * from audit_log where group_id = $1 order by created_at, id", [g.id])), true);
});

test("removing the current recipient passes the turn on, and the others are paid in full", async () => {
  const g = await db.addGroup(four, { percent: 100 });
  await g.payAll(); await g.close(); // Amina done, Baraka's turn
  await removeVote(g, "Baraka"); for (const n of ["Amina", "Chiku", "Daudi"]) await g.vote_(n);
  assert.equal((await g.cycle()).recipient_name, "Chiku");
  while (await g.cycle()) { await g.payAll(); await g.close(); }
  assert.deepEqual(await g.turns(), ["Amina", "Chiku", "Daudi"]);
  assert.equal(await g.pool(), 0);
});

test("a removed member can come back, keeps their history, and waits for the next cycle", async () => {
  const g = await db.addGroup(four, { percent: 100 });
  await removeVote(g, "Daudi"); for (const n of ["Amina", "Baraka", "Chiku"]) await g.vote_(n);
  await g.admin.rpc("add_member", { p_group_id: g.id, p_phone: "0" + g.user("Daudi").phone.slice(3) });
  const m = await g.member("Daudi"); assert.equal(m.id, g.members.Daudi); assert.equal(m.status, "pending-cycle"); assert.equal(m.removed_at, null);
  assert.equal((await g.group()).member_count, 4);
  while (await g.cycle()) { await g.payAll(); await g.close(); }
  assert.deepEqual(await g.turns(), four);
  await assert.rejects(g.admin.rpc("add_member", { p_group_id: g.id, p_phone: g.user("Daudi").phone }), /Already a member/);
  await assert.rejects(g.admin.rpc("add_member", { p_group_id: g.id, p_phone: "0700" }), /No account found/);
});

test("someone removed after their turn does not get a second one by coming back", async () => {
  const g = await db.addGroup(["Amina", "Baraka", "Chiku"], { percent: 100 });
  await db.rows("update groups set recipient_queue = array[$2, $3, $4]::uuid[] where id = $1", [g.id, g.members.Baraka, g.members.Amina, g.members.Chiku]);
  await db.rows("update cycles set recipient_id = $2, recipient_name = 'Baraka' where group_id = $1", [g.id, g.members.Baraka]);
  await g.payAll(); await g.close();
  await removeVote(g, "Baraka"); await g.vote_("Amina"); await g.vote_("Chiku");
  await g.admin.rpc("add_member", { p_group_id: g.id, p_phone: g.user("Baraka").phone });
  while (await g.cycle()) { await g.payAll(); await g.close(); }
  assert.deepEqual(await g.turns(), ["Baraka", "Amina", "Chiku"]);
});

test("a member who joins mid-round pays from the next cycle and goes ahead of those already paid", async () => {
  const g = await db.addGroup(["Amina", "Baraka", "Chiku"], { percent: 100 });
  await g.payAll(); await g.close();
  const neema = await db.addUser("Neema"); await g.admin.rpc("add_member", { p_group_id: g.id, p_phone: "+" + neema.phone });
  await assert.rejects(g.admin.rpc("record_payment", { p_member_id: (await g.member("Neema")).id, p_amount: 1 }), /no payment due/);
  while (await g.cycle()) { await g.payAll(); await g.close(); }
  assert.deepEqual(await g.turns(), ["Amina", "Baraka", "Chiku", "Neema"]); assert.equal(await g.pool(), 0);
});

test("votes: majority of the group, always decidable without the member concerned", async () => {
  const outcome = async (n, choices) => {
    const g = await db.addGroup(["Amina", "Subject", "Baraka", "Chiku", "Daudi"].slice(0, n)); await removeVote(g, "Subject");
    for (const [name, c] of Object.entries(choices)) await g.vote_(name, c);
    return [(await g.vote()).status, (await g.member("Subject")).status];
  };
  assert.deepEqual(await outcome(2, { Amina: "yea" }), ["closed", "removed"]);
  assert.deepEqual(await outcome(2, { Amina: "nay" }), ["closed", "active"]);
  assert.deepEqual(await outcome(3, { Amina: "yea", Baraka: "nay" }), ["closed", "active"]);
  assert.deepEqual(await outcome(4, { Amina: "yea", Baraka: "yea" }), ["open", "active"]); // still 3 of 4
  assert.deepEqual(await outcome(5, { Amina: "nay", Baraka: "nay" }), ["closed", "active"]);
});

test("removal rules", async () => {
  const g = await db.addGroup(four, { percent: 100 }); await g.payAll();
  await assert.rejects(removeVote(g, "Amina"), /admin cannot be removed/);
  await assert.rejects(g.user("Chiku").rpc("start_removal", { p_member_id: g.members.Baraka }), /Only the group admin/);
  await removeVote(g, "Baraka"); await assert.rejects(removeVote(g, "Baraka"), /already open/);
  await assert.rejects(g.user("Baraka").rpc("request_loan", { p_group_id: g.id, p_amount: 10, p_cycles: 1, p_reason: "x" }), /voting on your membership/);
  await assert.rejects(g.admin.rpc("close_vote", { p_vote_id: (await g.vote()).id }), /closes by itself/);
  await g.lend("Chiku", 1000); await assert.rejects(removeVote(g, "Chiku"), /active or pending loan/);
});

test("ordinary votes: one each, admin closes", async () => {
  const g = await db.addGroup(["Amina", "Baraka"]);
  await g.admin.rpc("create_vote", { p_group_id: g.id, p_question: "Meet Sunday?" });
  await g.vote_("Baraka", "nay"); await assert.rejects(g.vote_("Baraka"), /already voted/); await assert.rejects(g.vote_("Amina", "maybe"), /yes or no/);
  await assert.rejects(g.user("Baraka").rpc("close_vote", { p_vote_id: (await g.vote()).id }), /Only the group admin/);
  await g.admin.rpc("close_vote", { p_vote_id: (await g.vote()).id }); await assert.rejects(g.vote_("Amina"), /closed/);
});

test("new round: every member once, in the agreed order", async () => {
  const g = await db.addGroup(["Amina", "Baraka"], { percent: 100 }); const { Amina, Baraka } = g.members;
  const start = q => g.admin.rpc("start_round", { p_group_id: g.id, p_queue: q });
  await assert.rejects(start([Baraka, Amina]), /not finished/);
  while (await g.cycle()) { await g.payAll(); await g.close(); }
  await assert.rejects(start([Baraka]), /every member once/); await assert.rejects(start([Baraka, Baraka]), /every member once/);
  await start([Baraka, Amina]);
  const c = await g.cycle(); assert.deepEqual([c.number, c.recipient_name, !!c.end_date], [1, "Baraka", true]);
  while (await g.cycle()) { await g.payAll(); await g.close(); }
  assert.deepEqual((await g.turns()).slice(2), ["Baraka", "Amina"]); assert.equal((await g.group()).round_number, 2);
  assert.equal(await verifyChain(await g.admin.run("select * from audit_log where group_id = $1 order by created_at, id", [g.id])), true);
});

test("settings: money terms lock after the first payment", async () => {
  const g = await db.addGroup(["Amina", "Baraka"]);
  const save = (o = {}) => g.admin.rpc("update_group_settings", { p_group_id: g.id, p_name: "New name", p_description: "d", ...o });
  const terms = { p_contribution_amount: 50000, p_payout_schedule: "weekly", p_payout_percent: 50, p_interest_rate: 5, p_max_loan_multiplier: 0 };
  await save(terms); assert.deepEqual((await db.rows("select distinct expected from slots where group_id = $1", [g.id])).map(r => r.expected), [50000]);
  await assert.rejects(save({ ...terms, p_payout_percent: 33 }), /not valid/); await assert.rejects(save({ ...terms, p_contribution_amount: 0 }), /above zero/);
  await g.pay("Baraka", 1000); await assert.rejects(save(terms), /cannot be changed/); await save(); assert.equal((await g.group()).name, "New name");
});

test("names with quotes, line breaks and emoji keep the audit chain valid", async () => {
  const g = await db.addGroup(["Amina \"Mama\" O'Neil \\ é 🌍", "B\nT\t\u0007\u2028x"]);
  await g.payAll(); await g.close();
  assert.equal(await verifyChain(await g.admin.run("select * from audit_log where group_id = $1 order by created_at, id", [g.id])), true);
});

const exists = async g => !!(await g.group());
const askToDelete = g => g.admin.rpc("delete_group", { p_group_id: g.id });

test("deleting a group: it goes only when every other member has said yes", async () => {
  const g = await db.addGroup(four, { percent: 50 }); await g.payAll(); await g.close();
  assert.equal(await askToDelete(g), "voting"); assert.ok(await exists(g), "asking deletes nothing");
  assert.match((await g.vote()).description, /There was TZS 200,000 in the pool/);
  assert.match((await g.messages()).at(-1), /Amina asked to delete this group/);
  await assert.rejects(askToDelete(g), /already voting/); await assert.rejects(g.vote_("Amina"), /already yes/);
  await g.vote_("Baraka"); await g.vote_("Chiku"); await assert.rejects(g.vote_("Chiku"), /already voted/);
  assert.ok(await exists(g), "one answer is still missing");
  await g.vote_("Daudi"); assert.ok(!await exists(g));
  for (const t of ["members", "cycles", "slots", "contributions", "tranches", "votes", "messages", "audit_log"]) assert.equal((await db.rows(`select 1 from ${t} where group_id = $1`, [g.id])).length, 0, t);
});

test("deleting a group: one No keeps it, and the admin can take the request back or ask again", async () => {
  const g = await db.addGroup(four); await askToDelete(g); await g.vote_("Baraka"); await g.vote_("Chiku", "nay");
  assert.equal((await g.vote()).status, "closed"); assert.match((await g.messages()).at(-1), /The group stays/);
  await assert.rejects(g.vote_("Daudi"), /closed/); assert.ok(await exists(g));
  assert.equal(await askToDelete(g), "voting"); const again = (await g.vote()).id;
  await g.admin.rpc("close_vote", { p_vote_id: again }); await assert.rejects(g.vote_("Baraka"), /closed/); assert.ok(await exists(g));
  assert.equal(await verifyChain(await g.admin.run("select * from audit_log where group_id = $1 order by created_at, id", [g.id])), true);
});

test("deleting a group: someone who joins during the vote is asked too, and someone removed no longer counts", async () => {
  const g = await db.addGroup(four); await askToDelete(g); const ask = (await g.vote()).id;
  const say = (name, vote) => g.user(name).rpc("cast_vote", { p_vote_id: vote, p_choice: "yea" });
  const neema = await db.addUser("Neema"); await g.admin.rpc("add_member", { p_group_id: g.id, p_phone: neema.phone });
  await say("Baraka", ask); await say("Chiku", ask); await neema.rpc("cast_vote", { p_vote_id: ask, p_choice: "yea" }); assert.ok(await exists(g));
  await removeVote(g, "Daudi"); const removal = (await db.rows("select id from votes where group_id = $1 and removal_member_id is not null", [g.id]))[0].id;
  await say("Amina", removal); await say("Baraka", removal); assert.ok(await exists(g)); await say("Chiku", removal);
  assert.ok(!await exists(g), "Daudi was the last one still to answer");
});

test("deleting a group: an admin on their own can, but not by removing people whose money is in the records", async () => {
  const alone = await db.addGroup(["Amina"]); assert.equal(await askToDelete(alone), "deleted"); assert.ok(!await exists(alone));
  const g = await db.addGroup(["Amina", "Baraka"]); await g.pay("Baraka");
  await removeVote(g, "Baraka"); await g.vote_("Amina"); assert.equal((await g.member("Baraka")).status, "removed");
  await assert.rejects(askToDelete(g), /other people's money/); assert.ok(await exists(g));
});
