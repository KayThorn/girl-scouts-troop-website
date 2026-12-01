// Host-side privileged functions for the troop site.
//
// Portable action code (server/src/actions.ts) runs without file-system
// access; the one thing it cannot do for itself is read this site's own
// source files for the migration transfer package (Admin → Migration) —
// the package that carries the site's real code to Kayla's GitHub repo
// for the Cloudflare move. That read happens here: this module is
// bundled separately and run by the host with real file access, and
// actions.ts reaches it only through the contract descriptor below
// (which the build generates into server/.generated/privileged.contract
// for the portable side to import as "@space/privileged").
//
// The handler serves fixed file sets only — the caller picks one of
// three parts and can never name a path — and it reads only under a
// root that provably is this site's folder (the root must contain the
// site's client and server entry files). Nothing outside those sets
// can be read through this contract: no database, no member data, no
// config or credential files. The only caller is the admin-only
// migration action.

import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

export const privileged = definePrivilegedContracts({
  readSourceFiles: {
    request: z.object({
      root: z.string().max(1000),
      part: z.enum(["client", "server", "root"]),
    }),
    response: z.object({
      rootUsed: z.string(),
      files: z.array(z.object({ path: z.string(), text: z.string() })),
      missing: z.array(z.string()),
    }),
    timeoutMs: 30000,
  },
});

type SourcePart = "client" | "server" | "root";

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function listDir(root: string, relDir: string): Promise<string[]> {
  try {
    const entries = await readdir(join(root, relDir), { withFileTypes: true });
    return entries
      .filter((e) => e.isFile())
      .map((e) => `${relDir}/${e.name}`)
      .sort();
  } catch {
    return [];
  }
}

// The root the action suggests (its own spaceDir) is tried first; the
// other candidates cover the host running this bundle from a different
// working directory. A candidate only counts when the site's two entry
// files are actually there.
async function findSiteRoot(requested: string): Promise<string | null> {
  const candidates: string[] = [];
  const add = (c: string | undefined) => {
    if (c && !candidates.includes(c)) candidates.push(c);
  };
  add(requested);
  add(process.env.HATCH_SPACE_DIR);
  // This file is bundled to <site folder>/server/dist/privileged.js.
  add(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
  add(process.cwd());
  for (const root of candidates) {
    const app = await readText(join(root, "client/src/App.tsx"));
    const actions = await readText(join(root, "server/src/actions.ts"));
    if (app !== null && actions !== null) return root;
  }
  return null;
}

async function partPaths(root: string, part: SourcePart): Promise<string[]> {
  if (part === "client") {
    const src = await listDir(root, "client/src");
    return [...src, "client/build.mjs", "client/index.html", "client/tsconfig.json"];
  }
  if (part === "server") {
    const src = await listDir(root, "server/src");
    return [
      ...src,
      "server/tsconfig.json",
      "server/.generated/privileged.contract.ts",
    ];
  }
  const drizzle = (await listDir(root, "drizzle")).filter((p) => p.endsWith(".sql"));
  return [
    ...drizzle,
    "drizzle/meta/_journal.json",
    "tsconfig.base.json",
    "bunfig.toml",
    "bun.lock",
  ];
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async readSourceFiles(args) {
    const root = await findSiteRoot(args.root);
    if (!root) {
      throw new Error(
        "The site's source files couldn't be found on this host, so the code package can't be built here.",
      );
    }
    const paths = await partPaths(root, args.part);
    const files: Array<{ path: string; text: string }> = [];
    const missing: string[] = [];
    for (const rel of paths) {
      const text = await readText(join(root, rel));
      if (text === null) missing.push(rel);
      else files.push({ path: rel, text });
    }
    return { rootUsed: root, files, missing };
  },
});
