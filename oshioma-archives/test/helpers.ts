import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Point the app at a fresh temporary archive root. Call BEFORE importing any src/server module. */
export function tempEnv(name: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `oa-${name}-`));
  const root = path.join(base, "Oshioma Archives");
  const watch = path.join(base, "Downloads");
  fs.mkdirSync(watch, { recursive: true });
  process.env.OA_ROOT = root;
  process.env.OA_WATCH = watch;
  return { base, root, watch, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

export async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 20000, label = "condition"): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export const DEMO_CSV = `Domain,IP Address,User Name,Setup Date,Quota,Disk Used,Suspended,Package
alpha.com,192.0.2.10,alpha,Jan 14 2006,500M,120M,0,basic
beta.org,192.0.2.10,beta,06 Jul 21 14:02,100M,95M,0,basic
gamma.net,192.0.2.11,gamma,2012-03-04,1G,1.2G,1,pro
delta.io,192.0.2.11,delta,1300000000,unlimited,"2,048 MB",0,pro
`;
