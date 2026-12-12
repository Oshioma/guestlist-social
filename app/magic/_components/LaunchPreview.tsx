/** Landing-only launch preview. It illustrates the completed flow; it does not
 * claim that any visitor's accounts are connected or make provider requests. */
const STEPS = [
  ["Connect to Claude", "Add the Magic connector"],
  ["Link GitHub", "Create and set up your repository"],
  ["Set up Vercel", "Configure hosting and deployment"],
  ["Create Supabase database", "Set up your data and logins"],
  ["Configure emails", "Connect transactional email"],
  ["Launch your website", "Deploy and go live"],
] as const;

export function LaunchPreview() {
  return (
    <div className="mg-launch-preview" aria-label="Illustration of Magic Setup's website launch checklist">
      <div className="mg-launch-heading">
        <div className="mg-launch-identity"><span className="mg-sparkle" aria-hidden="true">✦</span><strong>Magic Setup</strong></div>
        <span className="mg-launch-status"><span aria-hidden="true" /> Example</span>
      </div>
      <ol className="mg-launch-steps">
        {STEPS.map(([name, description], index) => (
          <li key={name} style={{ animationDelay: `${index * 110}ms` }}>
            <span className="mg-launch-check" aria-hidden="true">✓</span>
            <div><strong>{name}</strong><span>{description}</span></div>
          </li>
        ))}
      </ol>
      <div className="mg-launch-success"><span aria-hidden="true">✓</span><strong>Your website is live!</strong><span aria-hidden="true">↗</span></div>
      <span className="mg-launch-sparkle mg-launch-sparkle-a" aria-hidden="true">✦</span>
      <span className="mg-launch-sparkle mg-launch-sparkle-b" aria-hidden="true">✳</span>
    </div>
  );
}
