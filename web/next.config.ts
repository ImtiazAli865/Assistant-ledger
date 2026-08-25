import path from "path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  turbopack: {
    root: path.join(__dirname),
  },
  // Keep these un-bundled on the server:
  // - baileys does its own dynamic, try/catch-guarded requires for optional
  //   image libs (jimp/sharp) that only matter for media messages (we only
  //   ever send a PDF document), and bundling them makes Turbopack/webpack
  //   fail to resolve deps we don't have.
  // - pdfkit loads its built-in fonts from disk relative to its own
  //   __dirname at runtime; bundling rewrites that path and breaks it.
  serverExternalPackages: ["@whiskeysockets/baileys", "pdfkit"],
};

export default nextConfig;
