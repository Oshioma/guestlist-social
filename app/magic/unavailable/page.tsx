import Link from "next/link";
import { Brand } from "../_components/Brand";

export const metadata = { title: "Temporarily unavailable" };

// Shown when the Magic database schema isn't deployed (or the account can't be
// loaded). Deliberately generic: no internal detail is exposed.
export default function MagicUnavailable() {
  return (
    <div className="mg-auth">
      <header className="mg-container mg-land-nav">
        <Brand />
      </header>
      <main className="mg-container">
        <div className="mg-panel mg-auth-card">
          <h1>We're finishing some setup</h1>
          <p className="mg-muted" style={{ marginTop: 8 }}>
            Your Magic Setup dashboard isn't available right now. Nothing is wrong with your account or your websites.
            Please try again shortly.
          </p>
          <div className="mg-row" style={{ marginTop: 18 }}>
            <Link href="/magic/dashboard" className="mg-btn mg-btn-primary">
              Try again
            </Link>
            <Link href="/magic" className="mg-btn">
              Back to home
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}
