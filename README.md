# Girl Scouts Troop Website

The troop website for Girl Scout Troop 20045 — member logins, tasks,
calendar, badges, troop ordering, fees, and admin tools.

## This repo holds code only

No troop data lives in this repository. Member names, contact details,
orders, fees, and every other record live in the site's database — never
in code, sample data, or files in this repo. Login credentials (PINs,
codewords, hashes) are never stored here either, and neither is any API
key or secret: if the site ever needs one, it goes in the Cloudflare
Worker's environment variables, not in a file.

The `.gitignore` enforces this: database files (`app.db*`), `.env*`,
local config, and build output are all excluded.

## Hosting

- GitHub repo: `girl-scouts-troop-website`
- Cloudflare Worker: `girl-scouts-troop-website`
- Address: https://girl-scouts-troop-website.workers.dev

The GitHub ↔ Cloudflare connection uses the Cloudflare GitHub App.
There is no deploy key, repository secret, or API token for this repo.

## Cloudflare Worker build settings

- Build command: `bun run build`
- Deploy command: `npx wrangler deploy`
- Root directory: repo root (leave blank)
- Site files served: `client/dist` (set in `wrangler.toml`)
- Environment variables: none required

See `wrangler.toml` for the same settings in file form, and
`MIGRATION.md` for the full migration runbook.

## Layout

- `client/` — the React front end (`client/src/App.tsx` is the whole UI)
- `server/` — the site's actions/backend and database schema
- `drizzle/` — database migrations, in order (they also create the D1 schema)
- `worker/` — the Cloudflare Worker entry point for the ported backend
  (logins + D1 database), plus `worker/space-sdk/`, the small standalone
  package the site's code imports its runtime from on this hosting;
  see `MIGRATION.md`, “The backend port”

Site changes are edited directly in this repo; Cloudflare rebuilds on push.
