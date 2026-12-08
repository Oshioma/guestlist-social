import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getProjectRows } from "@/lib/magic/server/queries";
import { TabSection, StageNote } from "../../../../_components/TabSection";
import { formatDate } from "../../../../_components/status";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Email" };

type EmailConfig = { sending_domain: string; from_address: string | null; status: string; spf_status: string; dkim_status: string; dmarc_status: string; supabase_smtp: boolean; last_test_sent_at: string | null; external_domain_id: string | null };

const tone = (s: string) => (s === "verified" || s === "pass" ? "ok" : s === "error" || s === "fail" ? "bad" : "");

export default async function EmailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, project } = await loadProjectPage(id, "/email");
  const rows = await getProjectRows<EmailConfig>(ctx, "magic_email_configurations", project.id, "sending_domain, from_address, status, spf_status, dkim_status, dmarc_status, supabase_smtp, last_test_sent_at, external_domain_id");

  return (
    <TabSection
      title="Email"
      intro="The emails your website sends, like welcome messages, password resets and contact-form notifications, delivered through Resend."
      rows={rows}
      advanced={ctx.mode === "advanced"}
      columns={[
        { key: "d", label: "Sending domain", render: (r) => <strong>{r.sending_domain}</strong> },
        { key: "f", label: "From", render: (r) => r.from_address ?? "—" },
        { key: "s", label: "Status", render: (r) => <span className={`mg-badge ${tone(r.status)}`}>{r.status}</span> },
        { key: "spf", label: "SPF / DKIM / DMARC", render: (r) => `${r.spf_status} / ${r.dkim_status} / ${r.dmarc_status}` },
        { key: "smtp", label: "Account emails via Resend", advanced: true, render: (r) => (r.supabase_smtp ? "Yes" : "No") },
        { key: "t", label: "Last test", advanced: true, render: (r) => formatDate(r.last_test_sent_at) },
      ]}
      emptyTitle="Email isn't set up yet"
      emptyBody="If your website sends emails, Magic registers your domain with Resend and sends a test so you know it works."
      aside={
        <>
          <section className="mg-panel mg-panel-pad">
            <strong style={{ fontSize: 14 }}>Website emails vs. your inbox</strong>
            <p className="mg-faint" style={{ marginTop: 6 }}>
              This sets up the emails your <em>website</em> sends automatically. A business inbox you read and reply from
              (like hello@yourdomain.com) is a separate service such as Google Workspace or Microsoft 365. Magic keeps its
              records safe when it changes your domain, and may help set one up in future.
            </p>
          </section>
          <StageNote stage="Resend: Stage 7">
            Starter templates for welcome, verification, password reset, contact-form and general notifications are
            added to your website with the email integration.
          </StageNote>
        </>
      }
    />
  );
}
