# Backend port — logins & database on Cloudflare

Worker: girl-scouts-troop-website · Address: https://girl-scouts-troop-website.workers.dev · Repo: girl-scouts-troop-website

The front end is only half the site. Logins and the database run on
the current site's hosting today; this package is their Cloudflare
version, and the port is DONE — the Worker below runs the site's
real action handlers (server/src/actions.ts, unchanged) against
D1, Cloudflare's own database. D1 speaks SQLite — the same
database the site already uses — so the repo's drizzle/
migrations create the D1 schema unchanged.

How it works: the action handlers and the front end import their
runtime from "@hatch/space-sdk" — on Muse hosting that is the
Muse SDK. The repo carries a small standalone version of that
package under worker/space-sdk/ (the same action contract, the
same client wire format — POST { action, args } answered with
{ data } or { error } — and the same build-time field macro), and
the repo package.json points the dependency at it, so none of the
site's code changes. Uploaded files (pickup photos) live in an
R2 bucket; the Worker serves them only to that scout's family or
an admin, checked against the caller's session.

## Files in this package (all download from Admin → Migration)

- worker/worker.ts — the Worker entry point: page loads serve the
  built front end; POST /actions dispatches to the action handlers
  against D1; /photos/<key> serves R2 photos to family/admins.
- worker/space-sdk/ — the standalone SDK shim (9 files):
  package.json (downloaded as space-sdk-package.json — rename it
  to package.json in that folder), index.js, index.d.ts,
  client.js, client.d.ts, fields.js, fields.d.ts, build.js,
  build.d.ts.
- package.json (repo version) — replaces the repo's package.json:
  points @hatch/space-sdk at worker/space-sdk and drops the
  Muse-hosting build step (wrangler bundles the Worker itself).
- tsconfig.worker.json — optional; typechecks the Worker sources.
- wrangler.toml (backend version) — adds the entry point, the D1
  binding, and the R2 bucket binding to the front-end-only config.
  The D1 database_id is already filled in — the database is
  already created (step 3 below) — and the R2 bucket_name matches
  the bucket already created, girl-scouts-troop-website (step 4).
- d1-import.sql — every troop record as INSERT statements,
  generated from the current site's live data at download time. It
  is self-contained: it opens by creating every table and index
  the site needs (skipping any that already exist), so it loads
  into a brand-new D1 database even if the migrations step never
  ran — an earlier version assumed the tables were already there
  and failed on a fresh database with “no such table: settings”.
  It then clears the starter rows the migrations seed (children
  first) and inserts the real records parents-first, so foreign
  keys resolve as it runs. Keep it private and OUT of the repo: it
  holds member records. It never holds a usable login credential —
  PIN/codeword salts, hashes, and recorded credential text are
  written blank, matching the JSON export's rule — so members get
  fresh logins on the new host, as planned.

## Setup, from a terminal in the repo folder

1. Put the files above in the repo: worker/worker.ts, the nine
   worker/space-sdk/ files, the repo package.json, and the backend
   wrangler.toml (it replaces the front-end-only one) — together
   with the site code itself from the same transfer package:
   client/, server/, drizzle/, and the top-level config files
   (tsconfig.base.json, bunfig.toml, bun.lock).
2. bun install — links the shim in as @hatch/space-sdk.
3. The D1 database is already created, and wrangler.toml already
   carries its database_id — nothing to fill in or commit here.
   (It was created with: npx wrangler d1 create
   girl-scouts-troop-website.)
4. The R2 bucket is already created — girl-scouts-troop-website,
   the same name as the Worker and the D1 database — and
   wrangler.toml already carries its bucket_name. Nothing to
   create. (Established in the Cloudflare dashboard, 2026-11-30.)
5. npx wrangler d1 execute girl-scouts-troop-website --remote --file=./d1-import.sql
   Loads the troop's records into D1. The import file creates every
   table and index itself first (skipping any that already exist),
   so this one command is enough on a brand-new database. Running
   `npx wrangler d1 migrations apply girl-scouts-troop-website
   --remote` beforehand is optional — it creates the same tables
   from the drizzle/ migrations, and the import then finds them
   ready.
6. Deploy (push to the repo, or npx wrangler deploy) and check
   https://girl-scouts-troop-website.workers.dev end to end — log in, open each tab.
7. Issue members their fresh logins (temporary PIN flow), then tick
   the remaining steps on the migration checklist.

## Checked before it was offered here

This exact code was run end to end on a local copy of the repo
before it landed on this page: dependencies installed with the
shim in place, the front end built standalone, all 45 drizzle
migrations applied to a local D1, and the Worker exercised over
HTTP — the front end served, logins (wrong PIN refused, correct
PIN issued a session, a never-verified device asked for the
codeword step), authenticated reads, writes saved to D1, and
clean typechecks of the client, server, and Worker sources.
What that can't prove is your Cloudflare account's side — the
database and bucket are both already created (steps 3–4 above);
the first deploy is steps 5–6, and the checklist's 'Backend port
landed' step is the one to tick when logins work at the new
address.

## What doesn't come over, honestly

- Background agent tasks have no counterpart on plain Cloudflare
  hosting. Exactly one action used one: the one-time fetch of the
  Daisy badge catalog from the Troop Space. On the new host it
  reports that nothing was started (the Brownie/Junior seeding
  still runs), and the Daisy badges are already in the data
  import, so nothing is lost.
- Model inference and media generation aren't available to the
  Worker either; no action in the site uses them today, and one
  that ever did would say so instead of failing silently.
- One more Muse-hosting-only piece, added for this move: the
  action that reads the site's own source files to build the
  transfer package (Admin → Migration) runs through a privileged
  host function, because portable action code has no file access.
  On the new host that action answers that privileged host
  functions aren't available — by then the code is already in the
  repo, which is the only thing it was ever for. Its contract
  descriptors still load (the shim carries them), so nothing else
  is affected.
- Everything else — sessions, the 10-minute idle timeout, device
  trust, the 12-hour codeword window, PIN hashing — is the site's
  own action logic and runs unchanged.

Until the new address is live and checked, this site keeps
working unchanged and members keep using it.
