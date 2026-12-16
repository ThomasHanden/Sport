import type { NextConfig } from "next";

// The browser itself then refuses to let the page contact anything but this app's own server.
const POLICY = [
  "default-src 'self'", `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "connect-src 'self'",
  "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
].join("; ");

const config: NextConfig = {
  // The database driver has a native part on the Mac, so it is loaded by Node instead of being bundled.
  serverExternalPackages: ["@libsql/client", "libsql"],
  poweredByHeader: false,
  headers: async () => [{
    source: "/:path*",
    headers: [{ key: "Content-Security-Policy", value: POLICY }, { key: "Referrer-Policy", value: "no-referrer" }, { key: "X-Content-Type-Options", value: "nosniff" }],
  }],
};

export default config;
