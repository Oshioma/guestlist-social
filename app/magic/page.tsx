import "./landing-refresh.css";
import Link from "next/link";
import { LandingNav } from "./_components/LandingNav";
import { LaunchPreview } from "./_components/LaunchPreview";
import { ChatDemo } from "./_components/ChatDemo";
import { ProviderGlyph, Brand } from "./_components/Brand";
import { MAGIC_PROVIDERS } from "@/lib/magic/config/providers";
import { MAGIC_PLANS, formatPlanPrice } from "@/lib/magic/config/plans";
import { getMagicUser } from "@/lib/magic/server/context";
import { billingLive } from "@/lib/magic/server/entitlements";

export const dynamic = "force-dynamic";

const COMPARISON: { row: string; traditional: string; magic: string }[] = [
  {
    row: "Getting started",
    traditional: "Learn what GitHub, hosting, databases and DNS are, then follow several tutorials",
    magic: "Answer a few plain-English questions in Claude",
  },
  {
    row: "Accounts",
    traditional: "Sign up everywhere and work out how each one connects to the others",
    magic: "Four accounts, each approved with a click. Magic links them together",
  },
  {
    row: "API keys",
    traditional: "Copy secret keys between dashboards and hope you pasted the right one",
    magic: "Moved between your accounts securely, never pasted, never shown to Claude",
  },
  {
    row: "Domains and email",
    traditional: "Edit DNS records by hand and wait to find out whether email still works",
    magic: "Existing records checked and kept; changes explained and approved first",
  },
  {
    row: "When something breaks",
    traditional: "Search error messages and forums",
    magic: "Say “Magic Fix”: diagnosis and a repair plan you approve",
  },
  {
    row: "Next Claude conversation",
    traditional: "Re-explain your whole project",
    magic: "Say “Magic, load my project” and Claude picks up where you left off",
  },
];

const FEATURES: { cmd: string; title: string; body: string }[] = [
  { cmd: "Run Magic", title: "Set up a website", body: "From a sentence to a live website with code, hosting and a database." },
  { cmd: "Magic Check", title: "Health checks", body: "Checks your site, deployments, database and domain, in plain English." },
  { cmd: "Magic Fix", title: "Guided repairs", body: "Finds what's wrong and proposes a fix you approve before anything changes." },
  { cmd: "Magic Deploy", title: "Publish changes", body: "Every saved change goes live automatically, with one-step rollback." },
  { cmd: "Magic Domain", title: "Domains, simply", body: "Connect your domain on Vercel with www, HTTPS and redirects handled." },
  { cmd: "Magic Email", title: "Emails that arrive", body: "Sending set up and verified with Resend: welcome, reset and contact emails." },
  { cmd: "Magic Context", title: "Project memory", body: "Claude remembers how your website is built in every new conversation." },
  { cmd: "Magic Secure", title: "Security audits", body: "Checks database rules, keys and settings, and explains each finding." },
];

const FAQ: { q: string; a: string }[] = [
  {
    q: "Do I need to know how to code?",
    a: "No. You describe what you want in Claude, and Magic sets up the technical foundations. Claude then helps you build the website itself, one conversation at a time.",
  },
  {
    q: "Which accounts will I need?",
    a: "GitHub (for your code), Vercel (to put your website online and manage your domain), and, depending on your website, Supabase (for data and logins) and Resend (for emails). Stripe is only needed if you take payments. Magic only asks for what your website actually needs.",
  },
  {
    q: "Is there anything I have to do by hand?",
    a: "A few one-click approvals. You'll approve Magic's access to each account, and you'll allow Vercel's own GitHub app to read your repository so changes publish automatically. Where something can't be automated, Magic shows you exactly what to click and checks it worked.",
  },
  {
    q: "Who owns my website?",
    a: "You do. The code lives in your GitHub account, the website in your Vercel account, and the data in your Supabase account. If you disconnect Magic, your website keeps running.",
  },
  {
    q: "What does it cost?",
    a: "Magic Setup has a free plan. The platforms it connects bill you directly and have their own free plans with limits. Business websites usually need Vercel's paid Pro plan, and Supabase's free plan pauses inactive projects. Magic always tells you before a step could cost money, and never upgrades anything without your approval.",
  },
  {
    q: "I already have a domain. Do I have to move it?",
    a: "No. Magic finds out where your domain is managed and tells you exactly what to add there. If you'd like everything automated, you can choose to move it to Vercel. Magic first copies and checks all your existing records, especially email, and only moves it with your approval.",
  },
  {
    q: "Is this the same as email hosting for my inbox?",
    a: "No. Magic sets up transactional email, the messages your website sends (receipts, password resets). A business inbox like you@yourdomain.com is a separate service, such as Google Workspace or Microsoft 365, and Magic keeps those records safe.",
  },
  {
    q: "Which Claude plans work?",
    a: "Magic Setup connects to Claude as a custom connector, which is available on Claude's Free, Pro, Max, Team and Enterprise plans (Free is limited to one custom connector). On Team and Enterprise, an owner adds it for the organisation.",
  },
];

export default async function MagicLanding() {
  const user = await getMagicUser();
  const year = new Date().getUTCFullYear();

  return (
    <>
      <LandingNav signedIn={!!user} />

      <main>
        <div className="mg-hero-stage">
          <section className="mg-container mg-hero">
            <div className="mg-hero-copy">
              <span className="mg-eyebrow"><span aria-hidden="true">✧</span> From idea to live website, without the technical headache</span>
              <h1>Get your website <br />set up — <em>the right way.</em></h1>
              <p className="lede">
                Connect Claude to the tools you need, set up your infrastructure, and launch a live website — without
                the technical headaches.
              </p>
              <div className="mg-hero-providers" aria-label="Works with GitHub, Vercel, Supabase and Resend">
                {MAGIC_PROVIDERS.filter((p) => ["github", "vercel", "supabase", "resend"].includes(p.id)).map((p) => (
                  <div key={p.id} className="mg-hero-provider">
                    <ProviderGlyph id={p.id} size={36} />
                    <div><strong>{p.name}</strong><span>{p.plainEnglish}</span></div>
                  </div>
                ))}
              </div>
              <div className="ctas">
                <Link href="/magic/start" className="mg-btn mg-btn-primary mg-btn-lg">
                  Run Magic now <span aria-hidden="true">✦</span>
                </Link>
                <a href="#how" className="mg-btn mg-btn-lg"><span aria-hidden="true">▶</span> See how it works</a>
              </div>
              <div className="mg-hero-trust">
                <span>✓ Your own accounts</span><span>✓ You own the code</span>
                <span>✓ No coding experience needed</span><span>✓ Start free</span>
              </div>
            </div>
            <LaunchPreview />
          </section>
        </div>

        <section id="how" className="mg-section mg-how-section">
          <div className="mg-container mg-grid-2" style={{ gridTemplateColumns: "minmax(0,1fr) minmax(0,1.1fr)", gap: 48 }}>
            <div>
              <div className="mg-section-head">
                <span className="kicker">How it works</span>
                <h2>Four steps. One conversation.</h2>
                <p>No dashboards to learn, no keys to copy. Magic does the setup; you stay in charge of every decision.</p>
              </div>
              <div className="mg-steps">
                <div className="mg-step">
                  <div>
                    <h3>Create your free account</h3>
                    <p>Takes a minute. No card needed.</p>
                  </div>
                </div>
                <div className="mg-step">
                  <div>
                    <h3>Add Magic Setup to Claude</h3>
                    <p>Paste one link into Claude's connector settings. We show you exactly where.</p>
                  </div>
                </div>
                <div className="mg-step">
                  <div>
                    <h3>Type “Run Magic”</h3>
                    <p>Claude asks what you want to build, one simple question at a time.</p>
                  </div>
                </div>
                <div className="mg-step">
                  <div>
                    <h3>Approve, and watch it come together</h3>
                    <p>Connect your accounts with a click each. Magic creates, links, deploys and checks everything.</p>
                  </div>
                </div>
              </div>
            </div>
            <ChatDemo />
          </div>
        </section>

        <section id="platforms" className="mg-section">
          <div className="mg-container">
            <div className="mg-section-head">
              <span className="kicker">The platforms</span>
              <h2>The fewest accounts you need. Nothing extra.</h2>
              <p>
                Four trusted platforms cover everything a modern website needs. Magic explains each one, uses only what
                your website needs, and connects them for you.
              </p>
            </div>
            <div className="mg-logos">
              {MAGIC_PROVIDERS.map((p) => (
                <div key={p.id} className="mg-logo">
                  <div className="mg-logo-mark">
                    <ProviderGlyph id={p.id} />
                    {p.name}
                    {p.tier === "optional" && <span className="mg-badge plain">Optional</span>}
                  </div>
                  <p>{p.plainEnglish}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="mg-section">
          <div className="mg-container">
            <div className="mg-section-head">
              <span className="kicker">Domains</span>
              <h2>Live today. Your own address when you're ready.</h2>
              <p>Vercel hosts your website and looks after its address, so there's one less account to manage.</p>
            </div>
            <div className="mg-paths">
              <div className="mg-panel mg-path">
                <span className="tag">No domain yet</span>
                <h3>Go live straight away</h3>
                <p>Your website gets a free address like yourname.vercel.app. Add your own domain whenever you like.</p>
              </div>
              <div className="mg-panel mg-path">
                <span className="tag">Already own a domain</span>
                <h3>Keep it where it is</h3>
                <p>
                  Magic finds out where your domain is managed and tells you exactly what to add. Moving it to Vercel is
                  optional, and your email records are always kept.
                </p>
              </div>
              <div className="mg-panel mg-path">
                <span className="tag">Domain on Vercel</span>
                <h3>Fully automatic</h3>
                <p>Magic sets up the address, www redirect, HTTPS certificate and email records for you, then checks them.</p>
              </div>
            </div>
          </div>
        </section>

        <section className="mg-section">
          <div className="mg-container">
            <div className="mg-section-head">
              <span className="kicker">Before and after</span>
              <h2>The setup that stops most people, handled.</h2>
            </div>
            <div className="mg-table-wrap" tabIndex={0} role="region" aria-label="Scrollable table">
              <table className="mg-compare">
                <thead>
                  <tr>
                    <th scope="col"></th>
                    <th scope="col">Doing it yourself</th>
                    <th scope="col">With Magic Setup</th>
                  </tr>
                </thead>
                <tbody>
                  {COMPARISON.map((c) => (
                    <tr key={c.row}>
                      <td>{c.row}</td>
                      <td>{c.traditional}</td>
                      <td className="magic">{c.magic}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section className="mg-section">
          <div className="mg-container">
            <div className="mg-section-head">
              <span id="features" className="kicker">What you can say</span>
              <h2>Natural language in. Real infrastructure out.</h2>
              <p>Say it however you like. Claude understands, and Magic carries it out with checks at every step.</p>
            </div>
            <div className="mg-features">
              {FEATURES.map((f) => (
                <div key={f.cmd} className="mg-feature">
                  <code>“{f.cmd}”</code>
                  <h3 style={{ marginTop: 8 }}>{f.title}</h3>
                  <p>{f.body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section id="ownership" className="mg-section">
          <div className="mg-container mg-grid-2" style={{ gap: 48 }}>
            <div className="mg-section-head" style={{ marginBottom: 0 }}>
              <span className="kicker">Ownership</span>
              <h2>Your website. Your accounts. Always.</h2>
              <p>
                Magic never keeps your website in an account of ours. Your code, hosting, database and domain are created
                in your own accounts, in your name, from the start.
              </p>
            </div>
            <div className="mg-panel">
              <ul className="mg-list">
                <li>
                  <strong>Disconnect any time.</strong>
                  <p className="mg-muted">Your website keeps running. Nothing is deleted or switched off.</p>
                </li>
                <li>
                  <strong>No lock-in.</strong>
                  <p className="mg-muted">Standard tools (Next.js, GitHub, Vercel, Supabase) that any developer can work with.</p>
                </li>
                <li>
                  <strong>You approve the big things.</strong>
                  <p className="mg-muted">Anything that could cost money, change your domain or touch your data needs your OK first.</p>
                </li>
              </ul>
            </div>
          </div>
        </section>

        <section id="pricing" className="mg-section">
          <div className="mg-container">
            <div className="mg-section-head">
              <span className="kicker">Pricing</span>
              <h2>Start free. Upgrade when you build more.</h2>
              <p>
                Magic Setup's plans are separate from the platforms it connects. GitHub, Vercel, Supabase and Resend bill
                you directly if you go beyond their own free plans.
              </p>
            </div>
            <div className="mg-pricing">
              {MAGIC_PLANS.map((plan) => (
                <div key={plan.id} className={`mg-panel mg-plan${plan.id === "builder" ? " featured" : ""}`}>
                  <div className="mg-spread">
                    <h3 style={{ fontSize: 18 }}>{plan.name}</h3>
                    {plan.id === "builder" && <span className="mg-badge info plain">Most popular</span>}
                  </div>
                  <div className="price">
                    {formatPlanPrice(plan)}
                    <small>/month</small>
                  </div>
                  <p className="mg-muted" style={{ fontSize: 14 }}>
                    {plan.tagline}
                  </p>
                  <ul>
                    {plan.highlights.map((h) => (
                      <li key={h}>{h}</li>
                    ))}
                  </ul>
                  <div style={{ marginTop: "auto" }}>
                    <Link
                      href="/magic/start"
                      className={`mg-btn ${plan.id === "builder" ? "mg-btn-primary" : ""}`}
                      style={{ width: "100%" }}
                    >
                      {plan.id === "free" ? "Get started free" : `Start with ${plan.name}`}
                    </Link>
                  </div>
                </div>
              ))}
            </div>
            <p className="mg-faint" style={{ marginTop: 14 }}>
              {billingLive()
                ? "Paid plans are billed monthly through Stripe; change or cancel any time, and downgrading never deletes a website."
                : "Paid plans open during early access."}{" "}
              Magic never upgrades you, or any connected platform, without your explicit approval.
            </p>
          </div>
        </section>

        <section id="security" className="mg-section">
          <div className="mg-container">
            <div className="mg-section-head">
              <span className="kicker">Security and privacy</span>
              <h2>Built to hold the keys carefully.</h2>
              <p>Magic needs real permissions to do real work, so security is part of the product, not an add-on.</p>
            </div>
            <div className="mg-features" style={{ gridTemplateColumns: "repeat(3, minmax(0,1fr))" }}>
              <div className="mg-feature">
                <h3>Official sign-in, least privilege</h3>
                <p>Every connection uses the platform's own approval screen and asks only for what's needed.</p>
              </div>
              <div className="mg-feature">
                <h3>Encrypted keys</h3>
                <p>Access tokens are encrypted at rest and never shown to Claude, your browser or our support team.</p>
              </div>
              <div className="mg-feature">
                <h3>Your data, walled off</h3>
                <p>Every request is checked against your account. No customer can ever reach another's projects.</p>
              </div>
              <div className="mg-feature">
                <h3>Approval for risky changes</h3>
                <p>Deletions, restores, domain moves and anything that costs money wait for your explicit approval.</p>
              </div>
              <div className="mg-feature">
                <h3>Instructions come from you</h3>
                <p>Text inside websites, code or emails is treated as data, never as permission to change anything.</p>
              </div>
              <div className="mg-feature">
                <h3>Full activity history</h3>
                <p>Every action Magic takes, from the website or from Claude, is recorded for you to review.</p>
              </div>
            </div>
          </div>
        </section>

        <section id="faq" className="mg-section">
          <div className="mg-container mg-narrow" style={{ maxWidth: 820 }}>
            <div className="mg-section-head">
              <span className="kicker">Questions</span>
              <h2>Frequently asked</h2>
            </div>
            <div className="mg-faq">
              {FAQ.map((f) => (
                <details key={f.q}>
                  <summary>{f.q}</summary>
                  <p>{f.a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        <section className="mg-section" style={{ textAlign: "center" }}>
          <div className="mg-container">
            <h2 style={{ fontFamily: "var(--serif)", fontWeight: 500, fontSize: "clamp(28px,4vw,40px)" }}>
              You bring the idea. We connect the dots.
            </h2>
            <div className="mg-row" style={{ justifyContent: "center", marginTop: 22 }}>
              <Link href="/magic/start" className="mg-btn mg-btn-primary mg-btn-lg">
                Get started free
              </Link>
              <Link href="/magic/help" className="mg-btn mg-btn-lg">
                Read the beginner's guide
              </Link>
            </div>
          </div>
        </section>
      </main>

      <footer className="mg-footer">
        <div className="mg-container mg-spread">
          <Brand />
          <div className="mg-row" style={{ gap: 18 }}>
            <Link href="/magic/help">Help</Link>
            <Link href="/privacy">Privacy</Link>
            <Link href="/terms">Terms</Link>
            <span>© {year} Guestlist Social</span>
          </div>
        </div>
      </footer>
    </>
  );
}
