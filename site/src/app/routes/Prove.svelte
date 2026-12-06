<script>
    // Prove with Eureka: hand Lean to the Eureka prover (a row in the `jobs` table that
    // worker.py picks up) and follow the jobs live. A job is one of the harness's workflows
    // (prove, disprove, draft, formalize, autoformalize a paper, golf, refactor, review, ...)
    // on one Lean file or a project of several. The source comes from the workbench ("Prove
    // with Eureka" hands it over), a saved project, uploads, or the editor here. `?preview`
    // shows sample jobs and sends nothing.
    import { onMount, untrack } from "svelte";
    import LeanEditor from "../editor/LeanEditor.svelte";
    import SignInPanel from "../components/SignInPanel.svelte";
    import EmptyState from "../components/EmptyState.svelte";
    import { auth, handoff, takeHandoff, prefs, catalog, loadCatalog, loadFullCatalog, environmentInfo, toast } from "../lib/stores.svelte.js";
    import { describeEnvironment } from "../lib/environment.js";
    import { db } from "../../lib/supabase.js";
    import { runTool, fatal } from "../../lib/engine.js";
    import { characterCount, projectTheorems, theoremsWithSorry, parseNames, jobProblems, arxivId, projectPath, moduleOf, workflowOf, WORKFLOWS, WORKFLOW, EXAMPLE, DRAFT_EXAMPLE, STARTER, MAX_NAMES, MAX_PAPER } from "../../lib/lean.js";
    import { listJobs, submitJob, jobFiles, jobTitle, jobElapsed, progressLine, cancelJob, stoppable, jobStatus, startError, sandboxLabel } from "../data/jobs.js";
    import { getProverStatus, watchProverStatus, getModelKey, getServiceSpend, usageLine, usd, tokens, providerLabel, getProverAccess, requestProverAccess } from "../data/prover.js";
    import { listProjects, projectFiles } from "../data/projects.js";
    import ProverStatus from "../components/ProverStatus.svelte";
    import ModelKey from "../components/ModelKey.svelte";
    import { href, navigate } from "../lib/router.js";
    import { ms, ago, when, copyText } from "../lib/format.js";
    import { focus, btn, primary, input as inputClass, textarea as textareaClass, badge, card, small, link } from "../lib/styles.js";

    let { route } = $props();
    const preview = $derived((route.search ?? "").includes("preview"));

    // The form: a workflow, the Lean files (one entry without a path = a single file), the
    // informal source for the formalizing workflows, the theorem names.
    let workflow = $state("autoprove");
    let files = $state([{ path: "", content: "" }]);
    let active = $state(0);
    let prompt = $state("");
    let paperMode = $state("none"); // none | arxiv | text
    let arxivText = $state("");
    let paperText = $state("");
    let paperName = $state("");
    let namesText = $state("");
    let namesEdited = $state(false);
    let attempted = $state(false);
    let detecting = $state(false);
    let detectionId = 0;
    let detected = $state(null); // from extract_decls: names of sorried theorems, or null
    let submit = $state({ state: "idle", message: "" }); // idle | sending | done | error
    let sending = $state(false);
    let formOpen = $state(false); // the form for free-standing jobs; the workbench is the main way in
    const w = $derived(WORKFLOW[workflow]);
    const GROUPS = ["Prove", "Formalize", "Improve", "Understand"];
    const drafting = $derived(w.group === "Formalize");
    const project = $derived(files.length > 1 || !!files[0].path);
    const current = $derived(files[Math.min(active, files.length - 1)]);
    const allSource = $derived(files.map((f) => f.content).join("\n"));
    const guessed = $derived(w.names === "none" ? [] : w.sorry === true ? files.flatMap((f) => theoremsWithSorry(f.content)) : projectTheorems(files));
    const names = $derived(w.names === "none" ? [] : parseNames(namesText));
    const paper = $derived(!drafting || paperMode === "none" ? null : paperMode === "arxiv" ? { arxiv: arxivId(arxivText), arxivInput: arxivText.trim() } : { text: paperText, name: paperName });
    const issues = $derived(jobProblems({ workflow, files, project, names, prompt, paper }));

    // Until the user edits the names, follow the files (Lean's answer when we have it, else the text scan).
    $effect(() => {
        if (!namesEdited) namesText = (detected ?? guessed).slice(0, w.names === "one" ? 1 : MAX_NAMES).join(", ");
    });
    $effect(() => { void allSource; detected = null; }); // the files changed: Lean's answer is stale

    // Ask Lean which theorems actually contain a sorry (extract_decls, is_sorry). One file only:
    // the engine does not know a project's other modules.
    async function detectWithLean() {
        if (!current.content.trim() || project) return;
        const requestId = ++detectionId;
        const source = current.content, flow = workflow, initialNames = namesText, edited = namesEdited;
        const stillCurrent = () => requestId === detectionId && !project && current.content === source
            && workflow === flow && namesEdited === edited && (!edited || namesText === initialNames);
        detecting = true;
        try {
            // dependencies_only keeps elaboration (so is_sorry is real) and skips the expensive
            // pretty-printing; elaborate_proofs=false would report is_sorry=false for every theorem.
            const result = await runTool("extract_decls", { content: source, environment: harnessEnv, dependencies_only: true });
            if (!stillCurrent()) return;
            const f = fatal(result);
            if (f) { toast(f.message, { tone: "amber" }); return; }
            const found = Object.entries(result.documents ?? {}).filter(([, d]) => (d.kind === "theorem" || d.kind === "lemma") && (w.sorry !== true || d.is_sorry)).map(([name]) => name);
            detected = found;
            namesEdited = false;
            if (!found.length) toast(w.sorry === true ? "Lean found no theorem with a sorry in this file." : "Lean found no theorem in this file.", { tone: "amber" });
        } catch (error) {
            if (stillCurrent()) toast(error.message || String(error), { tone: "rose" });
        } finally { if (requestId === detectionId) detecting = false; }
    }

    function pickWorkflow(id) {
        workflow = id; attempted = false; detected = null; namesEdited = false; submit = { state: "idle", message: "" };
        if (WORKFLOW[id].group !== "Formalize") paperMode = "none";
    }

    // Files of a project
    function uniquePath(base) {
        const taken = new Set(files.map((f) => f.path.toLowerCase()));
        if (!taken.has(base.toLowerCase())) return base;
        const stem = base.replace(/\.lean$/, "");
        for (let i = 2; ; i++) if (!taken.has(`${stem}${i}.lean`.toLowerCase())) return `${stem}${i}.lean`;
    }
    function addFile() {
        if (!files[0].path) files[0].path = "Main.lean";
        const folder = files[0].path.includes("/") ? files[0].path.split("/")[0] + "/" : "";
        files.push({ path: uniquePath(folder + "Lemmas.lean"), content: STARTER });
        active = files.length - 1;
    }
    function removeFile(i) {
        if (files.length === 1) { files[0] = { path: "", content: "" }; return; }
        files.splice(i, 1);
        if (files.length === 1) files[0].path = "";
        active = Math.min(active, files.length - 1);
    }
    function setFiles(next, { keepNames = false } = {}) {
        files = next.length ? next : [{ path: "", content: "" }];
        active = 0; detected = null; if (!keepNames) namesEdited = false;
    }
    async function upload(event) {
        const picked = [...(event.target.files ?? [])];
        event.target.value = "";
        if (!picked.length) return;
        const loaded = await Promise.all(picked.map(async (f) => ({ path: projectPath(f.webkitRelativePath || f.name), content: await f.text() })));
        const empty = files.length === 1 && !files[0].content.trim();
        if (empty && loaded.length === 1) { setFiles([{ path: "", content: loaded[0].content }]); return; }
        const kept = empty ? [] : files.map((f, i) => ({ ...f, path: f.path || (i === 0 ? "Main.lean" : f.path) }));
        const merged = [...kept];
        for (const f of loaded) {
            const at = merged.findIndex((m) => m.path.toLowerCase() === f.path.toLowerCase());
            if (at >= 0) merged[at] = f; else merged.push(f);
        }
        setFiles(merged);
    }
    // Saved projects (the Projects page) as a source of files.
    let projects = $state(null);
    let showProjects = $state(false);
    let listError = $state("");
    let listingProjects = false;
    let loadingProject = $state("");
    let projectRead = 0;
    async function toggleProjects() {
        showProjects = !showProjects;
        if (showProjects && projects === null && !listingProjects) {
            listingProjects = true;
            listError = "";
            try { projects = (await listProjects()).filter((p) => p.repo_ready || p.engine_project_files?.length); }
            catch (e) { listError = e.message || String(e); }
            finally { listingProjects = false; }
        }
    }
    async function loadProject(p) {
        showProjects = false;
        const read = ++projectRead;
        const original = submission;
        loadingProject = p.name;
        try {
            const rows = await projectFiles(p.id);
            if (read !== projectRead) return;
            if (submission !== original) { toast("Your draft changed while the project was opening.", { tone: "amber" }); return; }
            if (!rows.length) { toast("That project has no files.", { tone: "amber" }); return; }
            const next = [];
            for (const r of rows) {
                let path = projectPath(r.name);
                while (next.some((f) => f.path.toLowerCase() === path.toLowerCase())) path = path.replace(/\.lean$/, "_.lean");
                next.push({ path, content: r.content ?? "" });
            }
            setFiles(next.length === 1 && !p.repo_ready ? [{ path: "", content: next[0].content }] : next);
            toast(`Loaded ${rows.length} file${rows.length === 1 ? "" : "s"} from ${p.name}. Check that the imports name these modules.`, { timeout: 5000 });
        } catch (e) {
            if (read === projectRead) toast(e.message || String(e), { tone: "rose" });
        } finally { if (read === projectRead) loadingProject = ""; }
    }
    // A paper usually wants its declarations spread over modules: definitions, lemmas, results.
    function moduleSkeleton() {
        const folder = (paperMode === "arxiv" && arxivId(arxivText) ? "Paper" : "Formalization");
        setFiles([
            { path: `${folder}/Definitions.lean`, content: "import Mathlib\n\n/-! Definitions and notation of the source. -/\n" },
            { path: `${folder}/Lemmas.lean`, content: `import ${folder}.Definitions\n\n/-! Auxiliary lemmas. -/\n` },
            { path: `${folder}/Main.lean`, content: `import ${folder}.Lemmas\n\n/-! The main results. -/\n` },
        ]);
    }
    async function uploadPaper(event) {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        if (/\.pdf$/i.test(file.name)) { toast("A PDF cannot be read here. Give the arXiv id, or upload the paper's .tex or text.", { tone: "amber", timeout: 6000 }); return; }
        const text = await file.text();
        if (characterCount(text) > MAX_PAPER) { toast(`That file is over ${MAX_PAPER.toLocaleString()} characters.`, { tone: "amber" }); return; }
        paperText = text; paperName = file.name; paperMode = "text";
    }

    const submission = $derived({
        workflow, project, names, prompt, refute: w.names === "one" ? names[0] : null,
        paper: paper && (paper.arxiv || paper.text?.trim()) ? paper : null,
        files: files.map(f => ({ path: f.path, content: drafting && !f.content.trim() ? STARTER : f.content })),
    });

    async function send(event) {
        event?.preventDefault?.();
        if (sending || loadingProject || !approved) return;
        attempted = true;
        if (issues.length) return;
        if (preview) { submit = { state: "done", message: "Preview mode: nothing was sent." }; return; }
        const sent = submission;
        sending = true;
        submit = { state: "sending", message: "" };
        try {
            await submitJob(sent);
        } catch (error) {
            submit = { state: "error", message: error.code === "42501" ? "Submissions aren't open for your account right now." : error.message || String(error) };
            return;
        } finally { sending = false; }
        if (submission !== sent) {
            submit = { state: "done", message: "Job queued. Your newer edits are still in the form." };
            loadJobs();
            return;
        }
        submit = { state: "done", message: "Queued. You can leave this page; the result will be here when you come back." };
        setFiles([{ path: "", content: "" }]); prompt = ""; paperMode = "none"; arxivText = ""; paperText = ""; paperName = ""; attempted = false;
        loadJobs();
    }

    // Prover status and the user's own model key
    let proverStatus = $state(null);
    let modelKey = $state(null);
    let keyLoaded = $state(false);
    let keyReadError = $state("");
    let keyRead = 0;
    let showKey = $state(new URLSearchParams(location.search).has("model")); // /app/prove?model opens the panel
    let spend = $state(null); // what this account has used of the service's key
    async function loadProverStatus() {
        try { proverStatus = await getProverStatus(); } catch (e) { console.warn("prover status:", e.message); }
    }
    async function loadModelKey() {
        if (preview) { keyLoaded = true; return; }
        const read = ++keyRead;
        keyReadError = "";
        try {
            const next = await getModelKey();
            if (read === keyRead) { modelKey = next; keyLoaded = true; }
        } catch (e) {
            if (read === keyRead) {
                keyReadError = e.message || String(e);
                toast(keyReadError, { tone: "rose" });
            }
        }
    }
    // A new or changed setting is tried by the worker within about half a minute: ask again
    // until its answer is in.
    $effect(() => {
        if (!modelKey || modelKey.checked_at || preview) return;
        const timer = setInterval(loadModelKey, 5000);
        return () => clearInterval(timer);
    });
    function manageKey() { showKey = !showKey; if (showKey) queueMicrotask(() => document.getElementById("model-key-title")?.scrollIntoView({ behavior: "smooth", block: "center" })); }

    // Jobs
    let jobs = $state(null);
    let jobsError = $state("");
    let now = $state(Date.now());
    let open = $state(new Set());
    let shownFile = $state({}); // job id -> index of the result file shown
    async function loadJobs() {
        if (preview) return;
        try { jobs = await listJobs(50); jobsError = ""; } catch (e) { jobsError = e.message || String(e); jobs = jobs ?? []; }
        // A finished job also moved the key's counters.
        if (keyLoaded) loadModelKey();
        try { spend = await getServiceSpend(); } catch { spend = null; }
    }
    async function stop(job) {
        if (!confirm(job.status === "queued" ? "Remove this job from the queue?" : "Stop this job? The agents save their current candidate first; nothing is verified.")) return;
        try { await cancelJob(job.id); toast(job.status === "queued" ? "Removed from the queue." : "Stopping… the worker ends the run within a few seconds.", { timeout: 4000 }); loadJobs(); }
        catch (e) { toast(e.message || String(e), { tone: "rose" }); }
    }
    function elapsed(job) { const e = jobElapsed(job); return e == null ? "" : ms(e); }
    function toggle(id) { const s = new Set(open); s.has(id) ? s.delete(id) : s.add(id); open = s; }

    // Put files back in the form, for the same or the next workflow (a draft goes on to be
    // proved, a proof to be golfed).
    function load(next, flow, { theorems = null, text = "", keepPaths = false } = {}) {
        workflow = flow;
        setFiles(next.map((f) => ({ path: keepPaths || next.length > 1 ? f.path : "", content: f.content })));
        prompt = text; paperMode = "none"; attempted = false; submit = { state: "idle", message: "" };
        if (theorems) { namesText = theorems.join(", "); namesEdited = true; } else namesEdited = false;
        formOpen = true;
        window.scrollTo({ top: 0, behavior: "smooth" });
    }
    const results = (job) => (job.result_files?.length ? job.result_files : job.proof ? [{ path: "", content: job.proof }] : []);
    function useAgain(job) { load(jobFiles(job), job.workflow ?? "autoprove", { theorems: job.theorems, text: job.spec?.prompt ?? "", keepPaths: !!job.spec?.files?.length }); if (job.spec?.paper?.arxiv) { paperMode = "arxiv"; arxivText = job.spec.paper.arxiv; } }
    function proveDraft(job) { load(results(job), "autoprove"); toast("The draft is in the editor. Read the statements: they are what Lean will verify.", { timeout: 6000 }); }
    function improve(job, flow) { load(results(job), flow, { theorems: job.theorems }); }
    function openInWorkbench(content) {
        handoff.request = { tool: "check", body: { content, environment: harnessEnv } };
        navigate(href("workbench"));
    }
    function verify(job) {
        handoff.request = { tool: "verify_proof", body: { formal_statement: job.lean, content: job.proof, environment: harnessEnv }, autorun: true };
        navigate(href("workbench"));
    }
    async function copy(text, what = "Copied") { toast((await copyText(text)) ? what : "Could not copy", { timeout: 1500 }); }

    // Text handed over from the workbench ("Prove with Eureka").
    function consumeHandoff() {
        const pending = handoff.request;
        if (pending?.tool === "prove") {
            takeHandoff();
            formOpen = true;
            setFiles([{ path: "", content: pending.body?.content ?? "" }]);
            if (current.content.trim() && workflow === "autoprove") detectWithLean();
        }
    }
    $effect(() => { void handoff.request; untrack(consumeHandoff); });

    let started = false;
    $effect(() => {
        if (auth.session && !started && !preview) { started = true; loadJobs(); loadModelKey(); loadAccess(); }
    });

    // Proving needs our approval per TACC account (prover_access): undefined while loading,
    // then null (never asked) | "requested" | "approved" | "denied".
    let access = $state(undefined);
    let accessNote = $state("");
    let asking = $state(false);
    let accessError = $state("");
    async function loadAccess() {
        try { access = await getProverAccess(); } catch (e) { accessError = e.message || String(e); access = null; }
    }
    async function askAccess(event) {
        event?.preventDefault();
        asking = true; accessError = "";
        try { access = await requestProverAccess(accessNote); } catch (e) { accessError = e.message || String(e); }
        asking = false;
    }
    const approved = $derived(preview || access === "approved");

    onMount(() => {
        loadCatalog();
        const tick = setInterval(() => (now = Date.now()), 5000);
        let channel = null;
        loadProverStatus();
        const unwatch = watchProverStatus(loadProverStatus);
        if (preview) {
            keyLoaded = true;
            proverStatus = { vista_online: false, checked_at: new Date().toISOString(), worker_alive_at: new Date().toISOString(), detail: "unreachable (preview)", endpoint: "", model: "", fallback_model: "", serving: "", serving_detail: "Eureka provides no model of its own; jobs run on the model, gateway and key you choose", pool: "tapis", pool_online: true, pool_detail: "one TACC pod per agent", harness: "dev", lean: "Lean 4.35.0" };
            const t = (m) => new Date(Date.now() - m * 60000).toISOString();
            jobs = [
                { id: "a", status: "running", workflow: "autoprove", theorems: ["Demo.sum_sq_nonneg"], created_at: t(6), started_at: t(4), lean: EXAMPLE, provider: "own", model: "vendor/model-name", pool: "tapis" },
                { id: "e", status: "reported", workflow: "draft", theorems: [], created_at: t(40), started_at: t(39), finished_at: t(35), lean: STARTER, spec: { prompt: DRAFT_EXAMPLE }, provider: "own", model: "vendor/model-name", pool: "tapis", report: "Two declarations, both elaborate. `even_add_even` and `even_mul_left` are stated with `Even` from Mathlib; the proofs are left as sorry.", result_files: [{ path: "Proofs/Solution.lean", content: "import Mathlib\n\ntheorem even_add_even (a b : ℕ) (ha : Even a) (hb : Even b) : Even (a + b) := by\n  sorry\n\ntheorem even_mul_left (a b : ℕ) (ha : Even a) : Even (a * b) := by\n  sorry\n" }] },
                { id: "b", status: "verified", workflow: "autoprove", theorems: ["two_mul_eq"], created_at: t(90), started_at: t(88), finished_at: t(81), provider: "own", model: "vendor/model-name", pool: "tapis", cost_usd: 0.0132, usage: { input_tokens: 38120, cached_input_tokens: 21000, output_tokens: 4210, reasoning_tokens: 2900, turns: 6, cost_usd: 0.0132, attempts: [{ label: "agent-1", status: "verified", turns: 6, usage: { input_tokens: 38120, cached_input_tokens: 21000, output_tokens: 4210, reasoning_tokens: 2900 } }] }, lean: "theorem two_mul_eq (n : ℕ) : 2 * n = n + n := by\n  sorry\n", proof: "theorem two_mul_eq (n : ℕ) : 2 * n = n + n := by\n  exact Nat.two_mul n\n", log: "Lean default kernel accepts the solution\nYour solution is okay!" },
                { id: "c", status: "failed", workflow: "autoprove", theorems: ["hard_one"], created_at: t(1500), started_at: t(1499), finished_at: t(1380), lean: "theorem hard_one : False := by\n  sorry\n", log: "no agent produced a verified proof" },
                { id: "d", status: "queued", workflow: "golf", theorems: ["next_one"], created_at: t(1), lean: "theorem next_one : True := by\n  trivial\n" },
            ];
        } else {
            channel = db.channel("jobs").on("postgres_changes", { event: "*", schema: "public", table: "jobs" }, loadJobs).subscribe();
        }
        return () => { clearInterval(tick); unwatch(); if (channel) db.removeChannel(channel); };
    });
    const signedIn = $derived(preview || !!auth.session);
    // The harness toolchain as the prover reports it ("Lean 4.35.0" -> the engine's lean-4.35.0).
    const leanName = $derived(proverStatus?.lean || "Lean 4.35.0");
    const HARNESS = $derived(leanName.toLowerCase().replace(/\s+/, "-"));
    const harnessEnv = $derived(catalog.environments?.some((e) => e.name === HARNESS) ? HARNESS : prefs.environment);
    const harness = $derived.by(() => { void catalog.environments; void catalog.full; return environmentInfo(HARNESS); });
    const harnessText = $derived((harness && describeEnvironment(harness)) || `${leanName} and Mathlib`);
    $effect(() => { if (!harness) loadFullCatalog(); });
    const tab = (on) => `inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs transition ${focus} ${on ? "border-white/30 bg-white/10 text-white" : "border-white/10 text-zinc-400 hover:border-white/20 hover:text-white"}`;
</script>

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6">
    <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
            <h1 class="text-lg font-semibold text-white">Prove with Eureka</h1>
            <p class="mt-0.5 max-w-3xl text-sm leading-6 text-zinc-500">Hand Lean to Eureka's AI prover: fill the <code class="font-mono text-zinc-400">sorry</code>s of a file or a whole project, draft Lean from an informal text or a paper, golf or refactor a working proof, or have it reviewed. Each agent works in its own sandbox against <span class="font-mono text-zinc-400">{harnessText}</span>, and a proof comes back only after Lean's kernel has checked it. Jobs take minutes to hours; you can leave and come back.</p>
        </div>
        {#if preview}<span class={badge("amber")}>preview: nothing is sent</span>{/if}
    </div>

    {#if auth.session === undefined && !preview}
        <div class="mt-6 grid gap-4 lg:grid-cols-5"><div class="wb-skeleton h-72 lg:col-span-3"></div><div class="wb-skeleton h-72 lg:col-span-2"></div></div>
    {:else if !signedIn}
        <div class="mt-8 grid gap-6 lg:grid-cols-[minmax(0,1fr)_28rem]">
            <div class="{card} p-5">
                <h2 class="text-sm font-semibold text-white">Proving needs an account</h2>
                <p class="mt-1.5 text-sm leading-6 text-zinc-400">A job runs for minutes to hours on shared machines, so we tie it to a person. Sign in with your TACC account and your theorems, their status and the verified proofs stay with you.</p>
                <pre class="wb-scroll mt-4 overflow-auto rounded-md bg-zinc-950/80 p-3 font-mono text-xs leading-5 text-zinc-300 ring-1 ring-white/5">{EXAMPLE}</pre>
            </div>
            <SignInPanel title="Sign in to prove" />
        </div>
    {:else}
        <div class="mt-4">
            <ProverStatus status={proverStatus} {modelKey} {keyLoaded} {now} {spend} onmanage={manageKey} />
        </div>
        {#if showKey}
            {#if keyLoaded || preview}
                <div class="mt-4"><ModelKey {modelKey} serviceModel={!!proverStatus?.serving} onchange={loadModelKey} onclose={() => (showKey = false)} /></div>
            {:else if keyReadError}
                <div class="mt-4">
                    <p class="text-sm text-rose-300" role="alert">{keyReadError}</p>
                    <button type="button" class={btn} onclick={loadModelKey}>Retry model settings</button>
                </div>
            {:else}
                <p class="mt-4 text-sm text-zinc-400" role="status">Loading model settings…</p>
            {/if}
        {/if}
        <p class="mt-4 rounded-lg border border-sky-400/20 bg-sky-400/[0.05] px-3 py-2 text-sm leading-6 text-zinc-300">The place to work with Eureka is now the <a href={href("workbench")} class={link}>workbench</a>: open a <a href={href("projects")} class={link}>project</a>, put the cursor on a declaration or select a passage of your paper, and press <span class="font-mono text-white">⌘I</span>. Results come back as suggestions in your files, with their history. This page is the record of every run on your account, with tokens and cost; free-standing jobs on a single file can still be started below.</p>
        {#if !approved && access !== undefined}
            <section aria-labelledby="access-title" class="mt-4 rounded-lg border border-amber-400/25 bg-amber-400/[0.04] p-4">
                <h2 id="access-title" class="text-sm font-semibold text-amber-100">{access === "requested" ? "Your request is with us" : access === "denied" ? "This account is not approved for the prover" : "Proving needs our approval"}</h2>
                {#if access === "requested"}
                    <p class="mt-1.5 max-w-3xl text-sm leading-6 text-zinc-300">We approve each TACC account for the prover by hand, because it runs on shared NSF-funded machines. You will be able to submit as soon as we have. The workbench and the Lean tools work meanwhile.</p>
                {:else if access === "denied"}
                    <p class="mt-1.5 max-w-3xl text-sm leading-6 text-zinc-300">Write to us if you think this is a mistake. The workbench and the Lean tools still work.</p>
                {:else}
                    <p class="mt-1.5 max-w-3xl text-sm leading-6 text-zinc-300">The prover runs on shared NSF-funded machines, so we approve each TACC account by hand. Tell us in a line who you are and what you want to prove. The workbench and the Lean tools work without this.</p>
                    <form onsubmit={askAccess} class="mt-3 flex max-w-2xl flex-wrap items-end gap-2">
                        <label class="min-w-0 flex-1 text-sm font-medium text-zinc-200">Who you are and what for
                            <input type="text" maxlength="500" bind:value={accessNote} placeholder="Name, institution, what you plan to prove" class="mt-1.5 {inputClass} h-9" />
                        </label>
                        <button type="submit" disabled={asking} class="{primary} h-9 disabled:cursor-wait">{asking ? "Sending…" : "Ask for access"}</button>
                    </form>
                {/if}
                {#if accessError}<p class="mt-2 text-sm text-rose-300" role="alert">{accessError}</p>{/if}
            </section>
        {/if}
        <div class="mt-5 grid gap-6 lg:grid-cols-5">
            <!-- New job -->
            <section aria-labelledby="new-title" class="order-2 min-w-0 lg:col-span-2">
                <details bind:open={formOpen}>
                <summary class="cursor-pointer text-sm font-medium text-zinc-200 hover:text-white {focus}">Start a free-standing job</summary>
                <form onsubmit={send} novalidate class="mt-3 space-y-4">
                    <!-- What to do -->
                    <fieldset>
                        <legend id="new-title" class="block text-sm font-medium text-zinc-200">What should Eureka do?</legend>
                        <div class="mt-1.5 grid gap-x-4 gap-y-2 sm:grid-cols-2 xl:grid-cols-4">
                            {#each GROUPS as group}
                                <div>
                                    <p class="text-[11px] tracking-wide text-zinc-500 uppercase">{group}</p>
                                    <div class="mt-1 flex flex-wrap gap-1">
                                        {#each WORKFLOWS.filter((x) => x.group === group) as x (x.id)}
                                            <button type="button" onclick={() => pickWorkflow(x.id)} aria-pressed={workflow === x.id} title={x.blurb} class={tab(workflow === x.id)}>{x.label}</button>
                                        {/each}
                                    </div>
                                </div>
                            {/each}
                        </div>
                        <p class="mt-2 text-xs leading-5 text-zinc-400">{w.blurb} <span class="text-zinc-500">{w.ends === "verified" ? "Ends with a kernel-checked result or nothing." : w.ends === "report" ? "Ends with a written report and the Lean it produced; nothing is certified until you prove it." : "Ends with a kernel-checked result, or a report."}</span></p>
                    </fieldset>

                    <!-- The informal source, for the formalizing workflows; instructions otherwise -->
                    <div>
                        <div class="flex flex-wrap items-end justify-between gap-2">
                            <label for="prove-prompt" class="block text-sm font-medium text-zinc-200">{drafting ? "What to formalize" : "Instructions"} {#if !drafting}<span class="text-xs font-normal text-zinc-500">(optional)</span>{/if}</label>
                            {#if drafting}<button type="button" onclick={() => (prompt = DRAFT_EXAMPLE)} class={small}>Load an example</button>{/if}
                        </div>
                        <textarea id="prove-prompt" bind:value={prompt} rows={drafting ? 4 : 2} spellcheck="true" placeholder={drafting ? "The informal statement, in words or LaTeX. For a paper, say here what matters: which sections or results, how far to go." : workflow === "golf" ? "For example: prefer term-mode proofs; keep the lemma names." : "Anything the agent should know or prefer."} class="mt-1.5 {textareaClass} font-sans"></textarea>
                        {#if drafting}
                            <div class="mt-2 flex flex-wrap items-center gap-1 text-xs text-zinc-400">
                                <span class="mr-1">Longer source:</span>
                                <button type="button" onclick={() => (paperMode = "none")} aria-pressed={paperMode === "none"} class={tab(paperMode === "none")}>none</button>
                                <button type="button" onclick={() => (paperMode = "arxiv")} aria-pressed={paperMode === "arxiv"} class={tab(paperMode === "arxiv")}>an arXiv paper</button>
                                <button type="button" onclick={() => (paperMode = "text")} aria-pressed={paperMode === "text"} class={tab(paperMode === "text")}>paste or upload text</button>
                            </div>
                            {#if paperMode === "arxiv"}
                                <input bind:value={arxivText} spellcheck="false" autocapitalize="off" placeholder="2401.01234 or https://arxiv.org/abs/2401.01234" aria-label="arXiv identifier" class="mt-2 {inputClass} font-mono" />
                                <p class="mt-1 text-xs text-zinc-500">{#if arxivId(arxivText)}The prover fetches the TeX source of <span class="font-mono text-zinc-300">arXiv:{arxivId(arxivText)}</span> when the job starts and reads all of it, page by page.{:else}The paper's TeX source is fetched from arXiv when the job starts; the agent reads the whole text in order.{/if} Papers are long: use <button type="button" class={link} onclick={() => pickWorkflow("autoformalize")}>Autoformalize a text</button> and say above which results matter most.</p>
                            {:else if paperMode === "text"}
                                <div class="mt-2 flex flex-wrap items-center gap-2">
                                    <label class="{btn} cursor-pointer">Upload .tex, .txt or .md<input type="file" accept=".tex,.txt,.md,.markdown,text/plain" class="sr-only" onchange={uploadPaper} /></label>
                                    {#if paperName}<span class="font-mono text-xs text-zinc-300">{paperName}</span>{/if}
                                    <span class="text-xs text-zinc-500">{characterCount(paperText).toLocaleString()} of {MAX_PAPER.toLocaleString()} characters</span>
                                </div>
                                <textarea bind:value={paperText} rows="6" placeholder="Paste the text of the paper or notes here (TeX is fine)." aria-label="Text of the paper" class="mt-2 {textareaClass}"></textarea>
                            {/if}
                        {/if}
                    </div>

                    <!-- The Lean -->
                    <div>
                        <div class="flex flex-wrap items-end justify-between gap-2">
                            <span class="block text-sm font-medium text-zinc-200">{project ? "Lean project" : drafting ? "Lean file to write into" : "Lean file"} {#if drafting && !project}<span class="text-xs font-normal text-zinc-500">(may be empty; your own definitions and imports go here)</span>{/if}</span>
                            <div class="relative flex flex-wrap items-center gap-1">
                                {#if !drafting && !project}<button type="button" onclick={() => setFiles([{ path: "", content: EXAMPLE }])} class={small}>Load an example</button>{/if}
                                {#if drafting && !project}<button type="button" onclick={moduleSkeleton} class={small} title="Three modules that import one another: definitions, lemmas, main results">Split into modules</button>{/if}
                                <label class="{small} cursor-pointer" title="Add .lean files from your computer">Upload<input type="file" accept=".lean" multiple class="sr-only" onchange={upload} /></label>
                                <button type="button" onclick={toggleProjects} aria-expanded={showProjects} class={small} title="Use the files of one of your saved projects">From a project</button>
                                <a href={href("workbench")} class={small}>Workbench</a>
                                {#if loadingProject}<span role="status" class="text-xs text-zinc-400">Opening {loadingProject}…</span>{/if}
                                {#if showProjects}
                                    <div class="absolute top-8 right-0 z-20 w-72 rounded-lg border border-white/10 bg-zinc-900 p-1 shadow-xl">
                                        {#if listError}<p role="alert" class="p-2 text-xs text-rose-300">{listError}</p>
                                        {:else if projects === null}<p class="p-2 text-xs text-zinc-500">Loading…</p>
                                        {:else if !projects.length}<p class="p-2 text-xs text-zinc-500">No saved project with files. <a href={href("projects")} class={link}>Projects</a></p>
                                        {:else}{#each projects as p (p.id)}<button type="button" onclick={() => loadProject(p)} class="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-sm text-zinc-200 hover:bg-white/[0.07] {focus}"><span class="truncate">{p.name}</span>{#if !p.repo_ready}<span class="text-xs text-zinc-500">{p.engine_project_files.length} file{p.engine_project_files.length === 1 ? "" : "s"}</span>{/if}</button>{/each}{/if}
                                    </div>
                                {/if}
                            </div>
                        </div>
                        <div class="mt-1.5 flex flex-wrap items-center gap-1" role="tablist" aria-label="Files">
                            {#each files as f, i (i)}
                                <button type="button" role="tab" aria-selected={i === active} onclick={() => (active = i)} class="{tab(i === active)} font-mono">{f.path || "one file"}{#if /\bsorry\b/.test(f.content)}<span class="size-1.5 rounded-full bg-amber-400" title="contains a sorry" aria-hidden="true"></span>{/if}</button>
                            {/each}
                            <button type="button" onclick={addFile} class={small} title="Theorems can live in several files that import one another">+ Add a file</button>
                        </div>
                        {#if project}
                            <div class="mt-1.5 flex flex-wrap items-center gap-2">
                                <label for="prove-path" class="text-xs text-zinc-500">Path</label>
                                <input id="prove-path" bind:value={files[active].path} spellcheck="false" autocapitalize="off" placeholder="Demo/Basic.lean" class="{inputClass} h-7 w-64 font-mono text-xs" />
                                <span class="text-xs text-zinc-500">module <span class="font-mono text-zinc-300">{moduleOf(current.path || "…")}</span>; other files reach it with <span class="font-mono text-zinc-300">import {moduleOf(current.path || "…")}</span></span>
                                <button type="button" onclick={() => removeFile(active)} class="{small} ml-auto text-rose-300 hover:text-rose-200">Remove this file</button>
                            </div>
                        {/if}
                        <div id="prove-lean" class="mt-1.5 h-80 rounded-lg border border-white/10 bg-zinc-950/40">
                            {#key active}
                                <LeanEditor bind:value={files[active].content} minHeight="20rem" placeholder={drafting ? "import Mathlib\n\n-- Eureka writes the drafted declarations here." : "import Mathlib\n\ntheorem my_result (n : ℕ) : n + 0 = n := by\n  sorry"} onrun={send} />
                            {/key}
                        </div>
                        <p class="mt-1.5 text-xs text-zinc-500">Checked against the harness toolchain ({harnessText}). {#if project}The agent may edit every file of the project and nothing else; it cannot add files.{/if} {#if !drafting}The statements are exactly what Lean will verify, so read them carefully.{:else}What comes back is a proposal: read the statements before you treat them as the theorem you meant.{/if}</p>
                    </div>

                    {#if w.names !== "none"}
                        <div>
                            <div class="flex flex-wrap items-end justify-between gap-2">
                                <label for="prove-names" class="block text-sm font-medium text-zinc-200">{w.names === "one" ? "Theorem to disprove" : w.group === "Improve" ? "Theorems that must still hold" : w.group === "Understand" ? "Theorems of interest" : "Theorems to prove"} <span class="text-xs font-normal text-zinc-500">({w.names === "one" ? "exactly one" : w.names === "optional" ? "optional" : `up to ${MAX_NAMES}`})</span></label>
                                {#if !project}<button type="button" onclick={detectWithLean} disabled={detecting || !current.content.trim()} class={small} title="Run extract_decls and keep the theorems Lean finds">{detecting ? "Asking Lean…" : "Detect with Lean"}</button>{/if}
                            </div>
                            <input id="prove-names" bind:value={namesText} oninput={() => (namesEdited = true)} spellcheck="false" autocapitalize="off" placeholder="my_result" aria-describedby="names-help" class="mt-1.5 {inputClass} font-mono" />
                            <p id="names-help" class="mt-1.5 text-xs text-zinc-500">
                                {#if namesEdited && (detected ?? guessed).length}
                                    Edited by hand. <button type="button" onclick={() => (namesEdited = false)} class={link}>Use the {(detected ?? guessed).length} found in the {project ? "project" : "file"}</button>
                                {:else if detected}
                                    {detected.length} theorem{detected.length === 1 ? "" : "s"} found by Lean. Separate names with commas.
                                {:else}
                                    Filled in from the {project ? "files" : "file"} (a text scan, with namespaces{w.sorry === true ? "; theorems whose proof has a sorry" : ""}). Use fully qualified names, separated by commas{project ? "; list every theorem that must be proved, in whichever file it lives" : ""}.
                                {/if}
                            </p>
                        </div>
                    {/if}

                    {#if attempted && issues.length}
                        <ul class="list-disc space-y-0.5 rounded-md border border-rose-400/25 bg-rose-400/[0.05] p-3 pl-7 text-sm text-rose-200" role="alert">
                            {#each issues as issue}<li>{issue}</li>{/each}
                        </ul>
                    {/if}

                    <div class="flex flex-wrap items-center gap-3">
                        <button type="submit" disabled={sending || !!loadingProject || !approved} title={approved ? undefined : "Your TACC account is not approved for the prover yet"} class="{primary} disabled:cursor-wait">{sending ? "Submitting…" : w.verb}</button>
                        <p aria-live="polite" class="text-sm {submit.state === 'error' ? 'text-rose-300' : 'text-zinc-400'}">{submit.state === "done" || submit.state === "error" ? submit.message : ""}</p>
                    </div>
                </form>
                </details>
            </section>

            <!-- Jobs -->
            <section aria-labelledby="jobs-title" class="order-1 min-w-0 lg:col-span-3">
                <div class="flex items-baseline justify-between">
                    <h2 id="jobs-title" class="text-sm font-semibold text-white">Every run on your account</h2>
                    <span class="text-xs text-zinc-500">updates live · <a href={href("proofs")} class={link}>ledger</a></span>
                </div>
                {#if jobsError}
                    <p class="mt-3 rounded-md border border-rose-400/25 bg-rose-400/[0.05] p-3 text-sm text-rose-200" role="alert">{jobsError}</p>
                {:else if jobs === null}
                    <div class="mt-3 space-y-2">{#each [1, 2, 3] as _}<div class="wb-skeleton h-16"></div>{/each}</div>
                {:else if !jobs.length}
                    <div class="mt-3"><EmptyState compact title="Nothing yet" body="Submit a job and it shows up here with its status; proofs appear as soon as Lean has checked them, drafts and reports as soon as the agent hands them back." /></div>
                {:else}
                    <ul class="mt-3 space-y-2">
                        {#each jobs as job (job.id)}
                            {@const status = jobStatus(job)}
                            {@const notStarted = startError(job)}
                            {@const expanded = open.has(job.id)}
                            {@const flow = workflowOf(job)}
                            {@const out = results(job)}
                            {@const shown = out[Math.min(shownFile[job.id] ?? 0, out.length - 1)]}
                            <li class="{card} p-3">
                                <div class="flex items-start justify-between gap-3">
                                    <button type="button" onclick={() => toggle(job.id)} aria-expanded={expanded} class="min-w-0 truncate text-left text-sm text-zinc-100 hover:text-white {job.theorems?.length ? 'font-mono' : ''} {focus}" title={jobTitle(job)}>{jobTitle(job)}</button>
                                    <span class={badge(status.tone)}>{#if job.status === "running"}<span class="size-1.5 animate-pulse rounded-full bg-sky-300" aria-hidden="true"></span>{/if}{status.label}</span>
                                </div>
                                <p class="mt-1 text-xs text-zinc-500" title={when(job.created_at)}>
                                    <span class="text-zinc-300">{flow.label}</span>{#if job.project_id} · <a href={`${href("workbench")}?project=${job.project_id}`} class={link}>in a project</a>{/if}{#if job.spec?.files?.length > 1} · {job.spec.files.length} files{/if}{#if job.spec?.paper} · {job.spec.paper.arxiv ? `arXiv:${job.spec.paper.arxiv}` : job.spec.paper.name || "a pasted text"}{/if} · submitted {ago(job.created_at, now)}{#if job.status === "running"} · running for {elapsed(job)}{/if}{#if job.finished_at && job.started_at} · took {elapsed(job)}{/if}{#if job.provider} · <span title={job.model ?? ""}>{providerLabel(job)}</span>{/if}{#if job.pool} · <span class={job.pool === "local" ? "text-amber-300" : ""} title={job.pool === "local" ? "The TACC pods were not available; each agent had a container on our server" : "Each proof agent ran in its own TACC pod"}>{sandboxLabel(job)}</span>{/if}
                                </p>
                                {#if notStarted}
                                    <p class="mt-1 rounded border border-amber-400/25 bg-amber-400/[0.06] px-2 py-1 text-xs text-amber-100" role="alert">{notStarted}</p>
                                {/if}
                                {#if job.status === "running" && job.progress}
                                    <p class="mt-0.5 text-xs text-sky-200/90" title="What the agent is doing">{progressLine(job.progress, now) || "starting"}</p>
                                {/if}
                                {#if job.usage}
                                    <p class="mt-0.5 text-xs text-zinc-500" title="Tokens used by the harness run">
                                        {usageLine(job.usage)}{#if job.cost_usd != null || job.usage.cost_usd != null} · <span class="text-zinc-300" title={job.provider === "own" ? "Charged to your key (estimate)" : "Paid by Eureka (estimate)"}>{usd(job.cost_usd ?? job.usage.cost_usd, 4)}</span>{/if}
                                    </p>
                                {/if}
                                {#if job.report && job.status !== "running"}
                                    <p class="mt-2 border-l-2 border-sky-400/30 pl-2 text-xs leading-5 whitespace-pre-wrap text-zinc-300 {expanded ? '' : 'line-clamp-3'}">{job.report}</p>
                                {/if}
                                {#if out.length && job.status !== "running"}
                                    {@const checked = job.status === "verified"}
                                    <div class="mt-2 rounded-md border {checked ? 'border-emerald-400/20' : 'border-white/10'} bg-zinc-950/40">
                                        <div class="flex flex-wrap items-center justify-between gap-1 px-2 pt-1">
                                            <span class="text-[11px] {checked ? 'text-emerald-300' : 'text-zinc-400'}">{checked ? "Checked by Lean" : job.status === "reported" ? (flow.group === "Formalize" ? "Proposed Lean, not certified" : "The source as the agent left it") : "Last saved candidate, not verified"}</span>
                                            <span class="flex items-center gap-1"><button type="button" onclick={() => copy(shown.content, out.length > 1 ? `${shown.path} copied` : "Copied")} class={small}>Copy</button><button type="button" onclick={() => toggle(job.id)} class={small}>{expanded ? "Hide" : out.length > 1 ? `Show ${out.length} files` : "Show"}</button></span>
                                        </div>
                                        {#if expanded}
                                            {#if out.length > 1}
                                                <div class="flex flex-wrap gap-1 px-2 pb-1">{#each out as f, i (f.path)}<button type="button" onclick={() => (shownFile = { ...shownFile, [job.id]: i })} class="{tab(f === shown)} h-6 font-mono">{f.path}</button>{/each}</div>
                                            {/if}
                                            <div class="h-64">{#key shown.path}<LeanEditor value={shown.content} readOnly minHeight="16rem" />{/key}</div>
                                        {/if}
                                    </div>
                                {/if}
                                <div class="mt-2 flex flex-wrap items-center gap-1">
                                    {#if job.status !== "queued"}<a href={href("job", { id: job.id })} class="{small} {job.status === 'running' ? 'text-sky-200' : ''}">{job.status === "running" ? "Watch live" : "What the agent did"}</a>{/if}
                                    {#if stoppable(job)}{#if job.cancel_requested_at}<span class="{small} cursor-default text-amber-300">stopping…</span>{:else}<button type="button" onclick={() => stop(job)} class="{small} text-rose-300 hover:text-rose-200">Stop</button>{/if}{/if}
                                    {#if job.status === "reported" && flow.group === "Formalize" && out.length}<button type="button" onclick={() => proveDraft(job)} class="{small} text-emerald-300 hover:text-emerald-200" title="Put the drafted Lean in the editor to have its sorries proved">Prove this draft</button>{/if}
                                    {#if job.status === "verified" && out.length && flow.id !== "disprove"}<button type="button" onclick={() => improve(job, "golf")} class={small} title="Shorten this verified proof">Golf</button><button type="button" onclick={() => improve(job, "refactor")} class={small} title="Restructure this verified proof">Refactor</button>{/if}
                                    <button type="button" onclick={() => openInWorkbench(shown?.content ?? job.lean)} class={small}>Open in workbench</button>
                                    {#if job.proof && out.length === 1 && !job.spec?.files && flow.id !== "disprove"}<button type="button" onclick={() => verify(job)} class={small} title="Run verify_proof with the statement and this proof">Verify</button>{/if}
                                    <button type="button" onclick={() => useAgain(job)} class={small}>Edit and submit again</button>
                                </div>
                                {#if expanded}
                                    {#if job.log}
                                        <details class="mt-2" open={job.status === "failed" && !job.report}>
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
                                        {#if job.spec?.prompt}<p class="mt-1.5 rounded-md bg-zinc-950/80 p-2.5 text-xs leading-5 whitespace-pre-wrap text-zinc-300 ring-1 ring-white/5">{job.spec.prompt}</p>{/if}
                                        {#each jobFiles(job) as f (f.path)}
                                            {#if f.path}<p class="mt-1.5 font-mono text-[11px] text-zinc-400">{f.path}</p>{/if}
                                            <pre class="wb-scroll mt-1 max-h-60 overflow-auto rounded-md bg-zinc-950/80 p-2.5 font-mono text-[11px] leading-4 text-zinc-300 ring-1 ring-white/5">{f.content}</pre>
                                        {/each}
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
