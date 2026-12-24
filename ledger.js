// Money and audit rules, kept free of React and Supabase so they can be tested (npm test).

const sum = (rows, f) => rows.reduce((s, r) => s + f(r), 0);
const OUTFLOWS = ["payout", "tranche-release", "loan-disbursement"];

export const calcTotal = (amt, rate) => Math.round(amt * (1 + rate / 100));
export const calcInstallment = (total, cycles) => Math.ceil(total / cycles);
export const trancheCount = percent => (percent === 100 ? 1 : percent === 50 ? 2 : 4);

export function calcCycleEndDate(startDate, schedule) {
  const d = new Date(startDate);
  if (schedule === "weekly") { d.setDate(d.getDate() + 7); return d.toISOString(); }
  const day = d.getDate();
  d.setMonth(d.getMonth() + 1);
  if (d.getDate() !== day) d.setDate(0); // 31 Jan + 1 month is the end of February, not 3 March
  return d.toISOString();
}

export function poolBalance(contributions, groupId) {
  const mine = contributions.filter(c => c.group_id === groupId);
  return sum(mine.filter(c => c.type === "contribution"), c => c.amount) - sum(mine.filter(c => OUTFLOWS.includes(c.type)), c => c.amount);
}

// Held tranches are still in the pool but already belong to earlier recipients.
export const heldTotal = tranches => sum(tranches.filter(t => t.status === "held"), t => t.amount);
export const availablePool = (pool, tranches) => Math.max(0, pool - heldTotal(tranches));

// Queue members who have not had their turn this round, in order.
// `served` holds the recipient ids of this round's closed cycles.
export function upcomingRecipients(queue, served, currentId, members) {
  const inGroup = new Set(members.filter(m => m.status !== "removed").map(m => m.id));
  return (queue || []).filter(id => id !== currentId && !served.includes(id) && inGroup.has(id));
}

// Works out everything that closing a cycle does, without changing anything.
export function planCycleClose({ group, cycle, members, slots, contributions, tranches, loans, served }) {
  const upcoming = upcomingRecipients(group.recipient_queue, served, cycle.recipient_id, members);
  const isLast = upcoming.length === 0;
  const lastCycle = cycle.number + upcoming.length;
  const paidThisCycle = id => slots.some(s => s.member_id === id && s.status === "paid");

  // Earlier recipients' tranches: released when due, forfeited if the member did not pay.
  const held = tranches.filter(t => t.status === "held");
  const due = held.filter(t => t.release_cycle === cycle.number);
  const forfeited = due.filter(t => !t.is_last && !paidThisCycle(t.member_id));
  const released = (isLast ? held : due).filter(t => !forfeited.includes(t));

  // The payout is what is left once every tranche still owed is set aside.
  const pool = poolBalance(contributions, group.id);
  const owed = sum(held, t => t.amount) - sum(forfeited, t => t.amount);
  const recipient = members.find(m => m.id === cycle.recipient_id && m.status !== "removed") || null;
  const payable = recipient ? Math.max(0, pool - owed) : 0;

  // An outstanding loan is taken out of the recipient's payout and stays in the pool.
  const active = loans.filter(l => l.status === "active");
  const ownLoan = recipient && active.find(l => l.member_id === recipient.id);
  const deduction = ownLoan ? Math.min(ownLoan.total_owed - ownLoan.total_repaid, payable) : 0;
  const net = payable - deduction;

  const repay = (loan, amount) => {
    const total_repaid = loan.total_repaid + amount;
    return { loan, amount, total_repaid, settled: total_repaid >= loan.total_owed, remaining: Math.max(0, loan.total_owed - total_repaid) };
  };
  const repayments = active
    .filter(l => l !== ownLoan && paidThisCycle(l.member_id))
    .map(l => repay(l, Math.min(l.installment, l.total_owed - l.total_repaid)));

  // The final cycle has no later cycle to hold money for, so it pays out in full.
  const count = isLast ? 1 : trancheCount(group.payout_percent);
  const part = Math.floor(net / count);
  const payout = net <= 0 ? [] : Array.from({ length: count }, (_, i) => {
    const is_last = i === count - 1;
    return { number: i + 1, total_tranches: count, amount: is_last ? net - part * (count - 1) : part, is_last, release_cycle: is_last ? lastCycle : cycle.number + i };
  });

  const received = {};
  for (const t of released) received[t.member_id] = (received[t.member_id] || 0) + t.amount;
  if (payout.length) received[recipient.id] = (received[recipient.id] || 0) + payout[0].amount;

  return {
    isLast, pool, recipient, net, deduction, payout, released, forfeited, repayments, received,
    ownRepayment: deduction > 0 ? repay(ownLoan, deduction) : null,
    nextRecipientId: upcoming[0] || null,
    nextQueue: [...upcoming, ...(group.recipient_queue || []).filter(id => !upcoming.includes(id))],
  };
}

// A vote passes with a majority of the whole group. The member it concerns cannot vote,
// so in very small groups the votes needed are capped at the number of people who can.
export function voteOutcome(choices, activeMembers, subjectId) {
  const voters = activeMembers.filter(m => m.id !== subjectId);
  const needed = Math.min(Math.floor(activeMembers.length / 2) + 1, voters.length);
  const yeas = choices.filter(c => c.choice === "yea").length;
  const remaining = voters.length - choices.length;
  if (needed > 0 && yeas >= needed) return "passed";
  return yeas + remaining < needed ? "failed" : "open";
}

// ── Audit hash chain ─────────────────────────────────────────────────────────
// The database adds columns and may reorder the keys inside `data`, so hashing always
// rebuilds the entry in the order it was first written. Changing any order below
// would make existing entries fail verification.
const DATA_KEYS = {
  GROUP_CREATED: ["groupId"],
  CONTRIBUTION: ["amount", "mpesaRef", "partial", "totalPaid"],
  MEMBER_ADDED: ["memberId"],
  CYCLE_CLOSED: ["cycleId", "pool", "payout"],
  ROUND_STARTED: ["round", "queue"],
  REMOVAL_VOTE_CREATED: ["memberId"],
  MEMBER_REMOVED: ["memberId", "forfeitedTotal"],
  LOAN_REQUESTED: ["loanId", "amount"],
  LOAN_VOTE_PASSED: ["loanId", "amount"],
  LOAN_DISBURSED: ["loanId", "amount"],
  VOTE_CAST: ["voteId", "choice"],
};

function orderData(action, data) {
  if (!data || typeof data !== "object") return data;
  const known = (DATA_KEYS[action] || []).filter(k => k in data);
  const rest = Object.keys(data).filter(k => !known.includes(k)).sort();
  return Object.fromEntries([...known, ...rest].map(k => [k, data[k]]));
}

async function sha256(msg) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

export function hashEntry(e, prev) {
  return sha256(JSON.stringify({
    action: e.action, data: orderData(e.action, e.data), user_id: e.user_id, user_name: e.user_name,
    group_id: e.group_id, description: e.description, prev_hash: prev, prev,
  }));
}

export async function buildEntry(action, data, prevHash, userId, userName, groupId, description) {
  const e = { action, data, user_id: userId, user_name: userName, group_id: groupId, description, prev_hash: prevHash };
  e.hash = await hashEntry(e, prevHash);
  return e;
}

export async function verifyChain(log) {
  let prev = "GENESIS";
  for (const row of log || []) {
    if (row.prev_hash !== prev || await hashEntry(row, prev) !== row.hash) return false;
    prev = row.hash;
  }
  return true;
}
