import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Pin each browser to the deployment it loaded. Without this, the first
  // deploy after a tab is opened invalidates that tab's server action ids —
  // the next button click posts an action the new deployment has never heard
  // of, and Next recovers by reloading the route, which looks exactly like
  // "I clicked create and came back to an empty form".
  // Requires Skew Protection to be enabled for the project in Vercel; the env
  // var is absent locally, where this is simply inert.
  deploymentId: process.env.VERCEL_DEPLOYMENT_ID,

  async headers() {
    // Magic Setup pages and APIs. No script-src rules (Next's inline bootstrap
    // would need nonces); these block framing, plugin content, base-tag
    // hijacking, MIME sniffing and referrer leaks. Later rules win for the
    // same header, so the stricter OAuth rule below overrides these.
    const magicSecurity = [
      { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
    ];
    return [
      { source: "/magic", headers: magicSecurity },
      { source: "/magic/:path*", headers: magicSecurity },
      { source: "/api/magic/:path*", headers: magicSecurity },
      {
        // Magic Setup's OAuth consent screen must never render inside another
        // site's frame (clickjacking an "Approve" click).
        source: "/magic/oauth/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
    ];
  },

  async rewrites() {
    return [
      {
        source: "/app",
        destination: "/admin-panel",
      },
      {
        source: "/app/:path*",
        destination: "/admin-panel/:path*",
      },
      // Magic Setup MCP connector: OAuth discovery documents. The well-known
      // segment is inserted before the resource / issuer path (RFC 9728 §3.1,
      // RFC 8414 §3.1), so these never claim the whole domain's metadata.
      {
        source: "/.well-known/oauth-protected-resource/api/magic/mcp",
        destination: "/api/magic/oauth/protected-resource",
      },
      {
        source: "/.well-known/oauth-authorization-server/api/magic/oauth",
        destination: "/api/magic/oauth/metadata",
      },
    ];
  },
};

export default nextConfig;
