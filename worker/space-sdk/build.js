// Client bundler for the standalone port (@hatch/space-sdk/build).
//
// Invoked from the repo's client/build.mjs:
//
//   import { buildClient } from "@hatch/space-sdk/build";
//   await buildClient();
//
// Bundles client/index.html to client/dist/ with Bun: production
// NODE_ENV (React's dev-only paths are tree-shaken out), minified,
// with the Tailwind plugin the stylesheet imports need. This is the
// standalone counterpart of the Muse SDK's build step — same entry,
// same output folder, so wrangler.toml's [assets] directory and the
// Cloudflare build command (`bun run build`) work unchanged.

import { rm } from "node:fs/promises";
import tailwindPlugin from "bun-plugin-tailwind";

const ENTRY = "./client/index.html";
const OUTDIR = "./client/dist";

export async function buildClient(_options = {}) {
  if (typeof Bun === "undefined" || typeof Bun.build !== "function") {
    throw new Error("buildClient() must run under Bun");
  }
  await rm(OUTDIR, { force: true, recursive: true });
  const result = await Bun.build({
    entrypoints: [ENTRY],
    outdir: OUTDIR,
    minify: true,
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      __HATCH_SPACE_PLATFORM_VERSION__: JSON.stringify(0),
    },
    naming: {
      asset: "assets/[name]-[hash].[ext]",
      chunk: "assets/[name]-[hash].[ext]",
      entry: "[name].[ext]",
    },
    plugins: [tailwindPlugin],
  });
  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }
    throw new Error("buildClient() failed; see logged diagnostics");
  }
}
