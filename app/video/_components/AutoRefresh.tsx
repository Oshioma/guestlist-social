"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

// Re-fetches the server component while background work is in progress, so
// status updates appear without a manual reload. Stops when nothing is active.
export default function AutoRefresh({ active, everyMs = 5000 }: { active: boolean; everyMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, everyMs);
    return () => clearInterval(t);
  }, [active, everyMs, router]);
  return null;
}
