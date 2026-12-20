"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

// Re-checks progress every 30 seconds while the page is open and visible.
export default function WatchRefresh() {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, 30_000);
    return () => clearInterval(t);
  }, [router]);
  return null;
}
