// Runs a real edge function against the test database, with stand-ins for what surrounds it.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

export function loadFunction(name, { db, setPassword, sendEmail }) {
  const source = readFileSync(new URL(`../functions/${name}/index.ts`, import.meta.url), "utf8").replace(/^import .*$/m, "");
  const server = db.as(null, "service_role");
  const createClient = () => ({
    rpc: (fn, args) => server.rpc(fn, args).then(data => ({ data, error: null }), error => ({ data: null, error })),
    auth: { admin: { updateUserById: async (id, { password }) => { await setPassword(id, password); return { error: null }; } } },
  });
  let handler;
  const Deno = { serve: f => { handler = f; }, env: { get: key => key } };
  const fetch = async (url, { body }) => new Response("{}", { status: await sendEmail(JSON.parse(body)) === false ? 401 : 201 });
  new Function("createClient", "Deno", "fetch", stripTypeScriptTypes(source))(createClient, Deno, fetch);
  return async body => {
    const res = await handler(new Request("http://localhost/", { method: "POST", body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
}
