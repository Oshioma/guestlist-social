import Link from "next/link";
import type { Metadata } from "next";
import { LandingNav } from "../_components/LandingNav";
import { MAGIC_PROVIDERS } from "@/lib/magic/config/providers";
import { MAGIC_COMMANDS } from "@/lib/magic/mcp/catalog";
import { DOMAIN_WORKFLOW_COPY } from "@/lib/magic/domains";
import { getMagicUser } from "@/lib/magic/server/context";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Help: the beginner's guide" };

const GLOSSARY: { term: string; plain: string }[] = [
  { term: "Repository", plain: "A folder that holds your website's code and remembers every change. Yours lives on GitHub." },
  { term: "Deployment", plain: "Publishing a version of your website to the internet. It happens automatically when the code changes." },
  { term: "Domain", plain: "Your web address, like mybakery.com. You rent it yearly from a registrar." },
  { term: "DNS", plain: "The internet's address book. It tells browsers which computer serves your domain, and tells email where to go." },
  { term: "Nameservers", plain: "The company that holds your domain's address book. Moving them to Vercel lets Magic manage it for you." },
  { term: "SSL / HTTPS", plain: "The padlock in the browser. It encrypts traffic to your website. Vercel sets it up automatically." },
  { term: "Database", plain: "Where your website stores information like accounts, bookings and orders. Yours lives on Supabase." },
  { term: "Environment variables", plain: "Settings and secret keys your website needs to talk to other services. Magic moves them for you." },
  { term: "Row-level security", plain: "Database rules that make sure each person can only read and change their own data." },
  { term: "SPF, DKIM, DMARC", plain: "Records that prove emails from your domain are genuine, so they land in inboxes rather than spam." },
  { term: "MCP connector", plain: "The secure link that lets Claude ask Magic to do things on your behalf." },
];

export default async function HelpPage() {
  const user = await getMagicUser();
  return (
    <>
      <LandingNav signedIn={!!user} />
      <main className="mg-container" style={{ maxWidth: 820, paddingBottom: 72 }}>
        <div className="mg-section-head" style={{ marginTop: 32 }}>
          <span className="kicker">Help</span>
          <h2>The beginner&apos;s guide to Magic Setup</h2>
          <p>Everything explained without jargon. If a word here is new, check the glossary at the bottom.</p>
        </div>

        <div className="mg-prose">
          <h2 id="what">What Magic Setup does</h2>
          <p>
            Building a website takes two kinds of work: the <em>website itself</em> (pages, design, features) and the{" "}
            <em>plumbing</em> underneath (where the code is kept, where the site is hosted, where data is stored, how emails
            are sent). Claude is great at the first. Magic Setup does the second, by talking to the platforms directly on
            your behalf, in your own accounts.
          </p>

          <h2 id="platforms">The platforms, in plain English</h2>
          <ul>
            {MAGIC_PROVIDERS.map((p) => (
              <li key={p.id}>
                <strong>{p.name}{p.tier === "optional" ? " (optional)" : ""}:</strong> {p.plainEnglish} <span className="mg-faint">{p.costNote}</span>
              </li>
            ))}
          </ul>
          <p>
            That&apos;s it. We deliberately keep the list short: every extra account is another thing to look after. Vercel
            handles your hosting <em>and</em> your domain, so you don&apos;t need a separate DNS service.
          </p>

          <h2 id="start">Getting started</h2>
          <ol>
            <li>Create a free account at <Link href="/magic/start">Get started</Link>.</li>
            <li>Answer a few questions about your website, here or in Claude.</li>
            <li>Connect the accounts Magic recommends, with one click each.</li>
            <li>Magic creates everything, publishes your website and checks it works.</li>
            <li>Keep building with Claude. Each saved change goes live automatically.</li>
          </ol>

          <h2 id="claude">Using Magic in Claude</h2>
          <p>
            Add Magic Setup as a connector in Claude (see <Link href="/magic/claude">Add to Claude</Link>), then just talk
            normally. These phrases are handy shortcuts:
          </p>
          <ul>
            {MAGIC_COMMANDS.map((c) => (
              <li key={c.phrase}>
                <strong>“{c.phrase}”</strong>: {c.does}
              </li>
            ))}
          </ul>
          <p>
            To continue a website in a new conversation, say something like <strong>“Magic, load my bakery project.”</strong>{" "}
            Claude receives Magic&apos;s notes about how it&apos;s built.
          </p>

          <h2 id="domains">Domains</h2>
          <ul>
            {Object.values(DOMAIN_WORKFLOW_COPY).map((d) => (
              <li key={d.label}>
                <strong>{d.label}:</strong> {d.plain}
              </li>
            ))}
          </ul>
          <p>
            Before Magic changes anything on a domain you already use, it copies all the existing records (especially
            email) and shows you what will change. Nothing disruptive happens without your approval.
          </p>

          <h2 id="email">Website email vs. your inbox</h2>
          <p>
            Magic sets up <em>transactional</em> email: the messages your website sends automatically, like receipts and
            password resets. That&apos;s different from a mailbox you read, like hello@yourdomain.com, which comes from a
            service such as Google Workspace or Microsoft 365. Magic protects those records when working on your domain.
          </p>

          <h2 id="costs">Costs</h2>
          <p>
            Magic Setup&apos;s plan is separate from the platforms it connects. Each platform has its own free plan with
            limits, and bills you directly if you need more. Vercel&apos;s free plan is for personal, non-commercial use, so
            business websites usually need Vercel Pro. Magic tells you before any step could cost money and never upgrades
            anything on its own.
          </p>

          <h2 id="ownership">Ownership and leaving</h2>
          <p>
            Everything is created in your accounts and belongs to you. You can disconnect Magic, or delete your Magic
            workspace, at any time. Your website, code, database and domain keep working exactly as before.
          </p>

          <h2 id="glossary">Glossary</h2>
          <ul>
            {GLOSSARY.map((g) => (
              <li key={g.term}>
                <strong>{g.term}:</strong> {g.plain}
              </li>
            ))}
          </ul>
        </div>
      </main>
    </>
  );
}
