import test from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./db.js";
import { verifyChain, poolBalance, heldTotal } from "../../ledger.js";

const db = await makeDb();
const names = n => Array.from({ length: n }, (_, i) => "M" + i);
const chainOf = g => g.admin.run("select * from audit_log where group_id = $1 order by created_at, id", [g.id]);

for (const percent of [25, 50, 100]) for (const n of [1, 2, 3, 4, 7]) {
  test(`full round, ${n} members at ${percent}%: everyone gets the same and the pool ends at zero`, async () => {
    const g = await db.addGroup(names(n), { percent, amount: 33333 });
    for (let i = 0; i < n; i++) {
      await g.payAll(); await g.close();
      assert.ok(await g.pool() >= await g.held(), "held money is covered by the pool");
    }
    for (const u of g.users) {
      assert.equal(await g.got(u.name), 33333 * n);
      assert.equal(Number((await g.member(u.name)).total_received), 33333 * n);
    }
    assert.equal(await g.pool(), 0); assert.equal(await g.held(), 0);
    assert.equal((await g.group()).status, "round-complete");
    assert.equal(await verifyChain(await chainOf(g)), true);
  });
}

test("missed payments: the pool never owes more than it has, and pays out completely", async () => {
  let seed = 7; const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let run = 0; run < 12; run++) {
    const n = 2 + Math.floor(random() * 6);
    const g = await db.addGroup(names(n), { percent: [25, 50, 100][run % 3], amount: 1000 + Math.floor(random() * 90000) });
    for (let i = 0; i < n; i++) { await g.payAll(() => random() < 0.3); await g.close(); assert.ok(await g.pool() >= await g.held()); }
    assert.equal(await g.pool(), 0);
    assert.deepEqual((await g.turns()).sort(), names(n).sort());
  }
});

test("a tranche is forfeited when its owner misses a payment, and goes to the next recipient", async () => {
  const g = await db.addGroup(names(4));
  await g.payAll(); await g.close();
  await g.payAll(n => n === "M0");
  const plan = await g.plan();
  assert.equal(plan.net, 400000); // 300,000 paid in plus the 100,000 forfeited
  assert.deepEqual(plan.unpaid, ["M0"]);
  await g.close();
  assert.ok((await g.messages()).some(m => m === "M0 did not contribute. Their held tranche of TZS 100,000 was redirected to the pool."));
});

test("loan repayment: only cash that is recorded pays it off, and it goes into the pool", async () => {
  const g = await db.addGroup(["Amina", "Baraka", "Chiku"], { percent: 100 });
  await g.payAll();
  const loan = await g.lend("Baraka", 100000, 2); // 110,000 to pay back, 55,000 a cycle
  assert.equal(await g.pool(), 200000);
  assert.deepEqual([Number(loan.total_owed), Number(loan.installment), loan.status], [110000, 55000, "active"]);
  await g.close(); // Amina's turn
  assert.equal(await g.got("Amina"), 200000);
  assert.equal(Number((await g.loan()).total_repaid), 0, "paying a contribution no longer pays the loan");

  const repay = (n, who = g.admin) => who.rpc("record_loan_payment", { p_loan_id: loan.id, p_amount: n, p_mpesa_ref: "QWE123" });
  const saved = Number((await g.member("Baraka")).total_contributed);
  await repay(55000);
  assert.equal(await g.pool(), 55000);
  assert.equal(Number((await g.member("Baraka")).total_contributed), saved, "a repayment is not savings");
  assert.equal((await g.admin.run("select paid from slots where cycle_id = $1 and member_name = 'Baraka'", [(await g.cycle()).id]))[0].paid, 0);
  assert.equal((await g.messages()).at(-1), "Baraka repaid TZS 55,000 on their loan. TZS 55,000 remaining. Ref: QWE123");

  await assert.rejects(repay(60000), /Only TZS 55,000 is left on this loan/);
  await assert.rejects(repay(0), /above zero/); await assert.rejects(repay(-5), /above zero/);
  await assert.rejects(repay(1000, g.user("Baraka")), /Only the group admin/);
  await repay(55000);
  assert.equal((await g.loan()).status, "settled");
  await assert.rejects(repay(1), /not being repaid/);
  assert.equal(await verifyChain(await chainOf(g)), true);
});

test("Amina's example: 120,000 handed over is 100,000 contribution and 20,000 off the loan", async () => {
  const g = await db.addGroup(["Admin", "Amina", "Chiku"], { percent: 100, interest: 0 });
  await g.payAll(); await g.lend("Amina", 60000, 3); await g.close();
  await g.pay("Amina", 100000);
  await g.admin.rpc("record_loan_payment", { p_loan_id: (await g.loan()).id, p_amount: 20000 });
  assert.equal(await g.pool(), 120000);
  assert.equal(Number((await g.loan()).total_repaid), 20000);
  assert.equal(Number((await g.member("Amina")).total_contributed), 200000);
});

test("a recipient's remaining loan comes out of their payout and stays in the pool", async () => {
  const g = await db.addGroup(["Amina", "Baraka", "Chiku"], { percent: 100, interest: 0 });
  await g.payAll(); const loan = await g.lend("Baraka", 90000, 3); await g.close(); // Amina gets 210,000
  await g.admin.rpc("record_loan_payment", { p_loan_id: loan.id, p_amount: 30000 });
  await g.payAll();
  const plan = await g.plan();
  assert.deepEqual([plan.pool, plan.deduction, plan.net], [330000, 60000, 270000]);
  await g.close();
  assert.equal(await g.got("Baraka"), 270000);
  assert.equal(await g.pool(), 60000);
  assert.equal((await g.loan()).status, "settled");
  await g.payAll(); await g.close();
  assert.equal(await g.got("Chiku"), 360000); assert.equal(await g.pool(), 0);
  // The app's own sum agrees with the database's
  const rows = await g.admin.run("select group_id, type, amount from contributions where group_id = $1", [g.id]);
  assert.equal(poolBalance(rows.map(r => ({ ...r, amount: Number(r.amount) })), g.id), 0);
});

test("a loan can still be repaid between rounds", async () => {
  const g = await db.addGroup(["Amina", "Baraka"], { percent: 100, interest: 0 });
  await g.payAll(); await g.close(); await g.payAll(); await g.lend("Amina", 50000); await g.close();
  assert.equal((await g.group()).status, "round-complete");
  await g.admin.rpc("record_loan_payment", { p_loan_id: (await g.loan()).id, p_amount: 50000 });
  assert.equal(await g.pool(), 50000); assert.equal((await g.loan()).status, "settled");
});

test("loan limits", async () => {
  const g = await db.addGroup(["Amina", "Baraka", "Chiku"], { percent: 50, multiplier: 2 });
  const ask = (amount, over = {}) => g.user("Baraka").rpc("request_loan", { p_group_id: g.id, p_amount: amount, p_cycles: 1, p_reason: "stock", ...over });
  await assert.rejects(ask(1000), /Only TZS 0 of the pool is free/);
  await g.payAll();
  await assert.rejects(ask(250000), /Maximum loan is TZS 200,000/);
  await assert.rejects(ask(0), /valid amount/); await assert.rejects(ask(1000, { p_reason: " " }), /reason/); await assert.rejects(ask(1000, { p_cycles: 9 }), /between 1 and 6/);
  await ask(200000); await assert.rejects(ask(1000), /already have/);
  await assert.rejects(g.admin.rpc("disburse_loan", { p_loan_id: (await g.loan()).id }), /not waiting/);
  await assert.rejects(g.vote_("Baraka"), /about you/);
  await g.vote_("Amina"); await assert.rejects(g.vote_("Amina"), /already voted/);
  await g.vote_("Chiku"); assert.equal((await g.loan()).status, "approved");
  await g.close(); // 150,000 paid, 150,000 held
  await assert.rejects(g.admin.rpc("disburse_loan", { p_loan_id: (await g.loan()).id }), /Only TZS 0 of the pool is free to lend right now/);
  assert.equal((await g.loan()).status, "approved");
});

test("payments: partial, too much, and not twice", async () => {
  const g = await db.addGroup(["Amina", "Baraka"]);
  await g.pay("Baraka", 40000); assert.equal((await g.member("Baraka")).total_contributed, 40000);
  await assert.rejects(g.pay("Baraka", 60001), /exceeds/); await assert.rejects(g.pay("Baraka", -1), /above zero/);
  await g.pay("Baraka", 60000); await assert.rejects(g.pay("Baraka", 1), /exceeds/);
  assert.equal(await g.pool(), 100000);
  await g.pay("Amina"); assert.equal((await g.messages()).at(-1), "All members have fully contributed this cycle.");
});

test("closing is all or nothing", async () => {
  const g = await db.addGroup(["Amina", "Baraka"], { percent: 50 }); await g.payAll();
  const before = await db.rows("select (select count(*) from tranches where group_id = $1) t, (select count(*) from messages where group_id = $1) m, (select count(*) from contributions where group_id = $1) c", [g.id]);
  await db.pg.exec("create function boom() returns trigger language plpgsql as $$ begin if new.status = 'closed' then raise exception 'power cut'; end if; return new; end $$; create trigger boom before update on cycles for each row execute function boom()");
  await assert.rejects(g.close(), /power cut/);
  await db.pg.exec("drop function boom() cascade");
  assert.deepEqual(await db.rows("select (select count(*) from tranches where group_id = $1) t, (select count(*) from messages where group_id = $1) m, (select count(*) from contributions where group_id = $1) c", [g.id]), before);
  const id = (await g.cycle()).id; await g.close();
  await assert.rejects(g.admin.rpc("close_cycle", { p_cycle_id: id }), /already closed/);
});

test("weekly and month-end cycles", async () => {
  const g = await db.addGroup(["Amina"], { schedule: "weekly" }); const c = await g.cycle();
  assert.equal(Math.round((c.end_date - c.start_date) / 86400000), 7);
  assert.equal((await db.rows("select ('2026-01-31 12:00+00'::timestamptz + interval '1 month')::date::text d"))[0].d, "2026-02-28");
});

test("a payment reference used twice is recorded, and the group is told", async () => {
  const g = await db.addGroup(["Amina", "Baraka"], { amount: 10000 });
  const pay = (name, n, ref) => g.admin.rpc("record_payment", { p_member_id: g.members[name], p_amount: n, p_mpesa_ref: ref });
  const last = async like => (await g.messages()).filter(m => m.includes(like)).at(-1);
  await pay("Amina", 5000, "RFG7X2K9AB");
  assert.match(await last("Amina paid"), /Ref: RFG7X2K9AB$/);
  await pay("Amina", 5000, " rfg7 x2k9ab ");
  assert.match(await last("Amina paid"), /Ref: rfg7 x2k9ab\. This reference was already used for Amina's TZS 5,000 on \d\d \w{3} \d{4}\.$/);
  await pay("Baraka", 4000, "OTHER1"); assert.match(await last("Baraka paid"), /Ref: OTHER1$/);
  await pay("Baraka", 3000, ""); await pay("Baraka", 3000, "");
  assert.doesNotMatch(await last("Baraka paid"), /reference/);
  assert.equal(await g.pool(), 20000);
  // A loan repayment sent together with a contribution, and the same reference in another group
  const h = await db.addGroup(["Amina", "Baraka", "Chiku"], { amount: 10000 });
  await h.payAll();
  const loan = await h.lend("Baraka", 5000);
  await h.admin.rpc("record_loan_payment", { p_loan_id: loan.id, p_amount: 1000, p_mpesa_ref: "RFG7X2K9AB" });
  assert.match((await h.messages()).at(-1), /remaining\. Ref: RFG7X2K9AB$/);
  await h.admin.rpc("record_loan_payment", { p_loan_id: loan.id, p_amount: 1000, p_mpesa_ref: "RFG7X2K9AB" });
  assert.match((await h.messages()).at(-1), /already used for Baraka's TZS 1,000 on/);
  assert.equal(await verifyChain(await chainOf(g)), true); assert.equal(await verifyChain(await chainOf(h)), true);
  assert.match((await chainOf(g)).filter(a => a.description.includes("Amina")).at(-1).description, /already used for Amina's TZS 5,000/);
});
