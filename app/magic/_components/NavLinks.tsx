"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export function NavLinks({ links, className = "mg-nav" }: { links: { href: string; label: string; exact?: boolean }[]; className?: string }) {
  const path = usePathname();
  return (
    <nav className={className} aria-label="Magic Setup">
      {links.map((l) => {
        const active = l.exact ? path === l.href : path === l.href || path.startsWith(`${l.href}/`);
        return (
          <Link key={l.href} href={l.href} aria-current={active ? "page" : undefined}>
            {l.label}
          </Link>
        );
      })}
    </nav>
  );
}
