import Link from "next/link";

export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <span className="mg-brand-mark" style={{ width: size, height: size }} aria-hidden="true">
      <svg width={size * 0.58} height={size * 0.58} viewBox="0 0 16 16" fill="none">
        <circle cx="3" cy="8" r="2" fill="#fff" />
        <circle cx="13" cy="3.5" r="1.6" fill="#8fd9bd" />
        <circle cx="13" cy="12.5" r="1.6" fill="#b9b0f0" />
        <path d="M4.8 7.2 11.4 4M4.8 8.8l6.6 3.2" stroke="#fff" strokeWidth="1.2" strokeLinecap="round" />
      </svg>
    </span>
  );
}

export function Brand({ href = "/magic" }: { href?: string }) {
  return (
    <Link href={href} className="mg-brand">
      <BrandMark />
      <span>Magic Setup</span>
    </Link>
  );
}

const GLYPHS: Record<string, { letter: string; bg: string; fg: string }> = {
  github: { letter: "G", bg: "#1d1c1a", fg: "#fff" },
  vercel: { letter: "▲", bg: "#000", fg: "#fff" },
  supabase: { letter: "S", bg: "#e4f2ec", fg: "#0a5c44" },
  resend: { letter: "R", bg: "#efecfb", fg: "#4b3fb0" },
  stripe: { letter: "$", bg: "#f1eee7", fg: "#55524c" },
  claude: { letter: "C", bg: "#f6e7dc", fg: "#9a4a1f" },
};

/** Neutral monogram for a platform. We use names, not third-party logo artwork. */
export function ProviderGlyph({ id, size = 28 }: { id: string; size?: number }) {
  const g = GLYPHS[id] ?? { letter: id.slice(0, 1).toUpperCase(), bg: "#f1eee7", fg: "#55524c" };
  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.28),
        background: g.bg,
        color: g.fg,
        display: "inline-grid",
        placeItems: "center",
        fontSize: Math.round(size * 0.46),
        fontWeight: 700,
        flex: "none",
      }}
    >
      {g.letter}
    </span>
  );
}
