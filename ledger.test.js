import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { poolBalance, availablePool, upcomingRecipients, calcTotal, calcInstallment, verifyChain } from "./ledger.js";

const G = "g1";

test("pool: contributions and loan repayments go in, payouts and loans go out, deductions never moved", () => {
  const rows = [["contribution", 300], ["loan-disbursement", 100], ["loan-repayment", 40], ["payout", 50], ["tranche-release", 20], ["loan-deduction", 60]]
    .map(([type, amount]) => ({ group_id: G, type, amount }));
  assert.equal(poolBalance([...rows, { group_id: "other", type: "contribution", amount: 999 }], G), 170);
});

test("held money can't be lent, and an overdrawn pool has nothing available", () => {
  assert.equal(availablePool(300, [{ status: "held", amount: 200 }, { status: "released", amount: 50 }]), 100);
  assert.equal(availablePool(100, [{ status: "held", amount: 200 }]), 0);
});

test("the line skips the current recipient, members already paid, and removed members", () => {
  const members = ["a", "b", "c", "d", "e"].map(id => ({ id, status: id === "d" ? "removed" : "active" }));
  assert.deepEqual(upcomingRecipients(["a", "b", "c", "d", "e"], ["a"], "b", members), ["c", "e"]);
});

test("loan terms", () => {
  assert.equal(calcTotal(1500000, 5), 1575000);
  assert.equal(calcTotal(20000, 10), 22000);
  assert.equal(calcInstallment(22000, 3), 7334);
});

test("audit chain: verifies rows as the database returns them, and catches changes", async () => {
  // How entries already in the database were hashed: insertion order, with `prev` on the end.
  const entry = (e, prev) => { const row = { ...e, prev_hash: prev }; return { ...row, hash: createHash("sha256").update(JSON.stringify({ ...row, prev })).digest("hex") }; };
  const by = { user_id: "u", user_name: "Amina", group_id: G };
  const first = entry({ action: "GROUP_CREATED", data: { groupId: G }, ...by, description: "created" }, "GENESIS");
  const second = entry({ action: "CONTRIBUTION", data: { amount: 5, mpesaRef: "", partial: true, totalPaid: 5 }, ...by, description: "paid" }, first.hash);
  const third = entry({ action: "CYCLE_CLOSED", data: { cycleId: "c", pool: 9, payout: 3 }, ...by, description: "closed" }, second.hash);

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
