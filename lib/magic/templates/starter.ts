// The starter website Magic pushes as the first commit of a customer's repo.
//
// Pure function of the project's answers + setup plan, so it is unit-tested
// and the same answers always produce the same files. Customer text (name,
// description) is only ever embedded through JSON.stringify in code, and as
// plain text in Markdown, never as code.
//
// Stack: Next.js (App Router) + TypeScript + Tailwind CSS, with Supabase
// client helpers when the plan needs a database. Versions are pinned to the
// ones Magic itself builds with.

import type { SetupPlan, SiteType } from "../requirements";

export type StarterInput = {
  name: string;
  slug: string;
  description: string | null;
  siteType: SiteType | null;
  plan: SetupPlan;
  repoFullName?: string;
};

export type StarterFiles = Record<string, string>;

export const STARTER_VERSIONS = {
  next: "16.1.6",
  react: "19.2.3",
  "react-dom": "19.2.3",
  "@supabase/supabase-js": "^2.103.0",
  "@supabase/ssr": "^0.10.2",
  typescript: "^5",
  tailwindcss: "^4",
  "@tailwindcss/postcss": "^4",
  "@types/node": "^20",
  "@types/react": "^19",
  "@types/react-dom": "^19",
} as const;

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g;
/** One-line plain text for Markdown/headings. */
export function plain(s: string | null | undefined, max = 200): string {
  return (s ?? "").replace(CONTROL, "").replace(/\s+/g, " ").trim().slice(0, max);
}

type Section = { title: string; body: string };
type SiteCopy = { cta: string; sections: Section[] };

const COPY: Record<SiteType, SiteCopy> = {
  business: {
    cta: "Get in touch",
    sections: [
      { title: "What we do", body: "Describe your main service in a sentence or two." },
      { title: "Why choose us", body: "What makes you different? Experience, care, price, location." },
      { title: "Find us", body: "Your address, opening hours and how to reach you." },
    ],
  },
  shop: {
    cta: "Shop now",
    sections: [
      { title: "Featured products", body: "Your best sellers will appear here." },
      { title: "Delivery", body: "Where you deliver, how long it takes and what it costs." },
      { title: "Returns", body: "Your returns policy in plain words." },
    ],
  },
  booking: {
    cta: "Book now",
    sections: [
      { title: "Services", body: "What people can book, how long it takes and the price." },
      { title: "Opening hours", body: "When you're available for bookings." },
      { title: "How booking works", body: "Pick a time, confirm, and get a reminder before your visit." },
    ],
  },
  social: {
    cta: "Join the community",
    sections: [
      { title: "Share", body: "Post updates, photos and ideas." },
      { title: "Connect", body: "Follow people and find others with the same interests." },
      { title: "Stay safe", body: "Clear rules and tools to report anything that isn't right." },
    ],
  },
  membership: {
    cta: "Become a member",
    sections: [
      { title: "Members-only content", body: "What members get access to." },
      { title: "Community", body: "Meet other members and take part." },
      { title: "Membership", body: "How joining works and what it includes." },
    ],
  },
  saas: {
    cta: "Get started",
    sections: [
      { title: "The problem", body: "What's hard today for your customers." },
      { title: "How it works", body: "Three simple steps from sign-up to value." },
      { title: "Pricing", body: "Plans and what each includes." },
    ],
  },
  personal: {
    cta: "Say hello",
    sections: [
      { title: "About me", body: "A short introduction." },
      { title: "Work", body: "Projects, writing or anything you're proud of." },
      { title: "Contact", body: "The best way to reach you." },
    ],
  },
  other: {
    cta: "Learn more",
    sections: [
      { title: "What this is", body: "Explain the idea in a sentence or two." },
      { title: "Who it's for", body: "Describe the people it helps." },
      { title: "Get involved", body: "What you'd like visitors to do next." },
    ],
  },
};

const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";

function packageJson(i: StarterInput): string {
  const db = i.plan.features.database || i.plan.features.auth;
  const v = STARTER_VERSIONS;
  return json({
    name: i.slug,
    version: "0.1.0",
    private: true,
    scripts: { dev: "next dev", build: "next build", start: "next start", typecheck: "tsc --noEmit" },
    dependencies: {
      next: v.next,
      react: v.react,
      "react-dom": v["react-dom"],
      ...(db ? { "@supabase/supabase-js": v["@supabase/supabase-js"], "@supabase/ssr": v["@supabase/ssr"] } : {}),
    },
    devDependencies: {
      "@tailwindcss/postcss": v["@tailwindcss/postcss"],
      "@types/node": v["@types/node"],
      "@types/react": v["@types/react"],
      "@types/react-dom": v["@types/react-dom"],
      tailwindcss: v.tailwindcss,
      typescript: v.typescript,
    },
  });
}

const TSCONFIG = json({
  compilerOptions: {
    target: "ES2022",
    lib: ["dom", "dom.iterable", "esnext"],
    allowJs: false,
    skipLibCheck: true,
    strict: true,
    noEmit: true,
    esModuleInterop: true,
    module: "esnext",
    moduleResolution: "bundler",
    resolveJsonModule: true,
    isolatedModules: true,
    jsx: "react-jsx",
    incremental: true,
    plugins: [{ name: "next" }],
    paths: { "@/*": ["./*"] },
  },
  include: ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts", ".next/dev/types/**/*.ts"],
  exclude: ["node_modules"],
});

const GITIGNORE = `# dependencies
/node_modules

# next.js
/.next/
/out/
next-env.d.ts

# production
/build

# misc
.DS_Store
*.pem

# logs
npm-debug.log*

# env files: never commit real keys
.env
.env*.local

# vercel
.vercel

# typescript
*.tsbuildinfo
`;

function siteTs(i: StarterInput): string {
  const copy = COPY[(i.siteType ?? "other") as SiteType] ?? COPY.other;
  const site = {
    name: plain(i.name, 80) || "My website",
    description: plain(i.description, 300) || "A new website, set up with Magic Setup.",
    cta: copy.cta,
    sections: copy.sections,
  };
  return `// Your website's words live here. Change them and the site updates.
// (Claude can edit this file for you: just ask.)

export const site = ${JSON.stringify(site, null, 2)} as const;
`;
}

const LAYOUT = `import type { Metadata } from "next";
import { site } from "@/lib/site";
import "./globals.css";

export const metadata: Metadata = {
  title: site.name,
  description: site.description,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-stone-50 text-stone-900 antialiased">{children}</body>
    </html>
  );
}
`;

const PAGE = `import { site } from "@/lib/site";

export default function Home() {
  return (
    <main>
      <header className="mx-auto flex max-w-5xl items-center justify-between px-6 py-6">
        <span className="text-lg font-semibold">{site.name}</span>
        <a href="#contact" className="rounded-full bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-700">
          {site.cta}
        </a>
      </header>

      <section className="mx-auto max-w-5xl px-6 py-20 sm:py-28">
        <h1 className="max-w-3xl text-4xl font-semibold tracking-tight sm:text-6xl">{site.name}</h1>
        <p className="mt-6 max-w-2xl text-lg text-stone-600">{site.description}</p>
      </section>

      <section className="mx-auto grid max-w-5xl gap-6 px-6 pb-24 sm:grid-cols-3">
        {site.sections.map((s) => (
          <div key={s.title} className="rounded-2xl border border-stone-200 bg-white p-6">
            <h2 className="font-semibold">{s.title}</h2>
            <p className="mt-2 text-sm text-stone-600">{s.body}</p>
          </div>
        ))}
      </section>

      <footer id="contact" className="border-t border-stone-200">
        <div className="mx-auto max-w-5xl px-6 py-10 text-sm text-stone-500">
          © {new Date().getFullYear()} {site.name}
        </div>
      </footer>
    </main>
  );
}
`;

const NOT_FOUND = `import Link from "next/link";

export default function NotFound() {
  return (
    <main className="mx-auto max-w-xl px-6 py-32 text-center">
      <h1 className="text-3xl font-semibold">Page not found</h1>
      <p className="mt-4 text-stone-600">That page doesn't exist.</p>
      <Link href="/" className="mt-8 inline-block underline">
        Go to the home page
      </Link>
    </main>
  );
}
`;

const GLOBALS = `@import "tailwindcss";
`;

const POSTCSS = `const config = {
  plugins: {
    "@tailwindcss/postcss": {},
  },
};

export default config;
`;

const NEXT_CONFIG = `import type { NextConfig } from "next";

const nextConfig: NextConfig = {};

export default nextConfig;
`;

const SUPABASE_CLIENT = `// Browser-side Supabase client. Returns null until Magic has connected the
// database (the keys arrive in Vercel's environment settings automatically).
import { createBrowserClient } from "@supabase/ssr";

export function createClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) return null;
  return createBrowserClient(url, key);
}
`;

const SUPABASE_SERVER = `// Server-side Supabase client bound to the visitor's session cookies.
// Row-level security applies: it can only read what the signed-in user may read.
import { cookies } from "next/headers";
import { createServerClient } from "@supabase/ssr";

export async function createClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) return null;
  const cookieStore = await cookies();
  return createServerClient(url, key, {
    cookies: {
      getAll: () => cookieStore.getAll(),
      setAll: (list) => {
        try {
          list.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
        } catch {
          // Called from a Server Component: cookies are read-only there.
        }
      },
    },
  });
}
`;

function envExample(i: StarterInput): string {
  const lines = ["# Copy to .env.local for local development. Never commit real values.", "# Magic Setup fills these in on Vercel for you.", ""];
  if (i.plan.features.database || i.plan.features.auth) {
    lines.push("NEXT_PUBLIC_SUPABASE_URL=", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=", "");
  }
  if (i.plan.features.email) lines.push("# Server only", "RESEND_API_KEY=", "");
  if (i.plan.features.payments) lines.push("# Server only (optional Stripe)", "STRIPE_SECRET_KEY=", "");
  return lines.join("\n");
}

// ── Docs ─────────────────────────────────────────────────────────────────────

function stackLines(i: StarterInput): string[] {
  const f = i.plan.features;
  return [
    "- **Next.js** (App Router) with **TypeScript** and **Tailwind CSS**",
    "- **GitHub** stores the code and its history",
    "- **Vercel** hosts the website and deploys every push to `main`",
    ...(f.database || f.auth ? [`- **Supabase** for the database${f.auth ? " and user accounts" : ""}, with row-level security`] : []),
    ...(f.email ? ["- **Resend** sends the website's emails"] : []),
    ...(f.payments ? ["- **Stripe** (optional) for payments"] : []),
  ];
}

function readme(i: StarterInput): string {
  const name = plain(i.name, 80);
  return `# ${name}

${plain(i.description, 500) || "A new website, set up with Magic Setup."}

## Built with

${stackLines(i).join("\n")}

## Working on it

The easiest way: open Claude with the **Magic Setup** connector and say
**"Magic Context"** to load this project, then describe what you want changed.

To run it on your own computer:

\`\`\`bash
npm install
npm run dev
\`\`\`

Then open http://localhost:3000.

## Where things are

| Path | What |
|---|---|
| \`lib/site.ts\` | The website's words: name, description, sections |
| \`app/page.tsx\` | The home page layout |
| \`app/layout.tsx\` | Page title and shared layout |
| \`docs/\` | How the project is put together |

Set up by [Magic Setup](https://guestlistsocial.com/magic).
`;
}

function claudeMd(i: StarterInput): string {
  const f = i.plan.features;
  return `# Working on ${plain(i.name, 80)}

Instructions for Claude (and any AI assistant) working in this repository.

## The person you're helping
The owner may be a beginner. Explain changes in plain English, make one change
at a time, and say what to check in the browser afterwards.

## Project
${plain(i.description, 500) || "See docs/PROJECT_CONTEXT.md."}

## Stack
${stackLines(i).join("\n")}

## Rules
- Website copy lives in \`lib/site.ts\`; prefer editing it over hard-coding text in components.
- Keep TypeScript strict. Run \`npm run typecheck\` and \`npm run build\` before committing.
- Never commit secrets. Keys live in Vercel's environment settings, managed by Magic Setup;
  \`.env.example\` lists names only.
${f.database || f.auth ? "- Every database table must have row-level security enabled with explicit policies.\n- Use `lib/supabase/server.ts` in server code and `lib/supabase/client.ts` in the browser. Never use a service-role key in browser code.\n" : ""}- Pushing to \`main\` deploys to production. Use a branch for anything risky.
- Record important decisions in \`docs/PROJECT_CONTEXT.md\` (or with the Magic tool
  \`magic_update_project_context\`).

## Magic Setup
This project was created by Magic Setup. Infrastructure (GitHub, Vercel${f.database || f.auth ? ", Supabase" : ""}${f.email ? ", Resend" : ""})
is managed through the Magic Setup connector: ask "Magic Status", "Magic Check" or "Magic Deploy".
`;
}

function agentsMd(i: StarterInput): string {
  return `# AGENTS.md

Guidance for coding agents. See CLAUDE.md for the full rules. The short version:

- Install: \`npm install\` · Dev: \`npm run dev\` · Check: \`npm run typecheck && npm run build\`
- Copy lives in \`lib/site.ts\`. Pages live in \`app/\`.
- No secrets in the repo. Environment variables are listed in \`.env.example\`.
- \`main\` deploys to production on ${plain(i.name, 80)}'s Vercel project.
`;
}

function architectureMd(i: StarterInput): string {
  return `# Architecture

Template: **${i.plan.templateLabel}** (\`${i.plan.template}\`)

${stackLines(i).join("\n")}

## Request flow
Visitors reach Vercel's global network, which serves pages rendered by Next.js.
${i.plan.features.database || i.plan.features.auth ? "Server code talks to Supabase with the visitor's session; row-level security decides what each person can see.\n" : "There is no database: the site is fast, simple and cheap to run.\n"}
## Services
${i.plan.services
  .filter((s) => s.necessity !== "not_needed")
  .map((s) => `- **${s.provider}** (${s.necessity}): ${plain(s.reason, 300)}`)
  .join("\n")}
`;
}

function databaseMd(i: StarterInput): string {
  if (!(i.plan.features.database || i.plan.features.auth)) {
    return `# Database

This website doesn't use a database yet. If you later need accounts, bookings or
saved data, ask Magic Setup to add Supabase.
`;
  }
  return `# Database

Supabase (Postgres). Magic Setup creates the project and adds its keys to Vercel.

## Rules
- Row-level security is **on** for every table, with explicit policies.
- Schema changes are migrations, reviewed before they're applied
  (Magic: "plan a database change").
- The browser uses the publishable key only. Secret keys stay server-side.

## Tables
None yet. Tables are documented here as they're added.
`;
}

function deploymentMd(i: StarterInput): string {
  const domain = i.plan.domain ? `\`${plain(i.plan.domain, 253)}\`` : "a free `.vercel.app` address (add your own domain any time)";
  return `# Deployment

- Hosting: Vercel. Every push to \`main\` deploys to production. Pushes to other
  branches get a preview URL.
- Address: ${domain}.
- Environment variables are managed by Magic Setup in Vercel's settings. See
  \`.env.example\` for the names.
- Roll back: in Vercel's dashboard choose an earlier deployment, or ask Magic
  ("Magic Deploy", then roll back, which asks for your approval first).
`;
}

function contextMd(i: StarterInput): string {
  return `# Project context

Kept in sync with Magic Setup's project notes. Claude reads this at the start
of a session.

## Summary
${plain(i.description, 1000) || "(not written yet)"}

## Plan
${i.plan.summary.map((s) => `- ${plain(s, 300)}`).join("\n")}

## Decisions
- Started from Magic Setup's "${i.plan.templateLabel}" starter.

## Known issues
(none yet)

## Outstanding tasks
- Replace the placeholder text in \`lib/site.ts\` with real content.
`;
}

/** Every file of the starter, keyed by path. */
export function renderStarter(i: StarterInput): StarterFiles {
  const files: StarterFiles = {
    "package.json": packageJson(i),
    "tsconfig.json": TSCONFIG,
    "next.config.ts": NEXT_CONFIG,
    "postcss.config.mjs": POSTCSS,
    ".gitignore": GITIGNORE,
    ".env.example": envExample(i),
    "app/layout.tsx": LAYOUT,
    "app/page.tsx": PAGE,
    "app/not-found.tsx": NOT_FOUND,
    "app/globals.css": GLOBALS,
    "lib/site.ts": siteTs(i),
    "README.md": readme(i),
    "CLAUDE.md": claudeMd(i),
    "AGENTS.md": agentsMd(i),
    "docs/ARCHITECTURE.md": architectureMd(i),
    "docs/DATABASE.md": databaseMd(i),
    "docs/DEPLOYMENT.md": deploymentMd(i),
    "docs/PROJECT_CONTEXT.md": contextMd(i),
  };
  if (i.plan.features.database || i.plan.features.auth) {
    files["lib/supabase/client.ts"] = SUPABASE_CLIENT;
    files["lib/supabase/server.ts"] = SUPABASE_SERVER;
  }
  return files;
}

/** A GitHub-valid repository name from a project slug. */
export function repositoryName(slug: string): string {
  const n = slug
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 90);
  return n && n !== "." && n !== ".." ? n : "my-website";
}
