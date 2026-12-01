/// <reference types="@cloudflare/workers-types" />
// Cloudflare Worker entry point for the Girl Scouts Troop Website —
// the ported backend: member logins and the troop database, running
// on the site's own hosting instead of Muse's.
//
// How requests flow:
//   - POST /actions → the site's actions (server/src/actions.ts — the
//     same file that runs on Muse hosting, unchanged), dispatched
//     below against the D1 database binding (env.DB). The client POSTs
//     { action, args } and reads back { data } on success or
//     { error } on failure — the same envelope the Muse runtime uses.
//   - GET /photos/<key> → a pickup person's photo from the R2 bucket
//     (env.PHOTOS), served only to that scout's family or an admin,
//     checked against the caller's session token (?t=…). Photo
//     uploads are on hold, so in practice this serves nothing yet.
//   - everything else → the built front end in client/dist, served as
//     static assets (env.ASSETS).
//
// The ctx the actions run against is built per call in makeCtx():
// ctx.db is a Drizzle instance over D1 (the schema is the repo's own
// server/src/schema.ts; the tables are created by the repo's drizzle/
// migrations), ctx.blobs is backed by the R2 bucket, and
// ctx.invalidateQueries() is reported back to the client in a
// response header so it refetches — the same signal Muse hosting
// sends. Two Muse-hosting services have no counterpart here and say
// so rather than failing silently: background agent tasks (only the
// one-time Daisy badge fetch used one; the badges are already in the
// data import) and model inference / media generation (nothing in
// the site's actions uses them today).

import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import type { Ctx } from "@hatch/space-sdk";
import { Actions } from "../server/src/actions";
import * as schema from "../server/src/schema";

export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  PHOTOS: R2Bucket;
}

const ACTION_BRAND = "@hatch/space-sdk/action/v1";

interface ZodIssue {
  path: Array<string | number>;
  message: string;
}

interface ActionDef {
  __brand: string;
  request: { parse: (value: unknown) => unknown };
  response: { parse: (value: unknown) => unknown };
  handler: (ctx: Ctx, args: never) => Promise<unknown>;
}

function isZodError(e: unknown): e is { issues: ZodIssue[] } {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { name?: unknown }).name === "ZodError" &&
    Array.isArray((e as { issues?: unknown }).issues)
  );
}

function zodSummary(e: { issues: ZodIssue[] }): string {
  const parts = e.issues.slice(0, 3).map((i) => {
    const path = i.path.join(".");
    return path ? `${path}: ${i.message}` : i.message;
  });
  return parts.join("; ").slice(0, 300);
}

function errorJson(status: number, message: string): Response {
  const single = message.replace(/\s+/g, " ").trim().slice(0, 500);
  return Response.json(
    { error: single || "That didn't go through — please try again." },
    { status },
  );
}

function makeCtx(env: Env): { ctx: Ctx; wasInvalidated: () => boolean } {
  const db = drizzle(env.DB, { schema });
  let invalidated = false;
  const unsupported =
    (what: string) =>
    (): never => {
      throw new Error(`${what} isn't available on the site's own hosting yet.`);
    };
  const ctx = {
    slug: "girl-scouts-troop-website",
    invocationId: crypto.randomUUID(),
    spaceDir: "",
    db: () => db,
    blobs: {
      async put(
        key: string,
        data: string | ArrayBuffer | ArrayBufferView | Blob,
        options?: { contentType?: string },
      ): Promise<void> {
        await env.PHOTOS.put(key, data as ArrayBuffer, {
          httpMetadata: { contentType: options?.contentType },
        });
      },
      async getUrl(key: string): Promise<string> {
        return `/photos/${encodeURIComponent(key)}`;
      },
      async delete(key: string): Promise<void> {
        await env.PHOTOS.delete(key);
      },
      async head(key: string) {
        const obj = await env.PHOTOS.head(key);
        if (!obj) return null;
        return {
          key: obj.key,
          contentType: obj.httpMetadata?.contentType ?? "",
          size: obj.size,
          sizeBytes: obj.size,
          etag: obj.etag,
          visibility: "private" as const,
          createdAtMs: obj.uploaded.getTime(),
          updatedAtMs: obj.uploaded.getTime(),
          public: false,
        };
      },
      async list(prefix?: string) {
        const listed = await env.PHOTOS.list({ prefix, limit: 1000 });
        return listed.objects.map((obj) => ({
          key: obj.key,
          contentType: obj.httpMetadata?.contentType ?? "",
          size: obj.size,
          sizeBytes: obj.size,
          etag: obj.etag,
          visibility: "private" as const,
          createdAtMs: obj.uploaded.getTime(),
          updatedAtMs: obj.uploaded.getTime(),
          public: false,
        }));
      },
    },
    agent: {
      async spawnTask(): Promise<{ ok: false; failureReason: string }> {
        return {
          ok: false,
          failureReason:
            "Background agent tasks don't run on the site's own hosting; nothing was started.",
        };
      },
      async send(): Promise<{ ok: false; failureReason: string }> {
        return {
          ok: false,
          failureReason:
            "Background agent tasks don't run on the site's own hosting; nothing was started.",
        };
      },
      async status(): Promise<{ status: string }> {
        return { status: "unknown" };
      },
    },
    inference: { complete: unsupported("Model inference") },
    tool: { generate_media: unsupported("Media generation") },
    invalidateQueries(): void {
      invalidated = true;
    },
    executePrivileged: unsupported("Privileged host functions"),
  };
  return { ctx: ctx as unknown as Ctx, wasInvalidated: () => invalidated };
}

async function handleActions(request: Request, env: Env): Promise<Response> {
  let body: { action?: unknown; args?: unknown };
  try {
    body = (await request.json()) as { action?: unknown; args?: unknown };
  } catch {
    return errorJson(400, "That request couldn't be read — please try again.");
  }
  const name = typeof body.action === "string" ? body.action : "";
  const def = (Actions as Record<string, ActionDef>)[name];
  if (!def || def.__brand !== ACTION_BRAND) {
    return errorJson(404, `action '${name}' is not defined`);
  }
  let args: unknown;
  try {
    args = def.request.parse(body.args ?? {});
  } catch (e) {
    if (isZodError(e)) return errorJson(400, `invalid args: ${zodSummary(e)}`);
    return errorJson(400, "Those details didn't check out — please review and try again.");
  }
  const { ctx, wasInvalidated } = makeCtx(env);
  try {
    const result = await def.handler(ctx, args as never);
    const validated = def.response.parse(result);
    return Response.json(
      { data: validated },
      wasInvalidated() ? { headers: { "troop-invalidated": "1" } } : undefined,
    );
  } catch (e) {
    if (isZodError(e)) {
      // The handler ran but its result failed the response schema —
      // a server-side bug, not something the member typed. Log the
      // detail for the Worker log; answer with a plain retry message.
      console.error(`response validation failed for action '${name}':`, e.issues);
      return errorJson(500, "The server hit a problem answering that — please try again.");
    }
    const message = e instanceof Error ? e.message : String(e);
    return errorJson(400, message);
  }
}

// Pickup photos live in R2 under their blob key. A photo is served
// only when the caller's session belongs to an admin or to an adult
// linked to the scout the photo belongs to — the same rule the
// actions enforce for the contact lists the photos sit in.
async function servePhoto(request: Request, env: Env, url: URL): Promise<Response> {
  const key = decodeURIComponent(url.pathname.slice("/photos/".length));
  const token = url.searchParams.get("t") ?? "";
  if (!key || !token) return new Response("Not found", { status: 404 });
  const db = drizzle(env.DB, { schema });
  const sessions = await db
    .select({ adult: schema.adults })
    .from(schema.sessions)
    .innerJoin(schema.adults, eq(schema.sessions.adultId, schema.adults.id))
    .where(eq(schema.sessions.token, token))
    .limit(1);
  const viewer = sessions[0]?.adult;
  if (!viewer) return new Response("Not found", { status: 404 });
  const people = await db
    .select()
    .from(schema.pickupPeople)
    .where(eq(schema.pickupPeople.photoBlobKey, key))
    .limit(1);
  const person = people[0];
  if (!person) return new Response("Not found", { status: 404 });
  if (viewer.isAdmin !== 1) {
    const links = await db
      .select()
      .from(schema.adultScouts)
      .where(eq(schema.adultScouts.adultId, viewer.id));
    if (!links.some((l) => l.scoutId === person.scoutId)) {
      return new Response("Not found", { status: 404 });
    }
  }
  const obj = await env.PHOTOS.get(key);
  if (!obj) return new Response("Not found", { status: 404 });
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
      "cache-control": "private, no-store",
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/photos/")) {
      return servePhoto(request, env, url);
    }
    if (
      request.method === "POST" &&
      (url.pathname === "/actions" || url.pathname.endsWith("/actions"))
    ) {
      return handleActions(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
