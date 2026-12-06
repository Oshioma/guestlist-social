import Link from "next/link";
import { Brand } from "./Brand";

export function LandingNav({ signedIn }: { signedIn: boolean }) {
  return (
    <header className="mg-container mg-land-nav">
      <Brand />
      <nav aria-label="Sections">
        <a href="/magic#how">How it works</a>
        <a href="/magic#pricing">Pricing</a>
        <a href="/magic#security">Security</a>
        <Link href="/magic/help">Help</Link>
      </nav>
      <div className="mg-row" style={{ marginLeft: "auto" }}>
        {signedIn ? (
          <Link href="/magic/dashboard" className="mg-btn mg-btn-primary mg-btn-sm">
            Open dashboard
          </Link>
        ) : (
          <>
            <Link href="/magic/sign-in" className="mg-btn mg-btn-ghost mg-btn-sm">
              Sign in
            </Link>
            <Link href="/magic/start" className="mg-btn mg-btn-primary mg-btn-sm">
              Get started free
            </Link>
          </>
        )}
      </div>
    </header>
  );
}
