# eureka-web

The website for Eureka at https://by-eureka.org: a landing page, a page where
signed-in users submit Lean jobs (prove, draft, autoformalize a paper, golf,
refactor, review: one file or a project of several), and a worker that runs
those jobs with the Eureka harness. This is kept separate from the harness
checkout (`~/eureka-dev`, branch `dev`), which it only calls; it never writes
there. (`~/eureka` is the older stable checkout with the retired Beam pool; the
worker no longer uses it.)

```
browser ── HTTPS ── Cloudflare ── tunnel ──> Caddy (127.0.0.1:8080) ──> site/dist
   │  supabase-js: email sign-in, insert/read own jobs (row-level security)        └─ /api/*, /v1/* ──> Eureka Engine gateway (127.0.0.1:8420)
   ▼
Supabase `jobs` table  <── service key ── worker.py ──> ~/eureka-dev/scripts/run.sh ──> one sandbox per agent:
                                          (harness_jobs.py builds the template)          a TACC pod, or a container here
```

## Layout

| Path | What it is |
|---|---|
| `site/` | Svelte 5 + Vite + Tailwind v4. Pages: `index.html` (landing), `app/index.html` (submit and view jobs), `404.html`. Build output in `site/dist/`. |
| `site/src/lib/supabase.js` | Supabase project URL and publishable key (public by design). |
| `site/src/lib/lean.js` | Client-side checks that mirror the worker's rules. |
| `site/src/app/`, `site/src/lib/engine.js` | The portal at `/app/` (workbench, prover, history, projects, docs) and its client for the engine API (below). |
| `worker.py` | Claims queued jobs and runs the harness. Standard library only. |
| `harness_jobs.py` | A job row to a harness template and back: the workflows, multi-file projects, a paper from arXiv as `Paper.txt`, the verified files or report a run leaves, the proof files as the agent edits them. |
| `verify-shim/` | `systemd-run` stand-in that runs the harness's verifier (Bubblewrap + `lake comparator`) in a container, for hosts that forbid user namespaces. See below. |
| `prover.env` | The worker's settings: harness checkout, whose model credentials serve jobs, budgets, pod image. Not committed. |
| `schema-workflows.sql` | `jobs.workflow`, `jobs.spec` (project files, prompt, paper), `jobs.report`, `jobs.result_files`, status `reported`; `prover_status.serving`. Applied. |
| `schema-workbench.sql` | The `engine_runs`, `engine_files` and `engine_file_versions` tables behind the workbench (run history written by the gateway; saved files and versions). Applied. |
| `schema-projects.sql` | Projects: named sets of files analyzed into shareable snapshots (`engine_projects`, `engine_project_files`, `engine_project_snapshots`). Applied. |
| `schema.sql` | The `jobs` and `allowed` tables and their row-level security. |
| `schema-engine.sql` | The `engine_api_keys` table for the Lean tools API keys. |
| `Caddyfile.local` | Serves `site/dist` on localhost for the tunnel and proxies the engine API. |
| `cloudflared.yml` | The `eureka-web` tunnel: `by-eureka.org` → `127.0.0.1:8080`. |
| `Caddyfile` | Alternative without Cloudflare (Caddy's own certificate; needs ports 80/443). |
| `start.sh`, `stop.sh` | Start or stop Caddy, the tunnel and the worker. |
| `vista.env` | Optional: the VISTA deployment's `BASE_URL` and `API_KEY_FILE`, while one is in use. |
| `schema-live.sql` | Live view of a job: `job_events` (the harness trace, streamed by the worker) and `jobs.progress` (agents, what each is doing, the model's reasoning as it streams, the candidate proof). |
| `schema-models.sql` | Each account's own gateway, model and key: `model_keys.gateway`, `base_url`, `model`, prices, and the worker's check (`checked_at`, `check_error`); `jobs.provider` is `own`, `shared` or `vista`. Rerun `schema-lockdown.sql` after it. |
| `schema-byok.sql` | Bring your own model key: `prover_status` (is VISTA answering), `model_keys` (a user's model key, spend limit and usage; the key column is unreadable from the browser) and the usage columns on `jobs`. |
| `tests/` | Unit tests: the worker's routing, budgets and trace reading; job templates, results and patches; Tapis sign-in. `python3 -m unittest discover tests`. |
| `.secrets/` | `supabase-service.key`, `supabase-db.password`, `cloudflare-tunnel.token`, `shared-model.key` (optional: a model key of the operator's for everyone), `supabase-access.token` (Management API, for `scripts/lockdown.py`), `tacc-pods.json` and `tacc-access.token` (the operator's TACC tokens for the pods). Never commit. |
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

The worker needs the dev harness ready in `EUREKA_ROOT` (default `~/eureka-dev`): a clone of
branch `dev` with submodules, `scripts/build.sh` and `scripts/setup-runtime.sh` run (the
`eureka-lean:dev` image and `lean-packages-dev/`), and `elan toolchain install
leanprover/lean4:v4.35.0`. To move to a newer harness: fetch in that checkout while no job
runs, rebuild, and if the Lean or Mathlib pin changed, build a new runtime into a new
`PACKAGES` directory and a new pod image, then set them in `prover.env`.

**What a job is.** A row of `jobs`: a `workflow`, the Lean (`lean`, or `spec.files` for a project
of several files with paths like `Demo/Basic.lean`), the `theorems` that matter, and for the
formalizing workflows an informal `spec.prompt` and optionally `spec.paper` (an arXiv id, whose
TeX source the worker fetches and flattens, or pasted text; it becomes `Paper.txt`, which the
agent reads page by page). `harness_jobs.py` turns that into the harness's template
(`Proofs/Challenge.lean`, `Proofs/Solution.lean`, `config.json`, and for projects
`proof-files.json` plus a library per top-level folder) and the `--workflow`, `--prompt`,
`--refute` arguments. A job ends `verified` (Lean's bundled comparator accepted the files against
the statements submitted; `proof` and `result_files`), `reported` (a draft, a review, an
inconclusive search: `report` and the candidate in `result_files`), `failed` (with the last saved
candidate, if any) or `cancelled`.

| Workflows | Input | Result |
|---|---|---|
| `autoprove`, `prove`, `checkpoint`, `disprove` | files with `sorry`, theorem names | kernel-checked proof (or a report, except `autoprove`) |
| `draft`, `formalize`, `autoformalize` | a prompt and/or a paper; files to write into | a report and the proposed Lean (not certified) |
| `golf`, `refactor` | a proof that already checks, theorem names | a kernel-checked improvement |
| `review`, `diagnose`, `learn` | files | a report; the source is not changed |

**Whose model.** Each account chooses its own: a gateway, a model of that gateway and the
account's own API key ("Choose your model" on `/app/prove`; table `model_keys`,
`schema-models.sql`). The harness speaks OpenAI's Responses API, so a gateway must answer
`POST <base_url>/responses`; the form offers OpenRouter and OpenAI and takes any other https
address. The service names no provider and has no model of its own. What the worker does:

- **Tries a new or changed setting once** (one short request) and writes the answer to
  `model_keys.check_error`, so the person sees within half a minute whether the key, the model
  and the gateway work. A setting that failed is not used; jobs wait.
- **Calls only public https gateways** (`safe_endpoint`): an address that resolves to this
  machine or a private network is refused, when saved and again when a job starts.
- **Counts the spend limit** at the prices the person entered, else at the gateway's public
  list price (OpenRouter has one), else not at all: the form says so, and the cap at the
  gateway is then the only one.
- **A model for everyone is optional.** Put a key in `.secrets/shared-model.key` and set
  `SHARED_MODEL` (and `SHARED_BASE_URL`, default OpenRouter) in `prover.env`: every job then
  runs on it under `SHARED_USER_LIMIT_USD` per account, `SHARED_JOB_LIMIT_USD` per job and
  `SHARED_DAILY_LIMIT_USD` per UTC day, unless the account chose "always" its own.
  `SERVE_WITH=vista` puts the VISTA deployment of `vista.env` first (direct, or through TACC's
  LiteLLM gateway with `TAPIS_SERVICE_USER`'s token).

The worker probes this every 30 s and publishes it in `prover_status` (`serving`,
`serving_detail`); each job records its `provider` (`own`, `shared` or `vista`), its tokens and,
when a price is known, its estimated cost.

**Sandboxes: one per proof agent.** The old Beam worker pool is retired. Every lead and every
helper gets its own sandbox with its own Beam server:

- *TACC pods* (`jobs.pool = tapis`): the harness's `--tapis-backend scripts/tapis-pod.py` creates
  a pod per agent from `POD_IMAGE` under the operator's TACC account and deletes it afterwards.
  That needs a token of the `tacc` tenant: the operator (`TAPIS_SERVICE_USER`) signs in once at
  `https://by-eureka.org/auth/tapis/login?for=pods` (there is a link on `/app/status`);
  `tapis_auth.py` keeps the tokens in `.secrets/tacc-pods.json` and the worker refreshes the
  access token into `.secrets/tacc-access.token`, which the harness reads on every call. (A
  token pasted into that file by hand also works until it expires.) Pods outlive a lost
  controller by at most `JOB_TIMEOUT` + 30 min; `scripts/tapis-pod.py delete <attempt>/tapis`
  in the harness removes an orphan.
- *This server* (`jobs.pool = local`): while no TACC token is usable or the Pods API does not
  answer, each agent gets a Docker container from `eureka-lean:dev` (no network), `LOCAL_JOBS`
  jobs at once. The status bar says so.

Verification always runs here, from a fresh trusted template, with Lean's bundled
`lake comparator` under Bubblewrap.

**The verifier shim.** This host's AppArmor policy denies unprivileged user namespaces, so
Bubblewrap cannot run on it directly (and `bwrap` is not installed). When
`bwrap --unshare-all --ro-bind / / true` fails, the worker puts `verify-shim/` first in the
harness's `PATH`: its `systemd-run` runs the verifier command in a throwaway
`eureka-verify:local` container (no network; read-only elan and packages; the job's own
directory writable) where Bubblewrap works, with the unit's time limit. Installing Bubblewrap
on the host with a policy that lets it create user namespaces makes the worker use the host
directly again (`VERIFY_SHIM=auto`):

```bash
sudo apt install bubblewrap
printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n  include if exists <local/bwrap>\n}\n' | sudo tee /etc/apparmor.d/bwrap
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

**Live view.** While a job runs, the worker reads its `trace.jsonl` every 5 s, appends new
events to `job_events` (long strings trimmed, each model turn's reasoning taken from
`response-NNNN.json`, Lean tool outputs summarised) and updates `jobs.progress`: every agent and
subagent with its turn, phase, pod and the tail of what it is streaming, tool counts, and the
declared proof files as they stand. The worker follows each `write_file` and `apply_patch`
to keep those files (and every version of them) without reaching into the sandbox.
`/app/prove/<job>` renders this live through Supabase realtime: agents, thinking, the files and
their versions, the report, and the timeline.

**Search tools.** Not set up for the dev runtime yet (`scripts/setup-retrieval.sh` in the dev
checkout builds `eureka-agent:dev` and the `eureka-retrieval-dev` service, about 12 GB; pods
have no retrieval network in any case). `prover_status.retrieval` is false.

The worker runs up to `MAX_JOBS` jobs at once (default 8) with `LOGPROBS=false`, and stops a
run after `JOB_TIMEOUT` (default 2 h). Restarting it is safe: harness runs carry on in the
background, and on start-up the worker resumes every job still marked running. See the settings
at the top of `worker.py`.

## Projects as repositories, and Eureka inside the workbench

A project (`engine_projects`) is a bare git repository in `repos/<project id>.git`, served by
`project_git.py` on 127.0.0.1:8440 (`/repo/*` through Caddy; the browser authenticates with its
Supabase session and the existing owner/editor/viewer roles decide). `schema-repos.sql` holds
what is not in git: `project_requests` (what was asked of Eureka and its state),
`project_links` (a passage of a source tied to a Lean declaration), and the `jobs.project_id`
/ `request_id` columns.

- **Files.** The workbench's Explorer shows the repository's tree; a project file is a file
  object with the id `repo:<project>:<path>`. Saving is a commit on `main` (refused if someone
  else changed the same file since the page read it). Versions and "restore" are the commit
  history; a restore is itself a commit.
- **Asking.** `⌘I` (or "Ask Eureka") on a declaration, a selection, a file or the whole project
  opens `AskBox`; it becomes a row of `project_requests` and a job. The worker gives the harness
  the repository's Lean files at the commit the request saw, and commits what comes back to the
  branch `eureka/<thread>`; a reply in the thread starts the next run from that branch.
- **Suggestions.** The result is never applied by itself. `Review` shows it as a diff against
  main as it is now, per file, with accept/reject per change, under one of three labels:
  *Checked by Lean's kernel*, *Not certified* (drafts, formalizations) or *Unfinished*; a changed
  statement is called out first. Accepting commits to main (a merge with the agent's commit when
  everything was kept). `engine_projects.auto_accept` (off by default) lets kernel-verified
  proofs and golfs in directly when nobody touched the same files meanwhile.
- **Sources.** Papers and notes are files under `sources/` (an arXiv id is fetched by the
  service). `SourcePane` typesets them (KaTeX); selecting a passage and "Formalize this" asks for
  it at the cursor, and an accepted result ties the passage to the declarations it added.
- **Checks across files.** The engine checks one text at a time, so the workbench inlines a
  file's imports of other project modules before a check (`lib/flatten.js`). An interim measure.
- **Not built yet:** GitHub (connecting a user's repository, the working branch and rolling pull
  request, backups to private repositories), git clone over HTTPS, per-project toolchains.

`tests/test_project_git.py` runs the service's git and request logic against temporary
repositories. The account `workbench-test@by-eureka.org` and its project "Doubling (test)" exist
for browser tests of this flow.

## The portal (`/app/`)

One single-page app for everything a mathematician does here: the **workbench** (CodeMirror
editor with Lean highlighting, VS Code-style unicode abbreviations and a symbol palette,
diagnostics and goal states in place, every Lean tool of [Eureka Engine](../eureka-engine/) a
keystroke away), **Prove with Eureka** (`/app/prove`: submit a file with `sorry`s to the prover,
or a project, or an informal text or paper to formalize, pick a workflow,
follow the jobs live, verify and reuse the proofs and drafts), **Runs** (every API call of the account, web or
API key), **Proofs** (verified by you, proved by Eureka), **Files** (saved with versions and public
links), **Projects** (sets of files analyzed into shareable blueprint-like dashboards with
dependency graphs and progress), **Environments**, **Docs**, **Status**, **API** keys, and sign-in
(`/app/signin`: with a TACC account only, returning to the page you came from; without a session
only the sign-in page, the docs and the environment catalog open). Routes live under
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
- **Who can submit.** TACC accounts the operator approved for the prover (table
  `prover_access`, see "TACC accounts only" below). There is no per-user job limit.
- **Auth URLs.** Site URL `https://by-eureka.org/`; Redirect URLs include
  `https://by-eureka.org/app/`. Supabase's built-in email sender allows only a
  few sign-in emails per hour; set up SMTP under Authentication → Emails before
  inviting many people. No sign-in email is sent any more: GitHub sign-in and
  registration are off (`scripts/lockdown.py`).

## TACC accounts only

Eureka runs on NSF-funded machines, so it makes no identities of its own: a person can use it
only with a TACC account. An Eureka account works only while it is linked to a TACC identity,
a row in `tapis_tokens` that only `tapis_auth.py` writes, after TACC's OAuth2 sign-in.

| Layer | What it refuses | Where |
|---|---|---|
| Supabase issues no token | any new session not started by a sign-in at TACC in the last 10 minutes (a password, an emailed link, GitHub); any refresh more than 24 hours after that sign-in; any account without a TACC identity | `public.tacc_access_token_hook` in `schema-lockdown.sql`, switched on by `scripts/lockdown.py apply` |
| Nobody can register | sign-ups, GitHub, anonymous and phone sign-in are off | `scripts/lockdown.py` (shows and sets the settings) |
| The database | every table has a restrictive policy `tacc accounts only`; the public key without a session (`anon`) has no privileges | `schema-lockdown.sql` |
| The servers | the tools gateway (`REQUIRE_TACC=1` in `~/eureka-engine/gateway.env`: 401 without a session or key, 403 for an unlinked account), `project_git.py` and `worker.py` (`tapis_auth.linked`) | each repeats the check |
| The prover | a job only from a TACC username the operator approved | `prover_access`, `may_submit()`, `tapis_auth.may_prove` |

Still open to anyone: the landing page, `/app/signin`, the docs and the catalog (`GET /v1/*`).

- **Approving people for the prover.** They ask on `/app/prove`; `scripts/prover-access.py` lists
  the requests, `scripts/prover-access.py approve <tacc-username>` approves (also before the
  person's first sign-in), `deny` and `remove` undo, `accounts` lists who has signed in.
- **Accounts from before** (GitHub or email link) cannot sign in. Their data is kept, and the
  account is claimed by the first TACC sign-in whose TACC email matches it. For a different
  email, link by hand after the person has signed in once with TACC: point their `tapis_tokens`
  row's `user_id` at the old account.
- **Checking it.** `scripts/lockdown.py` exits non-zero if a Supabase setting drifted. New tables
  must be gated too: rerun `schema-lockdown.sql` after adding one (it is safe to rerun).
- **Session length** (24 hours) and the 10-minute window are constants in the hook function.

## Cloudflare

`by-eureka.org` uses Cloudflare nameservers. The tunnel `eureka-web` was created
from the CLI (`cloudflared tunnel login`, `tunnel create eureka-web`,
`tunnel route dns eureka-web by-eureka.org`); its credentials are in
`~/.cloudflared/`. HTML pages are sent with `Cache-Control: no-cache` and hashed
assets as immutable, so a rebuild is live immediately.

## Limits

- Submitted Lean is untrusted. Agents run in their own pods or containers without network, and
  the verifier builds under Bubblewrap. There is no per-user quota or rate limit beyond the
  budgets on the service's model key.
- Files must build against the harness template's Lean and Mathlib versions (Lean 4.35.0).
- A drafted formalization is a proposal: nothing certifies that the Lean statements say what the
  informal source meant. Only `verified` results are kernel-checked, against the statements given.
