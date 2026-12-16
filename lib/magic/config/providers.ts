// The platforms Magic Setup works with, described for beginners.
//
// Core stack (deliberately minimal: the fewest accounts a beginner needs):
//   GitHub   — code + history
//   Vercel   — hosting, deployments, domains, DNS, redirects, SSL, env vars
//   Supabase — database, user accounts, file storage
//   Resend   — transactional email
// Optional: Stripe (only when a website takes payments).
// Not implemented (future): Sentry, Google, and extra DNS providers such as
// Cloudflare behind the DnsProviderAdapter boundary (lib/magic/dns/types.ts).
//
// Pure data: safe for client and server code. Whether an integration is
// *activated* (app registered, env configured) is decided server-side in
// lib/magic/providers/registry.ts.

export type MagicProviderId = "github" | "vercel" | "supabase" | "resend" | "stripe";

export type ProviderTier = "core" | "optional";

export type MagicProviderInfo = {
  id: MagicProviderId;
  name: string;
  tier: ProviderTier;
  /** One sentence a non-technical person understands. */
  plainEnglish: string;
  /** What Magic will do with it, in plain English. */
  magicDoes: readonly string[];
  /** Honest note on cost. Never promise "free". */
  costNote: string;
  /** Home page (static, never user-supplied). */
  homepage: string;
  /** Stage in docs/magic/BUILD_PLAN.md in which the integration goes live. */
  stage: number;
};

export const MAGIC_PROVIDERS: readonly MagicProviderInfo[] = [
  {
    id: "github",
    name: "GitHub",
    tier: "core",
    plainEnglish: "Keeps your website's code safe and remembers every change.",
    magicDoes: [
      "Creates a private repository in your own GitHub account",
      "Adds starter code and project notes Claude can read",
      "Lets every saved change publish your website automatically",
    ],
    costNote: "GitHub's free plan includes private repositories. Paid features are optional.",
    homepage: "https://github.com",
    stage: 3,
  },
  {
    id: "vercel",
    name: "Vercel",
    tier: "core",
    plainEnglish:
      "Puts your website on the internet and looks after its address, domain, security certificate and redirects.",
    magicDoes: [
      "Creates a hosting project linked to your code",
      "Publishes your website and gives you a live link straight away",
      "Connects your domain, sets up www and HTTPS, and manages DNS when your domain uses Vercel",
      "Stores your website's settings and keys securely",
    ],
    costNote:
      "Vercel's free Hobby plan is for personal, non-commercial projects. Business websites usually need Vercel Pro, which is paid. Magic tells you before anything costs money.",
    homepage: "https://vercel.com",
    stage: 4,
  },
  {
    id: "supabase",
    name: "Supabase",
    tier: "core",
    plainEnglish: "Stores your website's information and manages user accounts and logins.",
    magicDoes: [
      "Creates a database in a region close to your visitors",
      "Sets up sign-up, log-in and password reset",
      "Turns on security rules so people only see their own data",
    ],
    costNote:
      "Supabase's free plan allows two free projects per person and pauses inactive ones. Always-on or extra projects need a paid plan.",
    homepage: "https://supabase.com",
    stage: 5,
  },
  {
    id: "resend",
    name: "Resend",
    tier: "core",
    plainEnglish: "Lets your website send emails, like welcome messages and password resets.",
    magicDoes: [
      "Registers your domain for sending email",
      "Adds the email security records (SPF and DKIM) for you when your domain is on Vercel",
      "Creates a sending-only key for your website and keeps it secret",
      "Sends a test email so you know it works",
    ],
    costNote: "Resend's free plan covers a small website (a daily and monthly sending limit, and a few domains). Higher volumes are paid. Magic never upgrades your plan.",
    homepage: "https://resend.com",
    stage: 7,
  },
  {
    id: "stripe",
    name: "Stripe",
    tier: "optional",
    plainEnglish: "Takes card payments on your website. Only needed if you sell something.",
    magicDoes: [
      "Checks your Stripe keys with Stripe, test mode first",
      "Saves them on your website securely; Magic never keeps a copy",
    ],
    costNote: "Stripe has no monthly fee, but takes a fee from each payment you receive.",
    homepage: "https://stripe.com",
    stage: 9,
  },
];

export function getProviderInfo(id: string): MagicProviderInfo | undefined {
  return MAGIC_PROVIDERS.find((p) => p.id === id);
}

export const CORE_PROVIDER_IDS: MagicProviderId[] = MAGIC_PROVIDERS.filter((p) => p.tier === "core").map(
  (p) => p.id
);
