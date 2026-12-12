import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getProjectEmail } from "@/lib/magic/server/email";
import { EmailPanel } from "./EmailPanel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Email" };

export default async function EmailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, actor, project } = await loadProjectPage(id, "/email");
  const email = await getProjectEmail(actor, project.id);

  return (
    <div className="mg-grid-2">
      <div className="mg-stack">
        <section className="mg-panel mg-panel-pad">
          <h2 style={{ marginTop: 0 }}>Email</h2>
          <p className="mg-muted" style={{ fontSize: 14, margin: 0 }}>
            The emails your website sends, like welcome messages, password resets and contact-form notifications, delivered through your own Resend account.
          </p>
        </section>
        <EmailPanel projectId={project.id} initial={email} canWrite={ctx.canWrite} websiteName={project.name} />
      </div>
      <div className="mg-stack">
        <section className="mg-panel mg-panel-pad">
          <h3 style={{ marginTop: 0 }}>What Magic will and won&apos;t do</h3>
          <ul className="mg-muted" style={{ fontSize: 14, paddingLeft: 18, margin: 0 }}>
            <li>Adds your domain to Resend and shows the exact SPF and DKIM records it needs.</li>
            <li>If your domain&apos;s DNS is on Vercel, adds those records itself, plus a DMARC record if you don&apos;t have one. It never replaces a record that&apos;s already there.</li>
            <li>Creates a key that can only send email from your domain, and saves it as a secret setting on your website. You never need to copy it.</li>
            <li>If your website has user accounts, sends its sign-in emails through Resend too, unless you already use another email server.</li>
            <li>Sends a test email to the account owner so you know it works.</li>
          </ul>
        </section>
        <section className="mg-panel mg-panel-pad">
          <strong style={{ fontSize: 14 }}>Website emails vs. your inbox</strong>
          <p className="mg-faint" style={{ marginTop: 6 }}>
            This sets up the emails your <em>website</em> sends automatically. A business inbox you read and reply from (like hello@yourdomain.com) is a separate
            service such as Google Workspace or Microsoft 365. Magic&apos;s records sit on their own names (like <code>send</code> and{" "}
            <code>resend._domainkey</code>), so they don&apos;t interfere with an inbox you already have.
          </p>
        </section>
        <section className="mg-panel mg-panel-pad">
          <strong style={{ fontSize: 14 }}>Cost</strong>
          <p className="mg-faint" style={{ marginTop: 6 }}>
            Resend&apos;s free plan has a daily and monthly sending limit and allows a few domains. Busier websites need a paid plan, which you choose in Resend.
            Magic never changes your plan.
          </p>
        </section>
      </div>
    </div>
  );
}
