# Develop Eureka Web

## Preview the portal

Use Node.js 22 LTS (22.12 or later in that series) or Node.js 24 with npm. From the checkout root, install the locked dependencies and start Vite.

```sh
cd site
npm ci
npm run dev -- --host 127.0.0.1
```

Open the local URL printed by Vite. Try `/app/docs/portal` to read the workbench guide without signing in or starting the worker. Vite serves the frontend. Engine-backed guides, catalog entries and live tool calls require a gateway. To select a development gateway, set `localStorage.engineBase` to its URL in the browser and reload. TACC sign-in and project storage also require their server-side services. [Deployment topology](docs/operations.md#request-routing)

## Test a change

Run the service tests on Linux with Git and Python 3.11 or later. The worker checks running processes through Linux procfs. The reader tests and production build also run on macOS. From the checkout root:

```sh
python3 -m unittest discover -s tests
node --test tests/*.test.mjs
(cd site && npm run build)
```

The [Portal guide workflow](.github/workflows/portal-docs.yml) runs these checks on pull requests. The production build writes `site/dist/`. For a route change, open its address directly in a fresh browser tab as well as by navigation. For documentation changes, follow a section link, run the example and check the narrow-screen reader.

## Change a guide

Describe the task and expected result in an issue before changing a reader-facing workflow. Update the guide in the same PR and record the account type and paths you tested. [Report a documentation issue](https://github.com/by-eureka/eureka-web/issues/new)

| Subject | Source |
| --- | --- |
| Workbench and prover tasks | [Portal guide](docs/portal.md). The portal reads this same Markdown file. |
| Web service setup, access and recovery | [Operator guide](docs/operations.md), [worker settings](worker.py) and [sign-in settings](tapis_auth.py). |
| Tool schemas, compiler guides, API examples | [Eureka Engine](https://github.com/by-eureka/eureka-engine). The reader searches the gateway's guide collection. |
| Routes and their UI labels | [Portal router](site/src/app/lib/router.js) and [route components](site/src/app/routes). |

For an older installation, read the operator guide at the deployed Git commit. The Engine gateway serves the tool and environment guides that ship with its revision.
