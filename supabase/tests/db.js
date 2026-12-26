// Runs the real migrations in a throwaway Postgres, with the live database's rules underneath.
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const dir = new URL("..", import.meta.url);
const read = path => readFileSync(new URL(path, dir), "utf8");

// `upTo` stops after the migration whose name contains it
export async function makeDb({ upTo = "" } = {}) {
  const pg = new PGlite();
  await pg.exec(read("tests/baseline.sql"));
  for (const file of readdirSync(new URL("migrations", dir)).sort()) {
    await pg.exec(read("migrations/" + file));
    if (upTo && file.includes(upTo)) break;
  }

  const rows = async (sql, params) => (await pg.query(sql, params)).rows;
  // Runs SQL the way the API does: as `role`, with this user's id in the token
  const as = (uid, role = "authenticated") => {
    const run = (sql, params) => pg.transaction(async tx => {
      await tx.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(uid ? { sub: uid } : {})]);
      await tx.exec("set local role " + role);
      return (await tx.query(sql, params)).rows;
    });
    const rpc = async (fn, args = {}) => {
      const names = Object.keys(args);
      const found = await run(`select ${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) as r`, Object.values(args));
      return found[0]?.r;
    };
    return { run, rpc };
  };

  let people = 0;
  const addUser = async (name, { verified = true } = {}) => {
    const phone = "2557" + String(10000000 + people++);
    const [{ id }] = await rows("insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id", [phone + "@glassbox.app", { name }]);
    await as(id).rpc("ensure_profile");
    if (verified) { await rows("update profiles set email = 'x@example.com' where id = $1", [id]); await rows("update profiles set email_verified = true where id = $1", [id]); }
    return { id, name, phone, ...as(id) };
  };

  // A group in cycle 1 with everyone already active and due to pay
  const addGroup = async (names, { percent = 25, amount = 100000, interest = 10, multiplier = 2, schedule = "monthly" } = {}) => {
    const users = []; for (const n of names) users.push(await addUser(n));
    const admin = users[0];
    const id = await admin.rpc("create_group", { p_name: "Test Circle", p_description: "", p_contribution_amount: amount, p_payout_schedule: schedule, p_payout_percent: percent, p_interest_rate: interest, p_max_loan_multiplier: multiplier });
    for (const u of users.slice(1)) await admin.rpc("add_member", { p_group_id: id, p_phone: u.phone });
    await rows("update members set status = 'active' where group_id = $1", [id]);
    await rows("insert into slots (group_id, cycle_id, member_id, member_name, expected) select m.group_id, c.id, m.id, m.name, $2 from members m join cycles c on c.group_id = m.group_id where m.group_id = $1 and m.user_id <> $3", [id, amount, admin.id]);
    const members = {};
    for (const m of await rows("select id, name from members where group_id = $1", [id])) members[m.name] = m.id;
    const one = async (sql, ...p) => (await rows(sql, [id, ...p]))[0];
    const g = {
      id, users, admin, members,
      user: name => users.find(u => u.name === name),
      group: () => one("select * from groups where id = $1"),
      cycle: () => one("select * from cycles where group_id = $1 and status = 'open'"),
      loan: () => one("select * from loans where group_id = $1 order by requested_at desc limit 1"),
      vote: () => one("select * from votes where group_id = $1 order by created_at desc limit 1"),
      member: name => one("select * from members where group_id = $1 and name = $2", name),
      pool: async () => Number((await one("select private.pool($1) as n")).n),
      held: async () => Number((await one("select private.held($1) as n")).n),
      got: async name => Number((await one("select coalesce(sum(c.amount), 0) as n from contributions c join members m on m.id = c.member_id where c.group_id = $1 and m.name = $2 and c.type in ('payout', 'tranche-release')", name)).n),
      messages: async () => (await rows("select text from messages where group_id = $1 order by created_at", [id])).map(m => m.text),
      pay: (name, n = amount) => admin.rpc("record_payment", { p_member_id: members[name], p_amount: n }),
      payAll: async (skip = () => false) => {
        for (const s of await rows("select s.member_id, s.member_name, s.expected - s.paid as due from slots s join cycles c on c.id = s.cycle_id where s.group_id = $1 and c.status = 'open' and s.status = 'pending'", [id]))
          if (!skip(s.member_name)) await admin.rpc("record_payment", { p_member_id: s.member_id, p_amount: s.due });
      },
      plan: async () => admin.rpc("close_cycle_plan", { p_cycle_id: (await g.cycle()).id }),
      close: async () => admin.rpc("close_cycle", { p_cycle_id: (await g.cycle()).id }),
      turns: async () => (await rows("select recipient_name from cycles where group_id = $1 order by created_at", [id])).map(c => c.recipient_name),
      vote_: async (name, choice = "yea") => g.user(name).rpc("cast_vote", { p_vote_id: (await g.vote()).id, p_choice: choice }),
      // A loan that has been voted through and paid out
      lend: async (name, amount, cycles = 1) => {
        await g.user(name).rpc("request_loan", { p_group_id: id, p_amount: amount, p_cycles: cycles, p_reason: "stock" });
        for (const u of users) if (u.name !== name && (await g.loan()).status === "voting") await g.vote_(u.name);
        await admin.rpc("disburse_loan", { p_loan_id: (await g.loan()).id });
        return g.loan();
      },
    };
    return g;
  };
  return { pg, rows, as, addUser, addGroup };
}
