import "server-only";

// Best-effort nudge to the Modal worker so new work starts within seconds.
// Correctness never depends on this: Supabase cron (video-dispatch, every
// minute) pokes the same URL whenever jobs are waiting, and the worker claims
// jobs atomically, so a duplicate poke is harmless.
export async function pokeVideoWorker(): Promise<void> {
  const url = process.env.VIDEO_WORKER_DISPATCH_URL;
  const secret = process.env.VIDEO_WORKER_SECRET;
  if (!url || !secret) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(4000),
      cache: "no-store",
    });
  } catch {
    // The cron will pick it up.
  }
}
