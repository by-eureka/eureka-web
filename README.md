# eureka-web

The website for Eureka at https://by-eureka.org: a landing page, a page where
signed-in users submit Lean theorems, and a worker that runs those jobs with
the Eureka harness. This is kept separate from the harness repository
(`~/eureka`), which it only calls; it never writes there.

```
browser ── HTTPS ── Cloudflare ── tunnel ──> Caddy (127.0.0.1:8080) ──> site/dist
   │  supabase-js: email sign-in, insert/read own jobs (row-level security)        └─ /api/*, /v1/* ──> Eureka Engine gateway (127.0.0.1:8420)
   ▼
Supabase `jobs` table  <── service key ── worker.py ──> ~/eureka/scripts/new-problem.sh
                                                        ~/eureka/scripts/run-tapis.sh
```

## Layout

| Path | What it is |
|---|---|
| `site/` | Svelte 5 + Vite + Tailwind v4. Pages: `index.html` (landing), `app/index.html` (submit and view jobs), `404.html`. Build output in `site/dist/`. |
| `site/src/lib/supabase.js` | Supabase project URL and publishable key (public by design). |
| `site/src/lib/lean.js` | Client-side checks that mirror the worker's rules. |
| `site/src/app/`, `site/src/lib/engine.js` | The portal at `/app/` (workbench, prover, history, projects, docs) and its client for the engine API (below). |
| `worker.py` | Claims queued jobs and runs the harness. Standard library only. |
| `schema-workbench.sql` | The `engine_runs`, `engine_files` and `engine_file_versions` tables behind the workbench (run history written by the gateway; saved files and versions). Applied. |
| `schema-projects.sql` | Projects: named sets of files analyzed into shareable snapshots (`engine_projects`, `engine_project_files`, `engine_project_snapshots`). Applied. |
| `schema.sql` | The `jobs` and `allowed` tables and their row-level security. |
| `schema-engine.sql` | The `engine_api_keys` table for the Lean tools API keys. |
| `Caddyfile.local` | Serves `site/dist` on localhost for the tunnel and proxies the engine API. |
| `cloudflared.yml` | The `eureka-web` tunnel: `by-eureka.org` → `127.0.0.1:8080`. |
| `Caddyfile` | Alternative without Cloudflare (Caddy's own certificate; needs ports 80/443). |
| `start.sh`, `stop.sh` | Start or stop Caddy, the tunnel and the worker. |
| `vista.env` | Current Vista `BASE_URL` and `API_KEY_FILE` for the worker. |
| `schema-live.sql` | Live view of a job: `job_events` (the harness trace, streamed by the worker) and `jobs.progress` (agents, what each is doing, the model's reasoning as it streams, the candidate proof). |
| `schema-byok.sql` | Bring your own model key: `prover_status` (is VISTA answering), `model_keys` (a user's DeepSeek key, spend limit and usage; the key column is unreadable from the browser) and the usage columns on `jobs`. |
| `tests/test_worker.py` | Unit tests for the worker's routing, pricing and trace reading. |
| `.secrets/` | `supabase-service.key`, `supabase-db.password`, `cloudflare-tunnel.token`. Never commit. |
| `runs/<job id>/`, `logs/` | Job files and service logs. |

## Running

```bash
./start.sh     # builds the site, then starts caddy, tunnel and worker (logs/ has logs and PIDs)
./stop.sh
```

Tools are in `~/.local/bin`: `node`/`npm` (22 LTS), `caddy`, `cloudflared`.
After editing the site, `./start.sh` (or `cd site && npm run build`) is enough;
Caddy serves `site/dist` directly. For local development, `cd site && npm run dev`.
`/app/?preview` shows the signed-in page with sample jobs and sends nothing.

The worker needs the harness ready in `EUREKA_ROOT` (default `~/eureka`): built,
with `scripts/connect-tapis.sh` run.

**When Vista is offline.** The worker probes `BASE_URL/models` every 30 s and publishes the
result in `prover_status` (the status bar on `/app/prove` and the card on `/app/status`). While
it is offline, jobs of users who saved their own DeepSeek key (`/app/prove`, "Your own model key")
run on DeepSeek's public API with that key: the harness's own defaults (`https://api.deepseek.com`,
model `deepseek-flash`, DeepSeek V4.1 Flash), the key passed through a private file for the start
of the run. Users must set a spend limit; the worker will not start a job past it and stops a
running job whose estimated cost (DeepSeek's peak list prices, an upper bound) reaches it. A
user may also choose "always" to run on their own key even when Vista is up. Other users' jobs
wait in the queue. Every job records the tokens its harness run used (`jobs.usage`, from the
trace: totals, turns and per-agent figures), shown under each job.

**Live view.** While a job runs, the worker reads its `trace.jsonl` every 5 s, appends new
events to `job_events` (long strings trimmed, written solution files kept whole, each model
turn's reasoning taken from `response-NNNN.json`, Lean tool outputs summarised: which `#check`s
succeeded, how many errors a `lean_sync` found) and updates `jobs.progress`: every agent and
subagent with its turn, phase and the tail of what it is streaming (from `stream-NNNN.jsonl`),
tool counts, and the latest candidate. `/app/prove/<job>` renders this live through Supabase
realtime: agents, thinking, what worked and what did not, proof versions, and the timeline.

**Search tools.** The harness's optional retrieval server (`tools/retrieval`: Loogle over this
exact Mathlib, LeanSearch, Lean Finder, premise selection, local source search) is built and
started with the harness's own `scripts/setup-retrieval.sh` (the agent image `eureka-agent:local`
on the Tapis image, so sandboxes still match the Tapis snapshot, and the `eureka-retrieval`
service, about 12 GB). The worker checks both every 30 s and, when they are usable, launches
runs with `RETRIEVAL=1` (the harness then adds `--image eureka-agent:local --mcp
tools/retrieval/mcp.json`); `prover_status.retrieval` and `jobs.retrieval` record it, the status
bar shows "search tools on", and the live view names each search. `RETRIEVAL=0` turns it off.

**When the Tapis sandbox pool is unreachable.** The worker probes it every 30 s as well (its
`beam_pool status`, usable when at least one worker is ready). While it is unreachable the worker
starts the same Beam pool on this machine as a failsafe (`LOCAL_POOL=1`, `LOCAL_WORKERS=4`: the
Tapis image and packages, so sandboxes attach to either; gateway on `harness-agents` as `gateway`,
token in `.secrets/local-pool.token`), runs jobs there through `scripts/run.sh` with at most
`LOCAL_WORKERS` at once, and stops it again once Tapis has been back for ten minutes with nothing
running on it. The status bar says "sandboxes: local failsafe pool" and each such job is marked
"local sandboxes". With `LOCAL_POOL=0`, jobs simply wait.

**When Vista moves.** The Vista port changes whenever the deployment restarts, so
nothing has a default for it. `vista.env` (not committed) sets `BASE_URL` and
`API_KEY_FILE`; `start.sh` reads it and the worker won't start without them.
When the endpoint changes, save the new key, edit both lines, and run
`./stop.sh && ./start.sh` once no job is running.

The worker runs up to `MAX_JOBS` jobs at once (default 16, the Tapis pool's slot
count) with `LOGPROBS=false`, and stops a run after `JOB_TIMEOUT` (default 2 h).
Restarting it is safe: harness runs carry on in the background, and on start-up
the worker resumes every job still marked running. See the settings at the top
of `worker.py`.

## The portal (`/app/`)

One single-page app for everything a mathematician does here: the **workbench** (CodeMirror
editor with Lean highlighting, VS Code-style unicode abbreviations and a symbol palette,
diagnostics and goal states in place, every Lean tool of [Eureka Engine](../eureka-engine/) a
keystroke away), **Prove with Eureka** (`/app/prove`: submit a file with `sorry`s to the prover,
follow the jobs live, verify and reuse the proofs), **Runs** (every API call of the account, web or
API key), **Proofs** (verified by you, proved by Eureka), **Files** (saved with versions and public
links), **Projects** (sets of files analyzed into shareable blueprint-like dashboards with
dependency graphs and progress), **Environments**, **Docs**, **Status**, **API** keys, and sign-in
(`/app/signin`: magic link or GitHub, returning to the page you came from). Routes live under
`/app/*` (`Caddyfile.local` serves `app/index.html` for all of them; the old `/tools/*` addresses
redirect). Same-origin API: Caddy proxies `/api/*` and `/v1/*` to the gateway on 127.0.0.1:8420
(for development against another gateway set `localStorage.engineBase`). Anonymous visitors can
use the editor and every tool; history, files, projects and proving need an account. The gateway
records each signed-in or API-key request in `engine_runs` (see `~/eureka-engine/gateway/README.md`).
`/app/prove?preview` shows sample jobs and sends nothing.

## Supabase

- **Schema.** `schema.sql` has been applied to project `oqbbhjzhxcjpbaajvvzn`. To
  reapply or change it, connect through the IPv4 pooler (the direct host is
  IPv6-only): `host=aws-0-us-east-1.pooler.supabase.com port=5432
  user=postgres.oqbbhjzhxcjpbaajvvzn dbname=postgres sslmode=require`, with the
  password in `.secrets/supabase-db.password`.
- **Who can submit.** Everyone who signs up: the `allowed` table holds `*`.
  To restrict it later, delete that row and list domains or addresses instead,
  e.g. `insert into public.allowed values ('case.edu');`. There is no per-user
  job limit.
- **Auth URLs.** Site URL `https://by-eureka.org/`; Redirect URLs include
  `https://by-eureka.org/app/`. Supabase's built-in email sender allows only a
  few sign-in emails per hour; set up SMTP under Authentication → Emails before
  inviting many people. GitHub sign-in is enabled (OAuth app "by eureka", callback
  `https://oqbbhjzhxcjpbaajvvzn.supabase.co/auth/v1/callback`).

## Cloudflare

`by-eureka.org` uses Cloudflare nameservers. The tunnel `eureka-web` was created
from the CLI (`cloudflared tunnel login`, `tunnel create eureka-web`,
`tunnel route dns eureka-web by-eureka.org`); its credentials are in
`~/.cloudflared/`. HTML pages are sent with `Cache-Control: no-cache` and hashed
assets as immutable, so a rebuild is live immediately.

## Limits

- Submitted Lean is untrusted. Agents run in the harness's Docker sandboxes and
  Comparator builds under landrun. There is no per-user quota or rate limit.
- Files must build against the harness template's Lean and Mathlib versions.
- No cancel button: stop a run with `~/eureka/scripts/stop.sh runs/<id>/<time>/run`.
