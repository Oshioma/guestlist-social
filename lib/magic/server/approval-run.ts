// Carry out an approved request: consume it (once), run exactly its stored
// plan, and record the outcome on the approval row.

import "server-only";
import { MagicError, type Actor } from "./projects";
import { consumeApproval, finishApproval, type ApprovalRow } from "./approvals";
import { runApprovedDatabase, runApprovedMigration, runApprovedRestore } from "./supabase";
import { runApprovedProductionChange } from "./vercel";
import { runApprovedPurchase } from "./domains";
import { runApprovedDnsZonePrep, runApprovedRecordFix, runApprovedRedirects } from "./dns";
import { runApprovedPitr } from "./backups";
import { safeErrorMessage } from "../redact";

export async function approveAndRun(actor: Actor, id: string, fingerprint: string): Promise<{ approval: ApprovalRow; result: Record<string, unknown> }> {
  const approval = await consumeApproval(actor, id, fingerprint);
  if (!approval) throw new MagicError("validation", "This request was already decided or has expired.");
  try {
    let result: Record<string, unknown>;
    switch (approval.action) {
      case "supabase.create_database": {
        const db = await runApprovedDatabase(actor, approval);
        result = { ref: db.ref, name: db.name, status: db.status };
        break;
      }
      case "supabase.apply_migration": {
        const m = await runApprovedMigration(actor, approval);
        result = { name: m.name, findings: m.findings.length };
        break;
      }
      case "vercel.buy_domain": {
        const o = await runApprovedPurchase(actor, approval);
        result = { domain: o.domain, status: o.status };
        break;
      }
      case "vercel.set_production": {
        const r = await runApprovedProductionChange(actor, approval);
        result = { mode: r.mode, deployment: r.deploymentId, job_status: r.jobStatus };
        break;
      }
      case "supabase.restore_project": {
        const r = await runApprovedRestore(actor, approval);
        result = { ref: r.ref, status: r.status };
        break;
      }
      case "vercel.prepare_dns_zone": {
        const r = await runApprovedDnsZonePrep(actor, approval);
        result = { apex: r.apex, created: r.created, existing: r.existing, failed: r.failed.slice(0, 10), nameservers: r.nameservers };
        break;
      }
      case "vercel.replace_dns_record": {
        const r = await runApprovedRecordFix(actor, approval);
        result = { apex: r.apex, changed: r.changed };
        break;
      }
      case "vercel.set_redirects": {
        const r = await runApprovedRedirects(actor, approval);
        result = { primary: r.primary };
        break;
      }
      case "supabase.restore_pitr": {
        const r = await runApprovedPitr(actor, approval);
        result = { ref: r.ref, target_unix: r.target };
        break;
      }
      default:
        throw new MagicError("validation", "Magic Setup doesn't know how to carry out this request.");
    }
    await finishApproval(actor, id, { result });
    return { approval, result };
  } catch (e) {
    await finishApproval(actor, id, { error: e instanceof MagicError ? e.message : safeErrorMessage(e) });
    throw e;
  }
}
