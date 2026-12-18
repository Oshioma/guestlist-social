// A simulated WHM + cPanel (Jupiter-style) web interface for testing Mode B safely.
// It mimics the visible pages only: login, List Accounts, the cPanel icon, Backup,
// "Download a Full Account Backup", Generate Backup, the backups list, and download.
import express from "express";
import type { AddressInfo } from "node:net";
import { buildTarGz, cpanelBackupItems } from "../scripts/lib/tarbuilder.js";

export type Behaviour = "normal" | "captcha" | "denied" | "never" | "corrupt";

export interface MockState {
  generations: Record<string, number>;
  backups: Record<string, { name: string; readyAt: number }[]>;
  loggedIn: boolean;
  credentialsSeen: { user: string; pass: string }[];
}

const SESS = "/cpsess7654321";

export async function startMockWhm(opts: {
  accounts: { user: string; domain: string; behaviour?: Behaviour }[];
  readyAfterMs?: number;
}) {
  const state: MockState = { generations: {}, backups: {}, loggedIn: false, credentialsSeen: [] };
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const acct = (u: string) => opts.accounts.find((a) => a.user === u);
  const page = (title: string, body: string) =>
    `<!DOCTYPE html><html><head><title>${title}</title></head><body>${body}</body></html>`;
  const loginPage = page(
    "WHM Login",
    `<form method="post" action="/login" id="login_form"><label>Username <input name="user" id="user"></label>
     <label>Password <input type="password" name="pass" id="pass"></label><button type="submit">Log in</button></form>`,
  );

  app.get("/", (_req, res) => res.send(loginPage));
  app.post("/login", (req, res) => {
    state.credentialsSeen.push({ user: req.body.user, pass: req.body.pass });
    state.loggedIn = true;
    res.setHeader("Set-Cookie", "whostmgrsession=ok; Path=/; HttpOnly");
    res.redirect(`${SESS}/`);
  });

  const authed = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!String(req.headers.cookie ?? "").includes("whostmgrsession=ok")) return res.send(loginPage);
    next();
  };

  const nav = `<nav><input id="quickJump" type="search" placeholder="Search Tools and Accounts"><a href="${SESS}/scripts4/listaccts">List Accounts</a> <a href="${SESS}/scripts/passwd">Change Password</a></nav>`;
  app.get(`${SESS}/`, authed, (_req, res) => res.send(page("WHM", `${nav}<h1>WHM Home</h1>`)));
  app.get(`${SESS}/scripts4/listaccts`, authed, (req, res) => {
    const q = String(req.query.search ?? "").toLowerCase();
    // Paginated like WHM: without a search only the first 2 accounts show.
    const list = q ? opts.accounts.filter((a) => a.user.includes(q) || a.domain.includes(q)) : opts.accounts.slice(0, 2);
    const rows = list
      .map(
        (a) => `<tr><td>${a.domain}</td><td>192.0.2.10</td><td>${a.user}</td><td>
        <a href="${SESS}/xfercpanel/${a.user}" target="_blank" title="Log in to cPanel"><img alt="cPanel" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a></td></tr>`,
      )
      .join("");
    res.send(
      page(
        "List Accounts",
        `${nav}<h1>List Accounts</h1><form method="get"><input id="searchtxt" name="search" value="${q}"><button>Find</button></form>
         <table><thead><tr><th>Domain</th><th>IP</th><th>User</th><th>cPanel</th></tr></thead><tbody>${rows}</tbody></table>`,
      ),
    );
  });
  app.get(`${SESS}/xfercpanel/:user`, authed, (req, res) => res.redirect(`/cpanel/${req.params.user}/`));

  const cp = express.Router({ mergeParams: true });
  cp.use(authed);
  cp.use((req, res, next) => {
    const a = acct(String((req.params as Record<string, string>).user));
    if (!a) return res.status(404).send("no such user");
    if (a.behaviour === "captcha") return res.send(page("Check", "<h2>Security check</h2><p>Please complete the CAPTCHA to continue.</p>"));
    (res.locals as Record<string, unknown>).acct = a;
    next();
  });
  cp.get("/", (req, res) =>
    res.send(page("cPanel", `<input id="quickjump"><h2>Files</h2><a id="item_backup" href="backup">Backup</a> <a href="wizard">Backup Wizard</a>`)),
  );
  cp.get("/backup", (req, res) => {
    const a = res.locals.acct as { behaviour?: Behaviour };
    if (a.behaviour === "denied") return res.send(page("Backup", "<p>Permission denied: this feature is not enabled for your account.</p>"));
    res.send(page("Backup", `<h1>Backup</h1><a href="fullbackup">Download a Full Account Backup</a>`));
  });
  const listHtml = (user: string) =>
    (state.backups[user] ?? [])
      .map((b) => (Date.now() >= b.readyAt ? `<li><a href="download?file=${b.name}">${b.name}</a></li>` : `<li><span>${b.name}</span> (in progress)</li>`))
      .join("");
  cp.get("/fullbackup", (req, res) => {
    const user = String((req.params as Record<string, string>).user);
    res.send(
      page(
        "Full Backup",
        `<h1>Full Backup</h1><form method="post" action="dofullbackup">
         <label for="dest">Backup Destination</label><select id="dest" name="dest"><option value="ftp">Remote FTP Server</option><option value="homedir">Home Directory</option><option value="scp">Secure Copy (SCP)</option></select>
         <div style="display:none"><input type="password" name="ftppass"></div>
         <label><input type="radio" name="email_radio" value="0" checked> Do not send email notification</label>
         <button type="submit">Generate Backup</button></form>
         <h2>Backups Available for Download</h2><ul>${listHtml(user)}</ul>`,
      ),
    );
  });
  cp.post("/dofullbackup", (req, res) => {
    const user = String((req.params as Record<string, string>).user);
    const a = res.locals.acct as { behaviour?: Behaviour };
    if (req.body.dest !== "homedir") return res.status(400).send(page("Error", "<p>Unexpected destination</p>"));
    state.generations[user] = (state.generations[user] ?? 0) + 1;
    const n = state.generations[user];
    const name = `backup-6.1.2026_10-0${n}-00_${user}.tar.gz`;
    const delay = a.behaviour === "never" ? 10 ** 9 : opts.readyAfterMs ?? 600;
    (state.backups[user] ??= []).push({ name, readyAt: Date.now() + delay });
    res.send(page("Full Backup", `<h1>Full Backup in Progress…</h1><p>You will receive an email when it completes.</p><a href="fullbackup">Go Back</a>`));
  });
  cp.get("/download", (req, res) => {
    const user = String((req.params as Record<string, string>).user);
    const a = res.locals.acct as { domain: string; behaviour?: Behaviour };
    const file = String(req.query.file);
    const b = (state.backups[user] ?? []).find((x) => x.name === file && Date.now() >= x.readyAt);
    if (!b) return res.status(404).send("not ready");
    let body = buildTarGz([
      ...cpanelBackupItems(user, a.domain, { kind: "wordpress" }),
      { path: `backup-6.1.2026_10-00-00_${user}/homedir/public_html/pad.bin`, content: Buffer.alloc(70 * 1024, 1).map((_, i) => (i * 7919) % 251) },
    ]);
    if (a.behaviour === "corrupt") body = body.subarray(0, body.length - 200);
    res.setHeader("Content-Type", "application/x-gzip");
    res.setHeader("Content-Disposition", `attachment; filename="${file}"`);
    res.send(body);
  });
  app.use("/cpanel/:user", cp);

  const server = await new Promise<import("node:http").Server>((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    state,
    makeReady(user: string) {
      for (const b of state.backups[user] ?? []) b.readyAt = 0;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
