<script>
    // Prove with Eureka: hand a Lean file with `sorry`s to the Eureka prover (a
    // row in the `jobs` table that worker.py picks up) and follow the jobs live.
    // The source comes from the workbench ("Prove with Eureka" hands it over) or
    // from the editor here. `?preview` shows sample jobs and sends nothing.
    import { onMount, untrack } from "svelte";
    import LeanEditor from "../editor/LeanEditor.svelte";
    import SignInPanel from "../components/SignInPanel.svelte";
    import EmptyState from "../components/EmptyState.svelte";
    import { auth, handoff, takeHandoff, prefs, catalog, loadCatalog, loadFullCatalog, environmentInfo, toast } from "../lib/stores.svelte.js";
    import { describeEnvironment } from "../lib/environment.js";
    import { db } from "../../lib/supabase.js";
    import { runTool, fatal } from "../../lib/engine.js";
    import { declaredTheorems, parseNames, problems, EXAMPLE, MAX_NAMES } from "../../lib/lean.js";
    import { listJobs, jobElapsed, progressLine, cancelJob, JOB_STATUS, stoppable, jobStatus, startError } from "../data/jobs.js";
    import { getProverStatus, watchProverStatus, getModelKey, usageLine, usd, tokens, providerLabel } from "../data/prover.js";
    import ProverStatus from "../components/ProverStatus.svelte";
    import ModelKey from "../components/ModelKey.svelte";
    import { href, navigate } from "../lib/router.js";
    import { ms, ago, when, copyText } from "../lib/format.js";
    import { focus, btn, primary, input as inputClass, badge, card, small, link } from "../lib/styles.js";

    let { route } = $props();
    const preview = $derived((route.search ?? "").includes("preview"));

    // The form
    let source = $state("");
    let namesText = $state("");
    let namesEdited = $state(false);
    let attempted = $state(false);
    let detecting = $state(false);
    let detected = $state(null); // from extract_decls: names of sorried theorems, or null
    let submit = $state({ state: "idle", message: "" }); // idle | sending | done | error
    const guessed = $derived(declaredTheorems(source));
    const names = $derived(parseNames(namesText));
    const issues = $derived(problems(source, names));

    // Until the user edits the names, follow the file (Lean's answer when we have it, else the regex guess).
    $effect(() => {
        if (!namesEdited) namesText = (detected ?? guessed).join(", ");
    });
    $effect(() => { void source; detected = null; }); // the file changed: Lean's answer is stale

    // Ask Lean which theorems actually contain a sorry (extract_decls, is_sorry).
    async function detectWithLean() {
        if (!source.trim() || detecting) return;
        detecting = true;
        try {
            // dependencies_only keeps elaboration (so is_sorry is real) and skips the expensive
            // pretty-printing; elaborate_proofs=false would report is_sorry=false for every theorem.
            const result = await runTool("extract_decls", { content: source, environment: prefs.environment, dependencies_only: true });
            const f = fatal(result);
            if (f) { toast(f.message, { tone: "amber" }); return; }
            const found = Object.entries(result.documents ?? {}).filter(([, d]) => (d.kind === "theorem" || d.kind === "lemma") && d.is_sorry).map(([name]) => name);
            detected = found;
            namesEdited = false;
            if (!found.length) toast("Lean found no theorem with a sorry in this file.", { tone: "amber" });
        } catch (error) {
            toast(error.message || String(error), { tone: "rose" });
        } finally { detecting = false; }
    }

    async function send(event) {
        event.preventDefault();
        attempted = true;
        if (issues.length) return;
        if (preview) { submit = { state: "done", message: "Preview mode: nothing was sent." }; return; }
        submit = { state: "sending", message: "" };
        const { error } = await db.from("jobs").insert({ lean: source, theorems: names });
        if (error) {
            submit = { state: "error", message: error.code === "42501" ? "Submissions aren't open for your account right now." : error.message };
            return;
        }
        submit = { state: "done", message: "Queued. You can leave this page; the result will be here when you come back." };
        source = ""; namesEdited = false; attempted = false; detected = null;
        loadJobs();
    }

    // Prover status and the user's own model key
    let proverStatus = $state(null);
    let modelKey = $state(null);
    let keyLoaded = $state(false);
    let showKey = $state(false);
    async function loadProverStatus() {
        try { proverStatus = await getProverStatus(); } catch (e) { console.warn("prover status:", e.message); }
    }
    async function loadModelKey() {
        if (preview) { keyLoaded = true; return; }
        try { modelKey = await getModelKey(); } catch (e) { toast(e.message || String(e), { tone: "rose" }); }
        keyLoaded = true;
    }
    function manageKey() { showKey = !showKey; if (showKey) queueMicrotask(() => document.getElementById("model-key-title")?.scrollIntoView({ behavior: "smooth", block: "center" })); }

    // Jobs
    let jobs = $state(null);
    let jobsError = $state("");
    let now = $state(Date.now());
    let open = $state(new Set());
    async function loadJobs() {
        if (preview) return;
        try { jobs = await listJobs(50); jobsError = ""; } catch (e) { jobsError = e.message || String(e); jobs = jobs ?? []; }
        // A finished job also moved the key's counters.
        if (keyLoaded) loadModelKey();
    }
    const STATUS = JOB_STATUS;
    async function stop(job) {
        if (!confirm(job.status === "queued" ? "Remove this job from the queue?" : "Stop this job? The agents save their current candidate first; nothing is verified.")) return;
        try { await cancelJob(job.id); toast(job.status === "queued" ? "Removed from the queue." : "Stopping… the worker ends the run within a few seconds.", { timeout: 4000 }); loadJobs(); }
        catch (e) { toast(e.message || String(e), { tone: "rose" }); }
    }
    function elapsed(job) { const e = jobElapsed(job); return e == null ? "" : ms(e); }
    function toggle(id) { const s = new Set(open); s.has(id) ? s.delete(id) : s.add(id); open = s; }

    function useAgain(job) {
        source = job.lean;
        namesText = job.theorems.join(", ");
        namesEdited = true;
        window.scrollTo({ top: 0, behavior: "smooth" });
    }
    function openInWorkbench(job) {
        handoff.request = { tool: "check", body: { content: job.proof ?? job.lean, environment: prefs.environment } };
        navigate(href("workbench"));
    }
    function verify(job) {
        handoff.request = { tool: "verify_proof", body: { formal_statement: job.lean, content: job.proof, environment: catalog.environments?.some((e) => e.name === "lean-4.33.0") ? "lean-4.33.0" : prefs.environment }, autorun: true };
        navigate(href("workbench"));
    }
    async function copyProof(job) { toast((await copyText(job.proof)) ? "Proof copied" : "Could not copy", { timeout: 1500 }); }

    // Text handed over from the workbench ("Prove with Eureka").
    function consumeHandoff() {
        const pending = handoff.request;
        if (pending?.tool === "prove") {
            takeHandoff();
            source = pending.body?.content ?? "";
            namesEdited = false;
            if (source.trim()) detectWithLean();
        }
    }
    $effect(() => { void handoff.request; untrack(consumeHandoff); });

    let started = false;
    $effect(() => {
        if (auth.session && !started && !preview) { started = true; loadJobs(); loadModelKey(); }
    });

    onMount(() => {
        loadCatalog();
        const tick = setInterval(() => (now = Date.now()), 5000);
        let channel = null;
        loadProverStatus();
        const unwatch = watchProverStatus(loadProverStatus);
        if (preview) {
            keyLoaded = true;
            proverStatus = { vista_online: false, checked_at: new Date().toISOString(), worker_alive_at: new Date().toISOString(), detail: "unreachable (preview)", endpoint: "vista.tacc.utexas.edu", model: "DeepSeek-V4.1-Flash", fallback_model: "deepseek-flash" };
            const t = (m) => new Date(Date.now() - m * 60000).toISOString();
            jobs = [
                { id: "a", status: "running", theorems: ["Demo.sum_sq_nonneg"], created_at: t(6), started_at: t(4), lean: EXAMPLE, provider: "vista", model: "DeepSeek-V4.1-Flash" },
                { id: "b", status: "verified", theorems: ["two_mul_eq"], created_at: t(90), started_at: t(88), finished_at: t(81), provider: "deepseek", model: "deepseek-flash", cost_usd: 0.0132, usage: { input_tokens: 38120, cached_input_tokens: 21000, output_tokens: 4210, reasoning_tokens: 2900, turns: 6, cost_usd: 0.0132, attempts: [{ label: "agent-1", status: "verified", turns: 6, usage: { input_tokens: 38120, cached_input_tokens: 21000, output_tokens: 4210, reasoning_tokens: 2900 } }] }, lean: "theorem two_mul_eq (n : ℕ) : 2 * n = n + n := by\n  sorry\n", proof: "theorem two_mul_eq (n : ℕ) : 2 * n = n + n := by\n  exact Nat.two_mul n\n", log: "Lean default kernel accepts the solution\nYour solution is okay!" },
                { id: "c", status: "failed", theorems: ["hard_one"], created_at: t(1500), started_at: t(1499), finished_at: t(1380), lean: "theorem hard_one : False := by\n  sorry\n", log: "no agent produced a verified proof" },
                { id: "d", status: "queued", theorems: ["next_one"], created_at: t(1), lean: "theorem next_one : True := by\n  sorry\n" },
            ];
        } else {
            channel = db.channel("jobs").on("postgres_changes", { event: "*", schema: "public", table: "jobs" }, loadJobs).subscribe();
        }
        return () => { clearInterval(tick); unwatch(); if (channel) db.removeChannel(channel); };
    });
    const signedIn = $derived(preview || !!auth.session);
    // The harness toolchain (lean-4.33.0) as the catalog records it.
    const HARNESS = "lean-4.33.0";
    const harness = $derived.by(() => { void catalog.environments; void catalog.full; return environmentInfo(HARNESS); });
    const harnessText = $derived(harness ? describeEnvironment(harness) : "Lean 4.33.0 and Mathlib");
    $effect(() => { if (!harness) loadFullCatalog(); });
</script>

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6">
    <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
            <h1 class="text-lg font-semibold text-white">Prove with Eureka</h1>
            <p class="mt-0.5 max-w-3xl text-sm leading-6 text-zinc-500">Hand a Lean file with <code class="font-mono text-zinc-400">sorry</code> where you want proofs to Eureka's AI prover. It works in the harness's sandbox against <span class="font-mono text-zinc-400">{harnessText}</span>, and every proof it returns has been checked by Lean. Jobs take minutes to hours; you can leave and come back.</p>
        </div>
        {#if preview}<span class={badge("amber")}>preview: nothing is sent</span>{/if}
    </div>

    {#if auth.session === undefined && !preview}
        <div class="mt-6 grid gap-4 lg:grid-cols-5"><div class="wb-skeleton h-72 lg:col-span-3"></div><div class="wb-skeleton h-72 lg:col-span-2"></div></div>
    {:else if !signedIn}
        <div class="mt-8 grid gap-6 lg:grid-cols-[minmax(0,1fr)_28rem]">
            <div class="{card} p-5">
                <h2 class="text-sm font-semibold text-white">Proving needs an account</h2>
                <p class="mt-1.5 text-sm leading-6 text-zinc-400">A job runs for minutes to hours on shared machines, so we tie it to a person. Sign in and your theorems, their status and the verified proofs stay with you. The rest of the workbench works without signing in.</p>
                <pre class="wb-scroll mt-4 overflow-auto rounded-md bg-zinc-950/80 p-3 font-mono text-xs leading-5 text-zinc-300 ring-1 ring-white/5">{EXAMPLE}</pre>
            </div>
            <SignInPanel title="Sign in to prove" intro="Use GitHub or your email. There's no password to set." />
        </div>
    {:else}
        <div class="mt-4">
            <ProverStatus status={proverStatus} {modelKey} {keyLoaded} {now} onmanage={manageKey} />
        </div>
        {#if showKey}
            <div class="mt-4"><ModelKey {modelKey} onchange={loadModelKey} onclose={() => (showKey = false)} /></div>
        {/if}
        <div class="mt-5 grid gap-6 lg:grid-cols-5">
            <!-- New job -->
            <section aria-labelledby="new-title" class="min-w-0 lg:col-span-3">
                <form onsubmit={send} novalidate class="space-y-4">
                    <div>
                        <div class="flex flex-wrap items-end justify-between gap-2">
                            <label for="prove-lean" id="new-title" class="block text-sm font-medium text-zinc-200">Lean file</label>
                            <div class="flex items-center gap-1">
                                <button type="button" onclick={() => { source = EXAMPLE; namesEdited = false; }} class={small}>Load an example</button>
                                <a href={href("workbench")} class={small}>Edit in the workbench</a>
                            </div>
                        </div>
                        <div id="prove-lean" class="mt-1.5 h-80 rounded-lg border border-white/10 bg-zinc-950/40">
                            <LeanEditor bind:value={source} minHeight="20rem" placeholder={"import Mathlib\n\ntheorem my_result (n : ℕ) : n + 0 = n := by\n  sorry"} onrun={send} />
                        </div>
                        <p class="mt-1.5 text-xs text-zinc-500">Checked against the harness toolchain ({HARNESS}: {harnessText}). The statements are exactly what Lean will verify, so read them carefully.</p>
                    </div>

                    <div>
                        <div class="flex flex-wrap items-end justify-between gap-2">
                            <label for="prove-names" class="block text-sm font-medium text-zinc-200">Theorems to prove <span class="text-xs font-normal text-zinc-500">(up to {MAX_NAMES})</span></label>
                            <button type="button" onclick={detectWithLean} disabled={detecting || !source.trim()} class={small} title="Run extract_decls and keep the theorems whose proof is a sorry">{detecting ? "Asking Lean…" : "Detect with Lean"}</button>
                        </div>
                        <input id="prove-names" bind:value={namesText} oninput={() => (namesEdited = true)} spellcheck="false" autocapitalize="off" placeholder="my_result" aria-describedby="names-help" class="mt-1.5 {inputClass} font-mono" />
                        <p id="names-help" class="mt-1.5 text-xs text-zinc-500">
                            {#if namesEdited && (detected ?? guessed).length}
                                Edited by hand. <button type="button" onclick={() => (namesEdited = false)} class={link}>Use the {(detected ?? guessed).length} found in the file</button>
                            {:else if detected}
                                {detected.length} theorem{detected.length === 1 ? "" : "s"} with a <span class="font-mono">sorry</span>, found by Lean. Separate names with commas.
                            {:else}
                                Filled in from the file (a text scan, with namespaces); “Detect with Lean” asks the engine which theorems really contain a sorry. Separate names with commas.
                            {/if}
                        </p>
                    </div>

                    {#if attempted && issues.length}
                        <ul class="list-disc space-y-0.5 rounded-md border border-rose-400/25 bg-rose-400/[0.05] p-3 pl-7 text-sm text-rose-200" role="alert">
                            {#each issues as issue}<li>{issue}</li>{/each}
                        </ul>
                    {/if}

                    <div class="flex flex-wrap items-center gap-3">
                        <button type="submit" disabled={submit.state === "sending"} class="{primary} disabled:cursor-wait">{submit.state === "sending" ? "Submitting…" : "Prove with Eureka"}</button>
                        <p aria-live="polite" class="text-sm {submit.state === 'error' ? 'text-rose-300' : 'text-zinc-400'}">{submit.state === "done" || submit.state === "error" ? submit.message : ""}</p>
                    </div>
                </form>
            </section>

            <!-- Jobs -->
            <section aria-labelledby="jobs-title" class="min-w-0 lg:col-span-2">
                <div class="flex items-baseline justify-between">
                    <h2 id="jobs-title" class="text-sm font-semibold text-white">Your theorems</h2>
                    <span class="text-xs text-zinc-500">updates live · <a href={href("proofs")} class={link}>ledger</a></span>
                </div>
                {#if jobsError}
                    <p class="mt-3 rounded-md border border-rose-400/25 bg-rose-400/[0.05] p-3 text-sm text-rose-200" role="alert">{jobsError}</p>
                {:else if jobs === null}
                    <div class="mt-3 space-y-2">{#each [1, 2, 3] as _}<div class="wb-skeleton h-16"></div>{/each}</div>
                {:else if !jobs.length}
                    <div class="mt-3"><EmptyState compact title="Nothing yet" body="Submit a theorem and it shows up here with its status; proofs appear as soon as Lean has checked them." /></div>
                {:else}
                    <ul class="mt-3 space-y-2">
                        {#each jobs as job (job.id)}
                            {@const status = jobStatus(job)}
                            {@const notStarted = startError(job)}
                            {@const expanded = open.has(job.id)}
                            <li class="{card} p-3">
                                <div class="flex items-start justify-between gap-3">
                                    <button type="button" onclick={() => toggle(job.id)} aria-expanded={expanded} class="min-w-0 truncate text-left font-mono text-sm text-zinc-100 hover:text-white {focus}" title={job.theorems.join(", ")}>{job.theorems.join(", ")}</button>
                                    <span class={badge(status.tone)}>{#if job.status === "running"}<span class="size-1.5 animate-pulse rounded-full bg-sky-300" aria-hidden="true"></span>{/if}{status.label}</span>
                                </div>
                                <p class="mt-1 text-xs text-zinc-500" title={when(job.created_at)}>
                                    Submitted {ago(job.created_at, now)}{#if job.status === "running"} · running for {elapsed(job)}{/if}{#if job.finished_at && job.started_at} · took {elapsed(job)}{/if}{#if job.provider} · <span class={job.provider === "deepseek" ? "text-sky-300" : ""} title={job.model ?? ""}>{providerLabel(job)}</span>{/if}{#if job.pool === "local"} · <span class="text-amber-300" title="The Tapis sandbox pool was unreachable; the sandboxes ran on the server's failsafe pool">local sandboxes</span>{/if}
                                </p>
                                {#if notStarted}
                                    <p class="mt-1 rounded border border-amber-400/25 bg-amber-400/[0.06] px-2 py-1 text-xs text-amber-100" role="alert">{notStarted}</p>
                                {/if}
                                {#if job.status === "running" && job.progress}
                                    <p class="mt-0.5 text-xs text-sky-200/90" title="What the agent is doing">{progressLine(job.progress, now) || "starting"}</p>
                                {/if}
                                {#if job.usage}
                                    <p class="mt-0.5 text-xs text-zinc-500" title="Tokens used by the harness run">
                                        {usageLine(job.usage)}{#if job.provider === "deepseek"} · <span class="text-zinc-300">{usd(job.cost_usd ?? job.usage.cost_usd, 4)}</span>{/if}
                                    </p>
                                {/if}
                                {#if job.proof}
                                    <div class="mt-2 rounded-md border border-emerald-400/20 bg-zinc-950/40">
                                        <div class="flex items-center justify-between px-2 pt-1">
                                            <span class="text-[11px] text-emerald-300">Checked by Lean</span>
                                            <span class="flex items-center gap-1"><button type="button" onclick={() => copyProof(job)} class={small}>Copy</button><button type="button" onclick={() => toggle(job.id)} class={small}>{expanded ? "Hide" : "Show proof"}</button></span>
                                        </div>
                                        {#if expanded}<div class="h-64"><LeanEditor value={job.proof} readOnly minHeight="16rem" /></div>{/if}
                                    </div>
                                {/if}
                                <div class="mt-2 flex flex-wrap items-center gap-1">
                                    {#if job.status !== "queued"}<a href={href("job", { id: job.id })} class="{small} {job.status === 'running' ? 'text-sky-200' : ''}">{job.status === "running" ? "Watch live" : "What the agent did"}</a>{/if}
                                    {#if stoppable(job)}{#if job.cancel_requested_at}<span class="{small} cursor-default text-amber-300">stopping…</span>{:else}<button type="button" onclick={() => stop(job)} class="{small} text-rose-300 hover:text-rose-200">Stop</button>{/if}{/if}
                                    <button type="button" onclick={() => openInWorkbench(job)} class={small}>Open in workbench</button>
                                    {#if job.proof}<button type="button" onclick={() => verify(job)} class={small} title="Run verify_proof with the statement and this proof">Verify</button>{/if}
                                    <button type="button" onclick={() => useAgain(job)} class={small}>Edit and submit again</button>
                                </div>
                                {#if expanded}
                                    {#if job.log}
                                        <details class="mt-2" open={job.status === "failed"}>
                                            <summary class="cursor-pointer text-xs text-zinc-400 hover:text-white {focus}">{job.status === "failed" ? "See how far it got" : "Run log"}</summary>
                                            <pre class="wb-scroll mt-1.5 max-h-60 overflow-auto rounded-md bg-zinc-950/80 p-2.5 font-mono text-[11px] leading-4 text-zinc-400 ring-1 ring-white/5">{job.log}</pre>
                                        </details>
                                    {/if}
                                    {#if job.usage?.attempts?.length}
                                        <details class="mt-2">
                                            <summary class="cursor-pointer text-xs text-zinc-400 hover:text-white {focus}">Tokens per agent ({job.usage.attempts.length})</summary>
                                            <table class="mt-1.5 w-full text-[11px]">
                                                <thead><tr class="text-left text-zinc-500"><th class="py-0.5 pr-2 font-medium">agent</th><th class="py-0.5 pr-2 font-medium">outcome</th><th class="py-0.5 pr-2 font-medium">turns</th><th class="py-0.5 pr-2 font-medium">in</th><th class="py-0.5 pr-2 font-medium">cached</th><th class="py-0.5 pr-2 font-medium">out</th><th class="py-0.5 font-medium">reasoning</th></tr></thead>
                                                <tbody class="font-mono text-zinc-300">
                                                    {#each job.usage.attempts as a, i (i)}
                                                        <tr><td class="py-0.5 pr-2">{a.label ?? "—"}</td><td class="py-0.5 pr-2 font-sans">{a.status ?? a.termination ?? "—"}</td><td class="py-0.5 pr-2">{a.turns ?? "—"}</td><td class="py-0.5 pr-2">{tokens(a.usage?.input_tokens)}</td><td class="py-0.5 pr-2">{tokens(a.usage?.cached_input_tokens)}</td><td class="py-0.5 pr-2">{tokens(a.usage?.output_tokens)}</td><td class="py-0.5">{tokens(a.usage?.reasoning_tokens)}</td></tr>
                                                    {/each}
                                                </tbody>
                                            </table>
                                            {#if job.usage.pricing}<p class="mt-1 text-[11px] text-zinc-500">Cost {job.usage.pricing}.</p>{/if}
                                        </details>
                                    {/if}
                                    <details class="mt-2">
                                        <summary class="cursor-pointer text-xs text-zinc-400 hover:text-white {focus}">What you sent</summary>
                                        <pre class="wb-scroll mt-1.5 max-h-60 overflow-auto rounded-md bg-zinc-950/80 p-2.5 font-mono text-[11px] leading-4 text-zinc-300 ring-1 ring-white/5">{job.lean}</pre>
                                    </details>
                                {/if}
                            </li>
                        {/each}
                    </ul>
                {/if}
            </section>
        </div>
    {/if}
</div>
