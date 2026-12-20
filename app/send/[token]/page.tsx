import type { Metadata } from "next";
import { findActiveLink } from "@/lib/video/uploadLinks";
import SendForm from "./SendForm";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Send your footage", robots: { index: false, follow: false } };

// Public upload page for an upload link. No sign-in: the link is the key.
export default async function SendFootage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const link = await findActiveLink(token);

  return (
    <main className="min-h-screen bg-zinc-50 px-4 py-10 text-zinc-900">
      <div className="mx-auto max-w-xl space-y-6">
        {link ? (
          <>
            <div>
              <h1 className="text-3xl font-semibold tracking-tight">Send your footage</h1>
              <p className="mt-2 text-lg text-zinc-600">
                {link.label || link.client_name ? `For ${link.label || link.client_name}. ` : ""}
                Name your video and add your clips. We&apos;ll turn them into a finished video.
              </p>
            </div>
            <SendForm token={token} renderedAt={Date.now()} siteKey={process.env.TURNSTILE_SECRET_KEY && process.env.CAPTCHA_PROVIDER?.trim().toLowerCase() !== "none" ? process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? null : null} />
          </>
        ) : (
          <div className="rounded-2xl border border-zinc-200 bg-white p-8 text-center">
            <h1 className="text-2xl font-semibold">This link isn&apos;t working</h1>
            <p className="mt-2 text-lg text-zinc-600">It may have been switched off. Ask the person who sent it for a new one.</p>
          </div>
        )}
      </div>
    </main>
  );
}
