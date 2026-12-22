import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // PGlite resolves its wasm/data files from import.meta.url; bundling breaks that (local dev DB).
  serverExternalPackages: ["@electric-sql/pglite"],
};

export default nextConfig;
