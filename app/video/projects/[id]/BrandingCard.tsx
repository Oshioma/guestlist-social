"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { BRAND_FONT_LABEL, type BrandKitView } from "@/lib/video/types";
import { saveProjectBranding } from "../../actions";
import { Toggle } from "../../_components/ProjectForm";
import { Card } from "../../_components/ui";

// Saves as soon as it changes (no typing, so no draft needed).
export default function BrandingCard({
  projectId,
  enabled,
  kit,
  clientName,
}: {
  projectId: string;
  enabled: boolean;
  kit: BrandKitView;
  clientName: string;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const clientLink = `/video/clients/${kit.client_id}`;
  const parts = [
    kit.logo_path && kit.watermark ? "logo in the corner" : null,
    kit.primary_color || kit.accent_color ? "brand colours" : null,
    kit.font !== "classic" ? BRAND_FONT_LABEL[kit.font].split(" (")[0].toLowerCase() + " font" : null,
    kit.end_card && (kit.logo_path || kit.end_card_text.trim()) ? "end card" : null,
  ].filter(Boolean);

  return (
    <Card className="space-y-3">
      <h2 className="text-base font-semibold">Branding</h2>
      {!kit.exists || parts.length === 0 ? (
        <p className="text-sm text-zinc-500">
          {clientName} has no brand kit yet.{" "}
          <Link href={clientLink} className="font-medium text-zinc-900 underline">
            Set one up
          </Link>{" "}
          to add their logo, colours and an end card.
        </p>
      ) : (
        <>
          <Toggle
            checked={enabled}
            onChange={(v) =>
              !pending &&
              start(async () => {
                setError(null);
                const r = await saveProjectBranding({ projectId, enabled: v });
                if (!r.ok) setError(r.error);
              })
            }
            label={`Use ${clientName}'s branding`}
            hint={parts.join(", ").replace(/^./, (c) => c.toUpperCase()) + "."}
          />
          <div className="flex items-center gap-3">
            {kit.logo_url && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={kit.logo_url} alt="" className="h-8 max-w-24 object-contain" />
            )}
            {[kit.primary_color, kit.accent_color].filter(Boolean).map((c) => (
              <span
                key={c}
                title={c as string}
                className="h-5 w-5 rounded-full ring-1 ring-zinc-200"
                style={{ background: c as string }}
              />
            ))}
            <Link href={clientLink} className="ml-auto text-xs font-medium text-zinc-600 hover:text-zinc-900">
              Edit brand kit
            </Link>
          </div>
        </>
      )}
      {error && <p className="text-xs text-rose-700">{error}</p>}
    </Card>
  );
}
