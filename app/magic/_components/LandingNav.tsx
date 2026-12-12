import "../landing-refresh.css";
import Link from "next/link";
import { Brand } from "./Brand";

export function LandingNav({ signedIn }: { signedIn: boolean }) {
  return (
    <header className="mg-land-header">
      <div className="mg-container mg-land-nav">
        <Brand />
        <span className="mg-brand-credit">by Guestlist Social</span>
        <nav aria-label="Page sections">
          <a href="/magic#how">How it works</a>
          <a href="/magic#platforms">What you get</a>
          <a href="/magic#pricing">Pricing</a>
          <a href="/magic#features">Features</a>
          <a href="/magic#faq">FAQ</a>
        </nav>
        <div className="mg-row mg-land-actions">
          {signedIn ? (
            <Link href="/magic/dashboard" className="mg-btn mg-btn-primary mg-btn-sm">
              Open dashboard <span aria-hidden="true">✦</span>
            </Link>
          ) : (
            <>
              <Link href="/magic/sign-in" className="mg-btn mg-btn-sm">Sign in</Link>
              <Link href="/magic/start" className="mg-btn mg-btn-primary mg-btn-sm">
                Run Magic <span aria-hidden="true">✦</span>
              </Link>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
