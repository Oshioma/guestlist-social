import Link from "next/link";
import type { Metadata } from "next";
import { requireVideoStaff } from "@/lib/video/server";

export const metadata: Metadata = { title: "Video editor · Guestlist Social" };

export default async function VideoLayout({ children }: { children: React.ReactNode }) {
  const access = await requireVideoStaff();
  return (
    <div className="min-h-screen bg-zinc-50 text-zinc-900">
      <header className="sticky top-0 z-20 border-b border-zinc-200 bg-white/90 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-6 px-4">
          <Link href="/video" className="flex items-center gap-2 font-semibold tracking-tight">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-zinc-900 text-xs text-white">
              ▶
            </span>
            Video
          </Link>
          <nav className="flex items-center gap-1 text-sm">
            <NavLink href="/video">Projects</NavLink>
            <NavLink href="/video/clients">Clients</NavLink>
            <NavLink href="/video/styles">Styles</NavLink>
            <NavLink href="/video/music">Music</NavLink>
            {access.role === "admin" && <NavLink href="/video/costs">Costs</NavLink>}
          </nav>
          <Link href="/app/dashboard" className="ml-auto text-sm text-zinc-500 hover:text-zinc-900">
            ← Back to Guestlist
          </Link>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-8">{children}</main>
    </div>
  );
}

function NavLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="rounded-md px-3 py-1.5 text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900">
      {children}
    </Link>
  );
}
