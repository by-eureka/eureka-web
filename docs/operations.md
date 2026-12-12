# Operate Eureka Web

## Start an existing installation

On the Linux service host you need Node and npm, Python, Git, Caddy, cloudflared, Docker access for the worker, and the configured TACC and Supabase services. Install the locked frontend dependencies with `(cd site && npm ci)`. Run from the web checkout:

```sh
./start.sh
```

The script builds `site/dist/` and starts each missing service. Check `logs/worker.log` and the signed-in [Status page](https://by-eureka.org/app/status) for the harness revision, model availability and sandbox backend. The separate Engine gateway must already be running for interactive Lean checks. To rebuild only the site, run `(cd site && npm run build)`. To stop the services started here, run `./stop.sh`. Active harness processes run independently and the worker resumes tracking them after a restart. Keep the job’s run directory when restarting the worker. It contains the stop reason, submitted files and any independently verified proof that still needs to reach the job row.

## Configure a service host

Configure the public hostname and its HTTPS route before registering the OAuth callback. The tunnel deployment points the hostname at Caddy on loopback. Store the tunnel credentials on the host. The frontend uses the Supabase project URL and publishable key in [supabase.js](../site/src/lib/supabase.js). The service processes use the corresponding project and server-side credentials. Check the target project before running the [database and authentication tools](#change-the-database).

For portal sign-in, register the Tapis client with the callback `PUBLIC_URL/auth/tapis/callback`. [The client registration script](../scripts/tapis-client.py) writes the OAuth client file for the sign-in service. The optional pods integration uses a second OAuth client in the TACC tenant. [Tenant settings and credential file names](../tapis_auth.py)

For an Engine-backed portal, provision the [Engine gateway](https://github.com/by-eureka/eureka-engine) and a worker for the environment you intend to offer. Point Caddy at the gateway and use the deployment's TACC access policy for tool requests. Verify the catalog and a signed-in workbench check before enabling background proof jobs.

## Request routing

| Request | Handler | What to inspect |
| --- | --- | --- |
| Landing page and `/app/*` | Cloudflare Tunnel → Caddy on loopback port 8080 → `site/dist` | [Caddy routing](../Caddyfile.local), [tunnel configuration](../cloudflared.yml), `logs/caddy.log` and `logs/tunnel.log`. Hashed assets are immutable and HTML revalidates. |
| `/api/*` and `/v1/*` | Engine gateway on port 8420 | Its `/v1/status`, environment catalog and [gateway reference](https://github.com/by-eureka/eureka-engine/tree/main/gateway). |
| `/auth/tapis/*` | [TACC sign-in service](../tapis_auth.py) on port 8430 | Tapis tenant, registered callback, session and `logs/auth.log`. |
| `/repo/*` | [Project service](../project_git.py) on port 8440 | Project roles, bare repositories, request branches, backups and `logs/repos.log`. |
| Queued job | Supabase `jobs` → [worker](../worker.py) → [harness](https://github.com/by-eureka/eureka/tree/dev) | `runs/<job id>/`, `logs/worker.log` and the job timeline. |

[Caddyfile](../Caddyfile) provides the direct HTTPS configuration for hosts using Caddy's own certificate. The tunnel deployment uses [Caddyfile.local](../Caddyfile.local).

## Prepare the harness

Keep a separate `main` harness checkout in `EUREKA_ROOT` (default `~/eureka-stable`). Build the pinned toolchain, packages and agent runtime by following the [harness setup](https://github.com/by-eureka/eureka/blob/main/harness/deploy/README.md). The defaults are `lean-packages-stable`, `eureka-lean:stable`, `eureka-agent:stable` and `eureka-retrieval-stable`. For TACC pods, set `POD_IMAGE` to the versioned image qualified with that checkout. With no pod image configured, the worker checks the local backend. Stage a new runtime and package directory when the pins change. Switch the worker once the previous jobs have drained.

Edit the private `prover.env` for worker settings. Use `vista.env` for a configured VISTA deployment. [worker.py](../worker.py) lists the variables for concurrency, timeouts, resource limits, retrieval, model selection and spend. [tapis_auth.py](../tapis_auth.py) lists the files and settings for each OAuth tenant. Service keys, tunnel credentials, model keys and tokens belong on the host.

Each lead and helper gets its own sandbox. For TACC pods, the operator connects the **pods** account from Status. The worker refreshes the TACC-tenant token and supplies its file to the harness. When the pods service stays unavailable, the worker can use local Docker sandboxes if `LOCAL_SANDBOXES` is enabled. Check the current backend on Status. Warm pods and the project build cache require a harness revision that supports those features. Retrieval availability depends on the chosen backend, the agent image and the retrieval service.

Verification uses a fresh trusted template. With `VERIFY_SHIM=auto` the worker uses the host when Bubblewrap can create a user namespace, otherwise it uses the [container shim](../verify-shim/systemd-run). The shim needs the `eureka-verify:local` image from the [verifier Dockerfile](../verify-shim/Dockerfile). For a host installation, inspect the [Ubuntu Bubblewrap setup script](../verify-shim/install-bubblewrap.sh) before applying the host policy. For an orphaned pod, use the receipt from its original attempt and follow [pod recovery](https://github.com/by-eureka/eureka/blob/main/harness/deploy/tapis/README.md#recover-an-interrupted-attempt).

## Approve prover access

Users sign in with TACC and request access on the Prove page. On the configured operator host, run `python3 scripts/prover-access.py` to list requests. To approve a username, run `python3 scripts/prover-access.py approve USERNAME`. The same command accepts `accounts`, `deny USERNAME` and `remove USERNAME`. [Access command](../scripts/prover-access.py)

The TACC sign-in links an identity to a Supabase account. The database token hook checks the time of sign-in and limits session refresh. The gateway and project service check the account again, and the prover additionally requires operator approval. For an old account, the sign-in service first matches the linked identity, then the TACC email. Investigate a mismatch before changing a user's account mapping. [Sign-in flow](../tapis_auth.py) · [Session and database policies](../schema-lockdown.sql)

## Diagnose a waiting job

| What you see | What to check |
| --- | --- |
| Access requested | Look up the TACC username in `prover_access`. A workbench session alone does not grant prover access. |
| Model unavailable | Inspect the setting's `check_error`. A new model setting triggers a small Responses API request to its public HTTPS gateway. A shared model requires `SHARED_MODEL` and its key file. VISTA also needs its configured endpoint and credential. |
| Spend limit reached | Check the account's provider, configured or published token prices, and the applicable account, job or daily cap. Where prices are unknown, the provider's own cap is the available spending control. |
| Jobs queue with a healthy model | Check `LOCAL_JOBS`, `MAX_JOBS`, pod connectivity and available workers on Status. A pod account and a gateway account can use different Tapis tenants. |
| A run stops or resumes | Compare the job timeline with its trace in `runs/`. `JOB_TIMEOUT` limits run duration. The job row stores status and result files. [Result meanings](portal.md#read-the-result) |

## Recover a project

Each project's files and history live in a bare Git repository under `repos/`. Supabase holds project membership, requests and source links. When the backup bucket is configured, the project service periodically copies changed Git refs and objects to private storage. This includes unmerged proof branches written by the worker. Database recovery is separate.

Use `python3 project_git.py backup` to refresh all backups. The command reports how many uploads failed and exits with status 1 if any failed. To inspect a saved project, choose a new directory and substitute its project ID.

```sh
python3 project_git.py fetch-backup PROJECT_ID project.bundle
git clone --bare project.bundle recovered-project.git
git -C recovered-project.git log -1 --oneline main
```

Compare the recovered history with the project record before replacing a live repository. [Backup settings and commands](../project_git.py)

## Change the database

Before upgrading the prover worker or portal, apply the job usage migration after the model and workflow schemas. It saves a personal-key job's result and token counters in one transaction. The shared account allowance includes finished jobs and the latest reported cost of active jobs. The daily limit controls admission of new jobs. The migration also indexes queued jobs by submission time and ID. [Job usage migration](../schema-job-usage.sql)

The root SQL files are grouped by feature. [schema.sql](../schema.sql) defines jobs. [Workflow](../schema-workflows.sql) and [live event](../schema-live.sql) tables support runs and reports. [Model settings](../schema-models.sql) build on [per-account keys](../schema-byok.sql). Engine uses [API keys](../schema-engine.sql) and [workbench history](../schema-workbench.sql). Projects use [project metadata](../schema-projects.sql), [collaboration](../schema-collaboration.sql) and [repository requests](../schema-repos.sql). Apply the [project file edits migration](../schema-project-file-edits.sql) after the repository schema and before deploying the portal. It keeps ordered changes to saved-file projects in one transaction. Then apply the [project creation migration](../schema-project-creation.sql) so the portal can save a project and its initial file selection together.

Apply the membership migration after the collaboration and lockdown schemas and before updating the portal. It records invitations, role changes and departures in the same transaction as the membership change. [Project membership migration](../schema-project-membership.sql)

Apply the project queue results migration after the repository schema. It updates the project thread when the worker cancels or refuses a job before launch and repairs older threads still marked as queued or running. [Project queue results migration](../schema-project-queue-results.sql)

Apply migrations through the configured Supabase connection, then reapply [the access policies](../schema-lockdown.sql) after adding tables. The TACC identity records come from [schema-tapis.sql](../schema-tapis.sql). On the configured host, `python3 scripts/lockdown.py` checks the authentication settings and reports drift. Its `apply` subcommand changes those settings. [Authentication settings tool](../scripts/lockdown.py)
