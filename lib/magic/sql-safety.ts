// Plain-English review of a proposed database change, shown on the approval
// screen before anything runs. It is a guard rail, not a parser: it flags
// statements that delete data, weaken security, or create tables without
// row-level security. Pure; safe for client and server.

export type SqlFinding = { level: "danger" | "warning" | "info"; message: string };
export type SqlReview = { statements: number; findings: SqlFinding[]; destructive: boolean; createsTablesWithoutRls: string[] };

/** Remove comments and string literals so keywords inside them don't match. */
export function stripSql(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, " $$body$$ ")
    .replace(/'(?:[^']|'')*'/g, "''");
}

export function splitStatements(sql: string): string[] {
  return stripSql(sql)
    .split(";")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

const ident = String.raw`(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const qname = String.raw`(?:${ident}\.)?${ident}`;

function unq(name: string): string {
  const parts = name.split(".");
  return parts[parts.length - 1].replace(/"/g, "").toLowerCase();
}

export function reviewSql(sql: string): SqlReview {
  const stmts = splitStatements(sql);
  const findings: SqlFinding[] = [];
  const created = new Set<string>();
  const rlsOn = new Set<string>();
  for (const s of stmts) {
    const l = s.toLowerCase();
    let m: RegExpExecArray | null;
    if ((m = new RegExp(String.raw`^create (?:unlogged )?table (?:if not exists )?(${qname})`, "i").exec(s))) {
      const t = unq(m[1]);
      if (!/^(?:"?auth"?|"?storage"?)\./i.test(m[1])) created.add(t);
    }
    if ((m = new RegExp(String.raw`^alter table (?:if exists )?(?:only )?(${qname}) enable row level security`, "i").exec(s))) rlsOn.add(unq(m[1]));
    if (/^drop (table|schema|database|view|materialized view|function|type)\b/.test(l)) findings.push({ level: "danger", message: `Deletes something permanently: “${s.slice(0, 80)}”. Data in it can't be recovered.` });
    if (/^truncate\b/.test(l)) findings.push({ level: "danger", message: `Empties a table permanently: “${s.slice(0, 80)}”.` });
    if (/^delete from\b/.test(l) && !/\bwhere\b/.test(l)) findings.push({ level: "danger", message: `Deletes every row: “${s.slice(0, 80)}”.` });
    if (/^update\b/.test(l) && !/\bwhere\b/.test(l)) findings.push({ level: "warning", message: `Changes every row: “${s.slice(0, 80)}”.` });
    if (/^alter table\b.*\bdrop (column|constraint)\b/.test(l)) findings.push({ level: "danger", message: `Removes a column or rule: “${s.slice(0, 80)}”. Data in a removed column is lost.` });
    if (/^alter table\b.*\balter column\b.*\btype\b/.test(l)) findings.push({ level: "warning", message: `Changes a column's type: “${s.slice(0, 80)}”. Existing values may be converted or rejected.` });
    if (/\bdisable row level security\b/.test(l) || /\bno force row level security\b/.test(l)) findings.push({ level: "danger", message: `Turns off row-level security: “${s.slice(0, 80)}”. Anyone with your public key could read or change that table.` });
    if (/^grant\b.*\bto\b.*\b(anon|public)\b/.test(l)) findings.push({ level: "warning", message: `Gives access to signed-out visitors: “${s.slice(0, 80)}”.` });
    if (/^create (or replace )?policy\b/.test(l) && /\busing \(\s*true\s*\)/.test(l) && /\bto (anon|public)\b|^(?!.*\bto\b)/.test(l))
      findings.push({ level: "warning", message: `A security rule that lets everyone through: “${s.slice(0, 80)}”.` });
    if (/\bsecurity definer\b/.test(l) && !/\bset search_path\b/.test(l)) findings.push({ level: "warning", message: "A SECURITY DEFINER function without a fixed search_path." });
    if (/^(alter|drop|create) .*\b(auth|storage)\.\w+/.test(l) && !/^create (or replace )?(trigger|function)\b/.test(l) && !/\breferences auth\.users\b/.test(l))
      findings.push({ level: "warning", message: `Touches Supabase's own auth/storage tables: “${s.slice(0, 80)}”.` });
  }
  const noRls = [...created].filter((t) => !rlsOn.has(t));
  for (const t of noRls) findings.push({ level: "danger", message: `Creates table “${t}” without turning on row-level security. Add: alter table ${t} enable row level security;` });
  if (!stmts.length) findings.push({ level: "warning", message: "There's nothing to run." });
  if (!findings.length) findings.push({ level: "info", message: "No risky statements found." });
  return { statements: stmts.length, findings, destructive: findings.some((f) => f.level === "danger"), createsTablesWithoutRls: noRls };
}
