// Hero illustration: Claude → Magic → the four core platforms, with data
// flowing along the connections. Pure SVG + CSS; motion respects
// prefers-reduced-motion (see magic.css).

const NODES = [
  { id: "github", label: "GitHub", sub: "Code", x: 400, y: 70, color: "#1d1c1a", delay: 0.6 },
  { id: "vercel", label: "Vercel", sub: "Hosting & domains", x: 440, y: 205, color: "#1d1c1a", delay: 1.1 },
  { id: "supabase", label: "Supabase", sub: "Database & logins", x: 420, y: 340, color: "#0e7a5a", delay: 1.6 },
  { id: "resend", label: "Resend", sub: "Email", x: 360, y: 455, color: "#6b5bd6", delay: 2.1 },
];

export function ConnectionDiagram() {
  const hub = { x: 230, y: 262 };
  return (
    <div className="mg-diagram" role="img" aria-label="Claude talks to Magic Setup, which connects GitHub, Vercel, Supabase and Resend for you.">
      <svg viewBox="0 0 560 520" fill="none">
        {/* Claude → Magic */}
        <path d={`M70 262 L${hub.x - 46} ${hub.y}`} stroke="#d8d3c8" strokeWidth="1.5" />
        <path className="mg-flow" d={`M70 262 L${hub.x - 46} ${hub.y}`} stroke="#9a4a1f" strokeWidth="1.5" />
        {NODES.map((n, i) => {
          const d = `M${hub.x + 44} ${hub.y} C ${hub.x + 120} ${hub.y}, ${n.x - 120} ${n.y}, ${n.x - 58} ${n.y}`;
          return (
            <g key={n.id}>
              <path d={d} stroke="#d8d3c8" strokeWidth="1.5" />
              <path className={`mg-flow${i % 2 ? " slow" : ""}`} d={d} stroke={n.color} strokeOpacity="0.75" strokeWidth="1.5" />
            </g>
          );
        })}

        {/* Claude */}
        <g>
          <rect x="18" y="232" width="56" height="60" rx="14" fill="#fff" stroke="#e6e2d9" />
          <text x="46" y="268" textAnchor="middle" fontSize="20" fontWeight="700" fill="#9a4a1f">C</text>
          <text x="46" y="314" textAnchor="middle" fontSize="12" fill="#55524c">Claude</text>
        </g>

        {/* Magic hub */}
        <circle className="mg-node-pulse" cx={hub.x} cy={hub.y} r="64" fill="#0e7a5a" />
        <circle cx={hub.x} cy={hub.y} r="46" fill="#1d1c1a" />
        <g transform={`translate(${hub.x - 14} ${hub.y - 14}) scale(1.75)`}>
          <circle cx="3" cy="8" r="2" fill="#fff" />
          <circle cx="13" cy="3.5" r="1.6" fill="#8fd9bd" />
          <circle cx="13" cy="12.5" r="1.6" fill="#b9b0f0" />
          <path d="M4.8 7.2 11.4 4M4.8 8.8l6.6 3.2" stroke="#fff" strokeWidth="1.2" strokeLinecap="round" />
        </g>
        <text x={hub.x} y={hub.y + 72} textAnchor="middle" fontSize="13" fontWeight="600" fill="#1d1c1a">Magic Setup</text>

        {NODES.map((n) => (
          <g key={n.id}>
            <rect x={n.x - 56} y={n.y - 26} width="150" height="52" rx="12" fill="#fff" stroke="#e6e2d9" />
            <text x={n.x - 40} y={n.y - 3} fontSize="14" fontWeight="600" fill="#1d1c1a">{n.label}</text>
            <text x={n.x - 40} y={n.y + 14} fontSize="11.5" fill="#8a867e">{n.sub}</text>
            <g className="mg-check" style={{ animationDelay: `${n.delay}s` }}>
              <circle cx={n.x + 74} cy={n.y} r="9" fill="#e4f2ec" />
              <path d={`M${n.x + 70} ${n.y} l3 3 l5 -6`} stroke="#0e7a5a" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </g>
          </g>
        ))}
      </svg>
    </div>
  );
}
