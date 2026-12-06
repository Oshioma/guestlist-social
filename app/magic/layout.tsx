import type { Metadata } from "next";
import "./magic.css";

export const metadata: Metadata = {
  title: { default: "Magic Setup: from idea to live website", template: "%s · Magic Setup" },
  description:
    "Connect Magic Setup to Claude and let it handle GitHub, hosting, databases, domains and email, so you can start building your website straight away.",
  openGraph: {
    title: "Magic Setup: From idea to live website. Just say Magic.",
    description:
      "Connect Magic to Claude and let us handle GitHub, hosting, databases, domains, emails and everything else you need to start building.",
    type: "website",
  },
};

export default function MagicRootLayout({ children }: { children: React.ReactNode }) {
  return <div className="mg">{children}</div>;
}
