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

### Measure unit coverage

The [reader job](.github/workflows/portal-docs.yml) uploads separate reports for Python services and scripts, frontend JavaScript, and Svelte components and rune modules. It runs the isolated Python template, routing, pricing and summary cases for unit coverage and exercises all service tests as a separate suite. From `site/`, `npm run test:unit` measures the Node tests. After installing Chromium, `npm run test:components` mounts components in a browser and measures their source. The portal navigation tests exercise the production build separately.

CI requires full statement and branch coverage across the Python services and operator scripts. The worker integration suite also runs the prover access command against disposable Postgres and checks each decision from a separate process. The frontend job requires full coverage for project import expansion in `flatten.js` and tool request forms in `form.js`.

### Check the portal in Chromium

In `site/`, run `npx playwright install chromium`, `npm run build` and `npm run test:browser`. This loads the built site in a fresh profile, searches the local guide with the gateway offline and checks the signed-out experience.

To exercise the catalog and guide reader against Engine, prepare the compiled worker in the [Engine integration fixture](https://github.com/by-eureka/eureka-engine/pull/4). From the Engine checkout, run the following with the path to your Web checkout. Both servers bind to loopback and the browser uses a fresh profile. The test loads the live tool catalog and checks that the Web form can submit and share each advertised example with its published arguments and defaults.

```sh
python3 -m tests.integration.core_gateway npm --prefix /path/to/eureka-web/site run test:engine
```

### Test signed-in proof submission

Use the Engine revision pinned in the [paired browser workflow](.github/workflows/engine-browser.yml). Its shared tool fixtures cover all published tools against a compiled Lean worker and the signed-in workbench.

For a `repair_proofs` case whose input fails to elaborate, put a compilable `formal_statement` beside `args` in the case. A `consumer` is an optional Lean snippet appended to the repaired source. The Workbench and CLI verify the repaired source and consumer against that statement. The client follow-up check uses the original tool request’s import policy. A `have2sorry` case can supply `repair.terminal_tactics` and `repair.applied` for the Workbench's follow-up repair and verification.

From the Web checkout, run `python3 tests/integration/signed_in.py /path/to/eureka-engine`. Use Git, Docker, Supabase CLI 3.5.0, the compiled Engine worker and the same Chromium installation as the portal tests. The runner creates its own network, ports, database and build directory. It applies the project SQL files and enables the TACC token hook.

Chromium signs in through the Tapis callback and checks two workflows.

- **Submit a proof.** The workbench submits a complete proof, a placeholder, a changed theorem and a proof with a long Unicode comment. It repeats the complete proof while Comparator is unavailable and checks that the gateway attempts it again. The browser checks every verdict, finds each submission in the exported history, and opens the truncated run. It reads back the compiler diagnostic and failed declaration name when a submitted theorem uses an existing name.
- **Edit a Git project.** The workbench saves a file that imports a second module, leaves that module edited, and checks both files against Lean with a valid draft and a broken one. It delays a Git save while switching tabs and reloads both committed sources. A separate case delays a saved-file link while the user edits another file. It checks the subsequent Git commit’s path, contents and base revision, then reloads the editor.

The project Git service, Supabase Auth, Postgres, PostgREST, the gateway and Lean run locally. A fixture supplies the external TACC tenant. The build uses the temporary project's `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`. The test removes its project and volumes at the end.

The [Portal against Engine workflow](.github/workflows/engine-browser.yml) runs on pull requests that change files other than Markdown. You can also start it from Actions. It checks out a pinned commit from the public Engine repository over HTTPS. Pull requests targeting `dev` use the tested development pin. Stable targets use the stable pin. Local runs use the checkouts already on disk.

To check a harness change, run `node tests/contracts/harness-workflows.mjs /path/to/eureka` and `python3 tests/contracts/harness_jobs_contract.py /path/to/eureka`. CI uses a pinned harness revision for PRs and checks the current `dev` revision nightly.

### Test a recovered proof in the portal

This command checks a Git project from the proof form through the worker’s input builder.

```sh
python3 tests/integration/queued_proof.py /path/to/eureka --prepare-only
```

Use the harness toolchain in `examples/simple/lean-toolchain` and the signed-in browser prerequisites above. The test edits the Git project after the form opens it, then compiles the submitted snapshot with Lean. On the native Linux release runner the same test also submits a candidate through the harness and reopens the verified files in Chromium.

The [packaged harness workflow](.github/workflows/packaged-harness.yml) runs one-file and two-file jobs on Linux using the published Beam image. It checks the controller’s result and terminal event against the harness contract, then compares the files delivered to Web and VS Code. It uses pinned revisions on pull requests and follows the public development branches weekly. On `dev`, the one-file proofs come from the compiled Engine's lemma extraction, mixed-goal and named-branch repair, merge, and proof erasure contracts. Comparator checks the merged proofs against the original challenges, including cases with renamed universe parameters and unfolded statements. The erasure case checks a caller that supplies explicit universe arguments and verifies a proof using the retained `where` helper. In a two-file case, the importing proof uses source returned by Engine extraction. The signed-in browser opens the recovered proof and the extracted dependency.

The workflow kills a Web worker before its final job update commits. A fresh process must deliver the complete, independently verified project after the original candidate is withdrawn. A second runner restores the published proof files in an isolated Supabase project and interrupts the database write once. Chromium signs in through the TACC test tenant and opens and copies every verified file from the job page.

To repeat the database and browser check, download the `published-proof-fixtures` artifact from that workflow and extract it. Install the portal dependencies, Chromium, Docker and Supabase CLI as for the signed-in tests. From the Web checkout, run `python3 tests/integration/harness_delivery.py /path/to/extracted-fixtures`.


## Change a guide

Describe the task and expected result in an issue before changing a reader-facing workflow. Update the guide in the same PR and record the account type and paths you tested. [Report a documentation issue](https://github.com/by-eureka/eureka-web/issues/new)

| Subject | Source |
| --- | --- |
| Workbench and prover tasks | [Portal guide](docs/portal.md). The portal reads this same Markdown file. |
| Web service setup, access and recovery | [Operator guide](docs/operations.md), [worker settings](worker.py) and [sign-in settings](tapis_auth.py). |
| Tool schemas, compiler guides, API examples | [Eureka Engine](https://github.com/by-eureka/eureka-engine). The reader searches the gateway's guide collection. |
| Routes and their UI labels | [Portal router](site/src/app/lib/router.js) and [route components](site/src/app/routes). |

For an older installation, read the operator guide at the deployed Git commit. The Engine gateway serves the tool and environment guides that ship with its revision.
