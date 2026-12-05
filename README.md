# Eureka Web

Eureka Web is the browser workbench for Lean. You can check a file with Eureka Engine, ask the prover to work on a theorem or project, and review the resulting changes. The Engine documentation and environment catalog are open to readers. Using the workbench requires a TACC account.

## Check a file

1. Sign in with TACC and open the workbench. If the welcome screen appears, choose **Just show me the editor**.
2. Paste `example : 1 + 1 = 2 := by decide` and choose **Check**.
3. Change `2` to `3` and check again. Lean now shows an error on the theorem. Checking a file uses the selected Engine environment and requires no prover job.

[Open the workbench](https://by-eureka.org/app/) · [Submit a job and review the result](docs/portal.md) · [Browse the environment catalog](https://by-eureka.org/app/environments)

<a id="running"></a>
<a id="layout"></a>

## Work on the site

| Task | Guide |
| --- | --- |
| Preview a change or run the tests | [Local development](CONTRIBUTING.md#preview-the-portal) |
| Start or update an installation | [Run the web services](docs/operations.md#start-an-existing-installation) |
| <a id="tacc-accounts-only"></a>Approve a user or diagnose a waiting job | [Prover access](docs/operations.md#approve-prover-access) · [Job troubleshooting](docs/operations.md#diagnose-a-waiting-job) |
| <a id="supabase"></a>Recover a project or change the schema | [Project backups](docs/operations.md#recover-a-project) · [Database changes](docs/operations.md#change-the-database) |
| Correct a guide | [Documentation and feedback](CONTRIBUTING.md#change-a-guide) |

The [Engine gateway](https://github.com/by-eureka/eureka-engine) handles interactive tool calls. The [Eureka harness](https://github.com/by-eureka/eureka) runs queued prover jobs. This repository contains the portal, its TACC sign-in, project storage, and the worker that connects jobs to the harness.
