// Test-only stand-in for the subset of PostgREST that supabase-js uses in the
// Magic MCP code paths. Translates REST calls to SQL run through psql against
// the THROWAWAY local test database. Never used outside this e2e check.
import http from "node:http";
import { execFile } from "node:child_process";

const DB = process.env.MAGIC_TEST_DB_URL;
const PORT = Number(process.env.FAKE_PORT ?? 54321);

const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
const ident = (s) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`bad identifier ${s}`);
  return `"${s}"`;
};

function psql(sql) {
  return new Promise((resolve, reject) => {
    execFile("psql", [DB, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", sql], { maxBuffer: 1 << 24 }, (err, out, errOut) => {
      if (err) reject(new Error((errOut || err.message).trim()));
      else resolve(out.trim());
    });
  });
}

// many-to-one embeds used by the app: base table → (embedded table, fk column)
const EMBEDS = { magic_mcp_tokens: { magic_mcp_grants: "grant_id" } };

function splitTop(s) {
  const out = [];
  let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function selectList(table, select, alias = "b") {
  const exists = [];
  const cols = splitTop(select || "*").map((c) => {
    const m = /^([a-z_]+)(!inner)?\((.*)\)$/.exec(c);
    if (m) {
      const fk = EMBEDS[table]?.[m[1]];
      if (!fk) throw new Error(`unsupported embed ${m[1]} on ${table}`);
      const inner = splitTop(m[3]).map((x) => `e.${ident(x)}`).join(", ");
      if (m[2]) exists.push(`exists (select 1 from public.${ident(m[1])} e where e.id = ${alias}.${ident(fk)})`);
      return `(select row_to_json(x) from (select ${inner} from public.${ident(m[1])} e where e.id = ${alias}.${ident(fk)}) x) as ${ident(m[1])}`;
    }
    return c === "*" ? `${alias}.*` : `${alias}.${ident(c)}`;
  });
  return { cols: cols.join(", "), exists };
}

function cond(k, v, alias) {
    const i = v.indexOf(".");
    const op = v.slice(0, i), val = v.slice(i + 1);
    const col = `${alias}.${ident(k)}`;
    switch (op) {
      case "eq": return `${col} = ${q(val)}`;
      case "neq": return `${col} <> ${q(val)}`;
      case "gt": return `${col} > ${q(val)}`;
      case "lt": return `${col} < ${q(val)}`;
      case "in": return `${col}::text in (${val.replace(/^\(|\)$/g, "").split(",").map((x) => q(x.replace(/^"|"$/g, ""))).join(", ")})`;
      case "ilike": return `${col} ilike ${q(val.replace(/\*/g, "%"))}`;
      case "is": if (val === "null") return `${col} is null`; throw new Error(`unsupported is.${val}`);
      default: throw new Error(`unsupported filter op ${op}`);
    }
}

function filters(params, alias = "b") {
  const where = [];
  for (const [k, v] of params) {
    if (["select", "order", "limit", "on_conflict", "columns"].includes(k)) continue;
    if (k === "or") {
      const parts = splitTop(v.replace(/^\(|\)$/g, "")).map((p) => { const d = p.indexOf("."); return cond(p.slice(0, d), p.slice(d + 1), alias); });
      where.push(`(${parts.join(" or ")})`);
      continue;
    }
    if (v.startsWith("in.")) { where.push(cond(k, v, alias)); continue; }
    if (v.startsWith("not.")) { where.push(`not (${cond(k, v.slice(4), alias)})`); continue; }
    const i = v.indexOf(".");
    const op = v.slice(0, i), val = v.slice(i + 1);
    const col = `${alias}.${ident(k)}`;
    switch (op) {
      case "eq": where.push(`${col} = ${q(val)}`); break;
      case "neq": where.push(`${col} <> ${q(val)}`); break;
      case "gt": where.push(`${col} > ${q(val)}`); break;
      case "lt": where.push(`${col} < ${q(val)}`); break;
      case "gte": where.push(`${col} >= ${q(val)}`); break;
      case "lte": where.push(`${col} <= ${q(val)}`); break;
      case "like": where.push(`${col} like ${q(val.replace(/\*/g, "%"))}`); break;
      case "ilike": where.push(`${col} ilike ${q(val.replace(/\*/g, "%"))}`); break;
      case "is":
        if (val === "null") where.push(`${col} is null`);
        else throw new Error(`unsupported is.${val}`);
        break;
      default: throw new Error(`unsupported filter op ${op}`);
    }
  }
  return where;
}

function orderLimit(params, alias = "b") {
  let s = "";
  const order = params.get("order");
  if (order) {
    s += " order by " + order.split(",").map((o) => {
      const [c, ...mods] = o.split(".");
      let t = `${alias}.${ident(c)}`;
      if (mods.includes("desc")) t += " desc";
      if (mods.includes("asc")) t += " asc";
      if (mods.includes("nullslast")) t += " nulls last";
      if (mods.includes("nullsfirst")) t += " nulls first";
      return t;
    }).join(", ");
  }
  const limit = params.get("limit");
  if (limit) s += ` limit ${Number(limit)}`;
  return s;
}

async function handle(req, body) {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/auth/v1/user" && req.headers.authorization === "Bearer e2e-session-A") {
    return { status: 200, body: { id: "00000000-0000-0000-0000-00000000e2a1", aud: "authenticated", role: "authenticated", email: "a@e2e.test", user_metadata: { full_name: "Ada Test" }, app_metadata: {}, created_at: "2026-01-01T00:00:00Z" } };
  }
  const adminUser = /^\/auth\/v1\/admin\/users\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (adminUser) {
    const email = await psql(`select email from auth.users where id = ${q(adminUser[1])}`);
    if (!email) return { status: 404, body: { message: "User not found" } };
    return { status: 200, body: { id: adminUser[1], aud: "authenticated", role: "authenticated", email, app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" } };
  }
  if (url.pathname.startsWith("/auth/v1/")) return { status: 401, body: { message: "no session (fake)" } };
  const rpc = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url.pathname);
  if (rpc) {
    const fn = rpc[1];
    const exists = await psql(`select count(*) from pg_proc where proname = ${q(fn)}`);
    if (exists === "0") return { status: 404, body: { code: "PGRST202", message: `function ${fn} not found (fake)` } };
    const args = Object.entries(JSON.parse(body || "{}")).map(([k, v]) => `${ident(k)} := ${v === null ? "null" : q(v)}`).join(", ");
    const setof = await psql(`select bool_or(proretset) from pg_proc where proname = ${q(fn)}`);
    const out = setof === "t"
      ? await psql(`select coalesce(json_agg(t), '[]') from public.${ident(fn)}(${args}) t`)
      : await psql(`select to_json(public.${ident(fn)}(${args}))`);
    return { status: 200, body: out === "" ? null : JSON.parse(out) };
  }
  const m = /^\/rest\/v1\/([a-z_]+)$/.exec(url.pathname);
  if (!m) return { status: 404, body: { message: "not found" } };
  const table = m[1], T = `public.${ident(table)}`;
  const params = url.searchParams;
  const { cols, exists } = selectList(table, params.get("select"));
  const where = [...filters(params), ...exists];
  const W = where.length ? ` where ${where.join(" and ")}` : "";
  const wantsRows = (req.headers.prefer ?? "").includes("return=representation") || req.method === "GET";
  let sql;

  if (req.method === "GET") {
    sql = `select coalesce(json_agg(t), '[]') from (select ${cols} from ${T} b${W}${orderLimit(params)}) t`;
  } else if (req.method === "POST") {
    const rows = JSON.parse(body);
    const arr = Array.isArray(rows) ? rows : [rows];
    const keys = [...new Set(arr.flatMap((r) => Object.keys(r)))];
    const colList = keys.map(ident).join(", ");
    let conflict = "";
    const oc = params.get("on_conflict");
    if (oc && (req.headers.prefer ?? "").includes("merge-duplicates")) {
      const ocs = oc.split(",");
      const upd = keys.filter((k) => !ocs.includes(k)).map((k) => `${ident(k)} = excluded.${ident(k)}`).join(", ");
      conflict = ` on conflict (${ocs.map(ident).join(", ")}) do update set ${upd}`;
    }
    sql = `with b as (insert into ${T} (${colList}) select ${colList} from json_populate_recordset(null::${T}, ${q(JSON.stringify(arr))})${conflict} returning *) select coalesce(json_agg(t), '[]') from (select ${cols} from b) t`;
  } else if (req.method === "PATCH") {
    const obj = JSON.parse(body);
    const keys = Object.keys(obj);
    const colList = keys.map(ident).join(", ");
    sql = `with b as (update ${T} b set (${colList}) = (select ${colList} from json_populate_record(null::${T}, ${q(JSON.stringify(obj))}))${W} returning b.*) select coalesce(json_agg(t), '[]') from (select ${cols} from b) t`;
    if (keys.length === 1) sql = sql.replace(`set (${colList}) = (select`, `set ${colList} = (select`);
  } else if (req.method === "DELETE") {
    sql = `with b as (delete from ${T} b${W} returning b.*) select coalesce(json_agg(t), '[]') from (select ${cols} from b) t`;
  } else return { status: 405, body: {} };

  const rows = JSON.parse(await psql(sql));
  if ((req.headers.accept ?? "").includes("vnd.pgrst.object")) {
    if (rows.length !== 1) return { status: 406, body: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned", details: `${rows.length} rows` } };
    return { status: 200, body: rows[0] };
  }
  return { status: wantsRows ? 200 : 204, body: wantsRows ? rows : null };
}

http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      try {
        const out = await handle(req, body);
        res.writeHead(out.status, { "Content-Type": "application/json" });
        res.end(out.body === null ? "" : JSON.stringify(out.body));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (process.env.FAKE_DEBUG) console.error(req.method, req.url, msg);
        const code = /duplicate key/.test(msg) ? "23505" : /violates check/.test(msg) ? "23514" : "XX000";
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code, message: msg.slice(0, 500) }));
      }
    });
  })
  .listen(PORT, "127.0.0.1", () => console.log(`fake postgrest on ${PORT}`));
