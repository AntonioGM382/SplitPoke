# poke-split — multiplayer expense splitter for Poke

MCP server. Identity comes from the `X-Poke-User-Id` header Poke sends on every
request — no login flow needed. Money stored as integer cents. Equal splits with
deterministic remainder distribution; greedy debt simplification for settle-up.

## Tools
create_group · join_group · my_groups · add_expense · get_balances · settle_up · list_expenses

## Run locally + test with your Poke account
```bash
npm install
npm run dev                      # serves http://localhost:3000/mcp
npx poke@latest login
npx poke@latest tunnel http://localhost:3000/mcp -n "Split" --recipe
```
`--recipe` prints a shareable recipe link + QR. Manage it afterwards in
poke.com/kitchen (onboarding context, prefilled first message, publish → payouts).

Suggested prefilled first message:
> "Create a group called {trip name} and give me the join code to share."

Suggested onboarding context (inputContext):
> "User wants to split expenses with friends. Always confirm amounts and group
> code. When a group is created, encourage sharing the recipe link + join code."

## Configuration

Environment variables:

| Variable  | Required | Default     | Description                                            |
|-----------|----------|-------------|---------------------------------------------------------|
| `PORT`    | no       | `3000`      | HTTP port the server listens on.                       |
| `DB_PATH` | no       | `split.db`  | Path to the SQLite database file (use a persistent volume in production). |
| `API_KEY` | no       | unset       | If set, requests to `/mcp` must send `Authorization: Bearer <API_KEY>`. |

## Production
- Storage uses Node's built-in `node:sqlite` (Node 22.5+/24) — zero native deps.
- Host anywhere with a persistent disk (Fly.io/Railway) or swap to Postgres
  (the data layer is isolated in src/db.ts — ~30 min swap).
- Set `API_KEY` env var and register it in the Poke integration for auth.
- The viral loop: groups only work when everyone installs → every group ≈ 4–8
  unique-user referrals toward your payout.

## Deploy to Railway

1. **Create the project** — in Railway, click "New Project" → "Deploy from GitHub repo"
   and select this repository. Railway picks up `railway.json`, which runs
   `npm install && npm run build` and starts the server with `npm start`. The
   `/healthz` endpoint is used for healthchecks.
2. **Add a persistent volume** — the SQLite database must survive deploys and
   restarts. In the service's "Settings" → "Volumes" tab, create a volume and
   mount it at `/data`.
3. **Set environment variables** — in the service's "Variables" tab, add:
   - `DB_PATH=/data/split.db` (must point inside the mounted volume)
   - `API_KEY=<a long random string>` (e.g. `openssl rand -hex 32`)
   - `PORT` is provided automatically by Railway — no need to set it.
4. **Deploy** — Railway builds and starts the service. Note the public URL,
   e.g. `https://<app>.up.railway.app`.
5. **Register with Poke** — go to [poke.com](https://poke.com) → Settings →
   Integrations → Add Custom MCP Server, and register:
   - URL: `https://<app>.up.railway.app/mcp`
   - Auth: Bearer token = the `API_KEY` value you set above
