# Girl Scouts Troop Website — migration to GitHub + Cloudflare Workers

GitHub repo: girl-scouts-troop-website (public, code only)
Cloudflare Worker: girl-scouts-troop-website
Site address once it builds: https://girl-scouts-troop-website.workers.dev

## Why the first Cloudflare build hit a wall
The repo was empty — no code, no build settings, nothing to deploy. That is
expected until the site code lands in the repo. Nothing is wrong with the
connection between GitHub and Cloudflare.

## Cloudflare Worker build settings (the Worker → Settings → Build)
- Build command: bun run build
- Deploy command: npx wrangler deploy
- Root directory: (leave blank — the repo root)
wrangler.toml in the repo points the Worker at the built site in
client/dist. No environment variables, secrets, or API tokens are needed
for this deploy. The GitHub connection uses the Cloudflare GitHub App —
there is no deploy key or repository secret to create.

## What goes in the repo — and what never does
IN: the site's code (client/, server/, drizzle/, package.json), README.md,
.gitignore, wrangler.toml, and MIGRATION.md.
NEVER: app.db or any database file, member names/PINs/codewords in code or
sample data, .env files, or any API key. The .gitignore in the code package
already excludes all of these. Troop data lives in the database, not the
repo, and moves only through the data export from Admin → Migration.

## Getting the code into the repo
Everything goes in from one download: the “Files to transfer” section
on Admin → Migration builds a single .zip holding every file the move
needs, nested under a files/ folder in the same layout the repo uses —
a file's place under files/ is its place in the repo. That includes
the site code itself: files/client/, files/server/, and files/drizzle/
hold the site's real source files (the whole front end in client/src/,
the actions and schema in server/src/, every database migration in
drizzle/ with its meta/_journal.json, and the build/config files each
folder needs), read from the site at the moment of the download, plus
the repo config files (tsconfig.base.json, bunfig.toml, bun.lock) at
the top of files/. server/.generated/ holds the one generated file
the server code imports; it goes in as-is. Unzip the download and put
the whole files folder in Drive to keep everything together; then move
each file from its files/ folder to the same place in the repo.
Two swaps are already made inside the zip: the package.json at the top
of files/ is the repo version from the “Backend port” section (it
points the SDK dependency at the port's standalone shim), and the
worker/ folder (Worker entry point + space-sdk shim) is in there too
— see “The backend port” below. The zip's wrangler.toml is the backend
version with the D1 database_id already filled in (the database is
created), its worker/space-sdk/package.json is already named
package.json, and the two data files sit in a private subfolder that
never goes in the repo. The four package files (README.md, .gitignore,
wrangler.toml, and this MIGRATION.md) also download one by one from
Admin → Migration if you ever need just one of them.
Never upload: app.db or any .db file (that is the troop database), .env
files, node_modules/, audits/, or .harness/ — the .gitignore blocks them,
but with the website upload route nothing is filtered, so leave them out
yourself.

Route A — the GitHub website (no tools to install):
1. Open the repo on github.com → Add file → Upload files.
2. Drag the package files and the code folders/files in, then Commit
   changes. Upload in a few batches if the browser struggles with the
   full set at once.

Route B — git, from a terminal:
1. git clone https://github.com/<your GitHub username>/girl-scouts-troop-website.git
2. Copy the package files and the site code into the cloned folder.
3. git add . && git commit -m "Site code" && git push

Either way, check the repo afterwards: the four package files should be
at the top level, and no .db file should appear anywhere in it.

## The backend port (logins + database on Cloudflare)
The front end is only half the site: logins and the database run on this
site's hosting today. Their Cloudflare version is complete: a Worker
entry point (worker/worker.ts in the repo) runs the site's real action
handlers — server/src/actions.ts, unchanged — against a D1 database
(Cloudflare's own database, which speaks the same SQLite the site
already uses), and serves uploaded photos from an R2 bucket. The
handlers import their runtime from a small standalone package the repo
carries under worker/space-sdk/, wired in by the repo package.json, so
no site code changes. The port downloads from Admin → Migration, in the
“Backend port” section: the Worker entry point, the nine space-sdk shim
files, the repo package.json, the backend version of wrangler.toml (it
adds the entry point, the D1 binding, and the R2 binding — replace the
placeholder database_id with the real one Cloudflare gives you), the
port notes, and the D1 data import file. The port notes also record
what was verified locally before the port was offered, and the two
Muse-hosting services that don't come over (background agent tasks
and model inference).

Setting it up, from a terminal in the repo folder:
1. bun install
   (links worker/space-sdk in as the @hatch/space-sdk dependency)
2. The D1 database is already created, and wrangler.toml already
   carries its database_id — nothing to fill in.
3. The R2 bucket is already created too — girl-scouts-troop-website,
   the same name as the database — and wrangler.toml already carries
   its bucket_name. Nothing to create.
4. npx wrangler d1 execute girl-scouts-troop-website --remote --file=private-keep-out-of-the-repo/d1-import.sql
   (loads the troop's records — the import file creates the database
   tables itself first if they aren't there yet, so this one command
   is enough on a brand-new database; the file sits in the private
   folder of the transfer bundle and stays OUT of the repo — it holds
   member records, though never any login credentials. Running
   `npx wrangler d1 migrations apply girl-scouts-troop-website
   --remote` first also works; the import then just finds the tables
   ready.)

## Steps
1. Download the troop data export (Admin → Migration) and keep it somewhere
   private — it contains member records, without any login credentials.
2. Put the site code in the repo (see “Getting the code into the repo”
   above), then tick the code step on the migration checklist.
3. In Cloudflare, set the build settings above and retry the deployment.
4. Put the backend port in the repo (worker/worker.ts, the space-sdk
   shim, the repo package.json, and the backend wrangler.toml) — the
   D1 database and R2 bucket are already created — load the
   data import file (it creates the tables itself) — see “The backend port” above. Then check logins
   at the new address and tick the “Backend port landed” step.
5. Issue members fresh logins on the new host — PINs and codewords do not
   transfer, by design.
6. Keep using the current site until the new address is live and checked.

Until the port is deployed and checked at the new address, members keep
using this site, and nothing about this site changes.