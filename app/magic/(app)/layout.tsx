import Link from "next/link";
import { Brand } from "../_components/Brand";
import { NavLinks } from "../_components/NavLinks";
import { ModeToggle } from "../_components/ModeToggle";
import { requireMagicContext, isMagicPlatformAdmin } from "@/lib/magic/server/context";

export const dynamic = "force-dynamic";

export default async function MagicAppLayout({ children }: { children: React.ReactNode }) {
  const ctx = await requireMagicContext();
  const isAdmin = await isMagicPlatformAdmin(ctx.user.id);

  const links = [
    { href: "/magic/dashboard", label: "Dashboard" },
    { href: "/magic/projects", label: "Websites" },
    { href: "/magic/connect", label: "Connections" },
    { href: "/magic/claude", label: "Claude" },
    { href: "/magic/help", label: "Help" },
    ...(isAdmin ? [{ href: "/magic/admin", label: "Admin" }] : []),
  ];

  return (
    <>
      <header className="mg-topbar">
        <div className="mg-container mg-topbar-inner">
          <Brand href="/magic/dashboard" />
          <NavLinks links={links} />
          <div className="mg-topbar-right">
            <span className="mg-hide-sm">
              <ModeToggle mode={ctx.mode} />
            </span>
            <details style={{ position: "relative" }}>
              <summary className="mg-btn mg-btn-sm mg-btn-ghost" style={{ listStyle: "none" }}>
                {ctx.accountName}
                <span className="sr-only"> — account menu</span>
              </summary>
              <div
                className="mg-panel"
                style={{ position: "absolute", right: 0, top: 40, minWidth: 220, padding: 6, boxShadow: "var(--shadow)", zIndex: 30 }}
              >
                <div className="mg-faint" style={{ padding: "6px 10px" }}>
                  {ctx.user.email}
                  <br />
                  {ctx.plan.name} plan · {ctx.role}
                </div>
                <Link href="/magic/settings" className="mg-btn mg-btn-ghost mg-btn-sm" style={{ width: "100%", justifyContent: "flex-start" }}>
                  Settings
                </Link>
                <Link href="/magic/billing" className="mg-btn mg-btn-ghost mg-btn-sm" style={{ width: "100%", justifyContent: "flex-start" }}>
                  Plan and billing
                </Link>
                <form action="/magic/sign-out" method="post">
                  <button type="submit" className="mg-btn mg-btn-ghost mg-btn-sm" style={{ width: "100%", justifyContent: "flex-start" }}>
                    Sign out
                  </button>
                </form>
              </div>
            </details>
          </div>
        </div>
      </header>
      <main className="mg-main">
        <div className="mg-container">{children}</div>
      </main>
    </>
  );
}
