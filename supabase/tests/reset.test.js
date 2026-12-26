import test from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./db.js";
import { loadFunction } from "./function.js";

const db = await makeDb();
const sent = [], passwords = {};
let brevoWorks = true;
const reset = loadFunction("reset-pin", {
  db, setPassword: (id, password) => { passwords[id] = password; },
  sendEmail: mail => { if (!brevoWorks) return false; sent.push({ to: mail.to[0].email, code: mail.htmlContent.match(/>(\d{6})</)[1] }); },
});
const later = (user, time) => db.rows("update private.pin_resets set sent_at = sent_at - $2::interval, day_started = day_started - $2::interval where user_id = $1", [user.id, time]);
const wrong = code => code === "100000" ? "100001" : "100000";

test("a code goes to the confirmed email and sets the new PIN once", async () => {
  const u = await db.addUser("Amina");
  assert.deepEqual(await reset({ phone: "0" + u.phone.slice(3) }), { status: 200, body: { success: true } });
  const { to, code } = sent.at(-1); assert.equal(to, "x@example.com");
  assert.match((await reset({ phone: u.phone, code: wrong(code), pin: "5678" })).body.error, /Incorrect code/);
  assert.equal(passwords[u.id], undefined);
  assert.equal((await reset({ phone: u.phone, code, pin: "56789" })).status, 400);
  assert.equal((await reset({ phone: "+" + u.phone, code: ` ${code} `, pin: "5678" })).status, 200);
  assert.equal(passwords[u.id], "56785678");
  assert.equal((await reset({ phone: u.phone, code, pin: "1111" })).status, 400);
  assert.equal(passwords[u.id], "56785678");
});

test("the answer is the same for a number with no account or no confirmed email, and nothing is sent", async () => {
  const u = await db.addUser("Baraka", { verified: false }), before = sent.length;
  await db.rows("update profiles set email = 'typo@example.com' where id = $1", [u.id]);
  for (const phone of [u.phone, "0799999999"]) assert.deepEqual(await reset({ phone }), { status: 200, body: { success: true } });
  assert.equal(sent.length, before);
  assert.equal((await reset({ phone: u.phone, code: "123456", pin: "5678" })).status, 400);
  for (const body of [{}, { phone: 7 }, { phone: "x" }, { phone: u.phone, code: 123456, pin: "5678" }]) assert.equal((await reset(body)).status, 400);
});

test("codes can't be guessed: five tries each, one a minute, five a day, ten minutes long", async () => {
  const u = await db.addUser("Chiku"), start = sent.length;
  await reset({ phone: u.phone }); await reset({ phone: u.phone });
  assert.equal(sent.length, start + 1, "one a minute");
  const { code } = sent.at(-1);
  for (let i = 0; i < 5; i++) await reset({ phone: u.phone, code: wrong(code), pin: "5678" });
  assert.match((await reset({ phone: u.phone, code, pin: "5678" })).body.error, /no longer works/);
  await later(u, "2 minutes"); await reset({ phone: u.phone });
  await later(u, "11 minutes");
  assert.match((await reset({ phone: u.phone, code: sent.at(-1).code, pin: "5678" })).body.error, /no longer works/);
  for (let i = 0; i < 6; i++) { await reset({ phone: u.phone }); await later(u, "2 minutes"); }
  assert.equal(sent.length, start + 5, "five a day");
  await later(u, "1 day"); await reset({ phone: u.phone });
  assert.equal(sent.length, start + 6, "and more the next day");
  assert.equal(passwords[u.id], undefined);
});

test("a changed email has to be confirmed again before it can reset anything", async () => {
  const u = await db.addUser("Daudi"), before = sent.length;
  await db.rows("update profiles set email = 'thief@example.com', email_verified = true where id = $1", [u.id]);
  await reset({ phone: u.phone }); assert.equal(sent.length, before);
  await db.rows("update profiles set email_otp = '123456', email_otp_expires_at = now() + interval '1 minute' where id = $1", [u.id]);
  assert.equal(await u.rpc("verify_email", { p_code: "123456" }), "verified");
  await reset({ phone: u.phone }); assert.equal(sent.at(-1).to, "thief@example.com");
});

test("nobody can reach the codes or skip the email", async () => {
  const u = await db.addUser("Esther");
  for (const who of [u, db.as(null, "anon")]) {
    await assert.rejects(who.rpc("start_pin_reset", { p_phone: u.phone, p_code: "123456" }), /permission denied/);
    await assert.rejects(who.rpc("use_pin_reset", { p_phone: u.phone, p_code: "123456" }), /permission denied/);
    await assert.rejects(who.run("select * from private.pin_resets"), /permission denied/);
  }
});

test("a failed email says so", async () => {
  const u = await db.addUser("Farida"); brevoWorks = false;
  assert.deepEqual(await reset({ phone: u.phone }), { status: 502, body: { error: "The email could not be sent. Try again later." } });
  brevoWorks = true;
});
