import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planCycleClose, poolBalance, heldTotal, availablePool, voteOutcome, calcCycleEndDate, buildEntry, verifyChain } from "./ledger.js";

const G = "g1";
const sum = (rows, f) => rows.reduce((s, r) => s + f(r), 0);

// Plays a round by applying each plan the way the app does.
function newRound(n, { percent = 25, amount = 100000 } = {}) {
  const members = Array.from({ length: n }, (_, i) => ({ id: "m" + i, name: "M" + i, status: "active" }));
  return {
    group: { id: G, payout_percent: percent, contribution_amount: amount, recipient_queue: members.map(m => m.id) },
    members, contributions: [], tranches: [], loans: [], served: [], cycle: { number: 1, recipient_id: "m0" }, slots: [],
  };
}
function playCycle(s, paid = () => true) {
  s.slots = s.members.filter(m => m.status !== "removed").map(m => ({ member_id: m.id, status: paid(m) ? "paid" : "pending" }));
  for (const x of s.slots) if (x.status === "paid") s.contributions.push({ group_id: G, member_id: x.member_id, type: "contribution", amount: s.group.contribution_amount });
  const plan = planCycleClose(s);
  const out = (member_id, type, amount) => s.contributions.push({ group_id: G, member_id, type, amount });
  for (const t of plan.forfeited) t.status = "forfeited";
  for (const t of plan.released) { t.status = "released"; out(t.member_id, "tranche-release", t.amount); }
  for (const p of plan.payout) {
    s.tranches.push({ ...p, member_id: plan.recipient.id, status: p.number === 1 ? "released" : "held" });
    if (p.number === 1) out(plan.recipient.id, "payout", p.amount);
  }
  for (const r of [plan.ownRepayment, ...plan.repayments].filter(Boolean)) Object.assign(r.loan, { total_repaid: r.total_repaid, status: r.settled ? "settled" : "active" });
  s.served.push(s.cycle.recipient_id);
  s.group.recipient_queue = plan.nextQueue;
  s.cycle = { number: s.cycle.number + 1, recipient_id: plan.nextRecipientId };
  return plan;
}
const received = (s, id) => sum(s.contributions.filter(c => c.member_id === id && ["payout", "tranche-release"].includes(c.type)), c => c.amount);

for (const percent of [25, 50, 100]) for (const n of [1, 2, 3, 4, 7, 12]) {
  test(`full round, ${n} members at ${percent}%: everyone gets the same and the pool ends at zero`, () => {
    const s = newRound(n, { percent, amount: 33333 });
    let plan;
    for (let i = 0; i < n; i++) {
      plan = playCycle(s);
      assert.ok(poolBalance(s.contributions, G) >= heldTotal(s.tranches), "held money is covered by the pool");
    }
    assert.ok(plan.isLast);
    for (const m of s.members) assert.equal(received(s, m.id), 33333 * n);
    assert.equal(poolBalance(s.contributions, G), 0);
    assert.equal(heldTotal(s.tranches), 0);
  });
}

test("missed payments: the pool never owes more than it has, and pays out completely", () => {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let run = 0; run < 300; run++) {
    const n = 2 + Math.floor(random() * 9);
    const s = newRound(n, { percent: [25, 50, 100][run % 3], amount: 1000 + Math.floor(random() * 90000) });
    for (let i = 0; i < n; i++) {
      playCycle(s, () => random() > 0.25);
      assert.ok(poolBalance(s.contributions, G) >= heldTotal(s.tranches));
    }
    assert.equal(poolBalance(s.contributions, G), 0);
    assert.deepEqual([...s.served].sort(), s.members.map(m => m.id).sort());
  }
});

test("a tranche is forfeited when its owner misses a payment, and goes to the next recipient", () => {
  const s = newRound(4);
  playCycle(s);
  const plan = playCycle(s, m => m.id !== "m0");
  assert.deepEqual(plan.forfeited.map(t => t.amount), [100000]);
  assert.equal(plan.net, 400000); // 300,000 paid in plus the 100,000 forfeited
});

test("a member who joins mid-round goes ahead of those already paid", () => {
  const s = newRound(3, { percent: 100 });
  playCycle(s);
  s.members.push({ id: "new", name: "New", status: "active" });
  s.group.recipient_queue.push("new");
  for (let i = 0; i < 3; i++) playCycle(s);
  assert.deepEqual(s.served, ["m0", "m1", "m2", "new"]);
});

test("removing a member who was already paid does not cost anyone else their turn", () => {
  const s = newRound(4, { percent: 100 });
  playCycle(s);
  s.members[0].status = "removed";
  s.group.recipient_queue = s.group.recipient_queue.filter(id => id !== "m0");
  assert.equal(playCycle(s).isLast, false);
  assert.equal(playCycle(s).isLast, false);
  assert.equal(playCycle(s).isLast, true);
  assert.deepEqual(s.served, ["m0", "m1", "m2", "m3"]);
});

test("a removed member is never paid", () => {
  const s = newRound(2);
  s.members[0].status = "removed";
  const plan = playCycle(s);
  assert.equal(plan.recipient, null);
  assert.deepEqual(plan.payout, []);
});

test("a recipient's loan comes out of the payout and stays in the pool", () => {
  const s = newRound(3, { percent: 100 });
  s.loans = [{ member_id: "m0", status: "active", total_owed: 55000, total_repaid: 5000, installment: 27500 }];
  const plan = playCycle(s);
  assert.equal(plan.deduction, 50000);
  assert.equal(plan.net, 250000);
  assert.equal(s.loans[0].status, "settled");
  assert.equal(poolBalance(s.contributions, G), 50000);
});

test("held money can't be lent, and an overdrawn pool has nothing available", () => {
  assert.equal(availablePool(300, [{ status: "held", amount: 200 }, { status: "released", amount: 50 }]), 100);
  assert.equal(availablePool(100, [{ status: "held", amount: 200 }]), 0);
});

test("votes: majority of the group, always decidable without the member concerned", () => {
  const group = n => Array.from({ length: n }, (_, i) => ({ id: "m" + i }));
  const votes = (y, n) => [...Array(y).fill({ choice: "yea" }), ...Array(n).fill({ choice: "nay" })];
  assert.equal(voteOutcome(votes(1, 0), group(2), "m0"), "passed");
  assert.equal(voteOutcome(votes(0, 1), group(2), "m0"), "failed");
  assert.equal(voteOutcome(votes(1, 1), group(3), "m0"), "failed");
  assert.equal(voteOutcome(votes(2, 0), group(4), "m0"), "open"); // still 3 of 4
  assert.equal(voteOutcome(votes(3, 0), group(4), "m0"), "passed");
  assert.equal(voteOutcome([], group(1), "m0"), "open");
});

test("monthly cycles end inside the next month", () => {
  const day = iso => { const d = new Date(iso); return [d.getMonth() + 1, d.getDate()]; };
  assert.deepEqual(day(calcCycleEndDate(new Date(2026, 0, 31, 12), "monthly")), [2, 28]);
  assert.deepEqual(day(calcCycleEndDate(new Date(2026, 0, 15, 12), "monthly")), [2, 15]);
  assert.deepEqual(day(calcCycleEndDate(new Date(2026, 0, 29, 12), "weekly")), [2, 5]);
});

test("audit chain: verifies rows as the database returns them, and catches changes", async () => {
  // How entries already in the database were hashed: insertion order, with `prev` on the end.
  const original = (e, prev) => createHash("sha256").update(JSON.stringify({ ...e, prev })).digest("hex");
  const first = { action: "GROUP_CREATED", data: { groupId: G }, user_id: "u", user_name: "Amina", group_id: G, description: "created", prev_hash: "GENESIS" };
  first.hash = original(first, "GENESIS");
  const second = { action: "CONTRIBUTION", data: { amount: 5, mpesaRef: "", partial: true, totalPaid: 5 }, user_id: "u", user_name: "Amina", group_id: G, description: "paid", prev_hash: first.hash };
  second.hash = original(second, first.hash);
  const third = await buildEntry("CYCLE_CLOSED", { cycleId: "c", pool: 9, payout: 3 }, second.hash, "u", "Amina", G, "closed");

  // jsonb returns keys shortest first, and rows carry extra columns.
  const stored = [first, second, third].map((e, i) => ({
    id: i, created_at: "2026-01-0" + (i + 1), ...e,
    data: Object.fromEntries(Object.entries(e.data).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1))),
  }));
  assert.equal(await verifyChain(stored), true);
  assert.equal(await verifyChain([]), true);
  assert.equal(await verifyChain([stored[0], { ...stored[1], data: { ...stored[1].data, amount: 6 } }, stored[2]]), false);
  assert.equal(await verifyChain([stored[0], stored[2]]), false);
  assert.equal(await verifyChain([stored[0], { ...stored[1], user_name: "Someone else" }, stored[2]]), false);
});
