// Rules kept free of React and Supabase so they can be tested (npm test).

const sum = (rows, f) => rows.reduce((s, r) => s + f(r), 0);

// Money moves in the database, in supabase/migrations. These rules only decide what the screens show.

// A loan-deduction is in neither list: it was kept back from a payout and never left the pool.
export const INFLOWS = ["contribution", "loan-repayment"];
const OUTFLOWS = ["payout", "tranche-release", "loan-disbursement"];

export const calcTotal = (amt, rate) => Math.round(amt * (100 + rate) / 100);
export const calcInstallment = (total, cycles) => Math.ceil(total / cycles);

export function poolBalance(contributions, groupId) {
  const mine = contributions.filter(c => c.group_id === groupId);
  return sum(mine.filter(c => INFLOWS.includes(c.type)), c => c.amount) - sum(mine.filter(c => OUTFLOWS.includes(c.type)), c => c.amount);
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

// ── Audit hash chain ─────────────────────────────────────────────────────────
// The database adds columns and may reorder the keys inside `data`, so hashing always
// rebuilds the entry in the order it was first written. Changing any order below
// would make existing entries fail verification. Actions not listed use alphabetical order.
// Entries are written by private.audit in the database.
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

function hashEntry(e, prev) {
  return sha256(JSON.stringify({
    action: e.action, data: orderData(e.action, e.data), user_id: e.user_id, user_name: e.user_name,
    group_id: e.group_id, description: e.description, prev_hash: prev, prev,
  }));
}

export async function verifyChain(log) {
  let prev = "GENESIS";
  for (const row of log || []) {
    if (row.prev_hash !== prev || await hashEntry(row, prev) !== row.hash) return false;
    prev = row.hash;
  }
  return true;
}
