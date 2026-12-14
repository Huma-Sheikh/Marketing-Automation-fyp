/** @type {import("next").NextConfig} */
// By default the browser calls the API on its own origin (/api), and this
// rewrite forwards it to the backend. One public URL then serves the whole app
// (one tunnel, no CORS to get wrong). Set NEXT_PUBLIC_API_URL to a full URL
// instead when the frontend and backend are hosted apart (e.g. Vercel + Render).
const backend = (process.env.BACKEND_INTERNAL_URL || "http://localhost:3001").replace(/\/+$/, "");

const nextConfig = {
  reactStrictMode: true,
  experimental: {
    // Lead scraping and business search can take up to 2 minutes upstream.
    proxyTimeout: 180_000,
  },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${backend}/api/:path*` }];
  },
};
module.exports = nextConfig;
