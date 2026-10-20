<script>
    // One prover job, live: what the agent is doing now, the candidate proof as it stands,
    // and the harness trace as a timeline (model turns, tool calls, BEAM checks, submission,
    // verification). Data: jobs.progress and job_events, streamed by worker.py.
    import { onMount } from "svelte";
    import LeanEditor from "../editor/LeanEditor.svelte";
    import SignInPanel from "../components/SignInPanel.svelte";
    import { auth, handoff, prefs, toast } from "../lib/stores.svelte.js";
    import { getJob, listJobEvents, watchJob, jobElapsed, phaseLabel, cancelJob, JOB_STATUS, stoppable, jobStatus, startError } from "../data/jobs.js";
    import { usageLine, usd, tokens, providerLabel } from "../data/prover.js";
    import { ms, ago, when, timeOnly, bytes, copyText } from "../lib/format.js";
    import { href, navigate } from "../lib/router.js";
    import { badge, card, panel, small, link, focus } from "../lib/styles.js";

    let { route } = $props();
    const id = $derived(route.params.id);
    let job = $state(null);
    let events = $state([]);
    let error = $state("");
    let now = $state(Date.now());
    let openOutputs = $state(new Set());
    let showAll = $state(false);
    let unwatch = null;

    async function stop() {
        if (!confirm(job.status === "queued" ? "Remove this job from the queue?" : "Stop this job? The agents save their current candidate first; nothing is verified.")) return;
        try { await cancelJob(job.id); job = { ...job, cancel_requested_at: new Date().toISOString() }; toast("Stopping… the worker ends the run within a few seconds.", { timeout: 4000 }); }
        catch (e) { toast(e.message || String(e), { tone: "rose" }); }
    }
    const progress = $derived(job?.progress ?? null);
    const agents = $derived(progress?.agents ?? []);
    const running = $derived(job?.status === "running");
    const elapsed = $derived.by(() => { void now; const e = jobElapsed(job ?? {}); return e == null ? "" : ms(e); });
    const liveSince = (iso) => { if (!iso) return ""; const d = now - new Date(iso).getTime(); return d < 1000 ? "" : ms(d); };
    const usage = $derived(job?.usage ?? progress?.usage ?? null);
    const cost = $derived(job?.cost_usd ?? job?.usage?.cost_usd ?? progress?.cost_usd);

    async function load() {
        try {
            const [j, ev] = await Promise.all([getJob(id), listJobEvents(id)]);
            if (!j) { error = "This job does not exist or is not yours."; return; }
            job = j; events = ev; error = "";
        } catch (e) { error = e.message || String(e); }
    }
    function addEvent(row) {
        if (events.some((e) => e.seq === row.seq)) return;
        events = [...events, row].sort((a, b) => a.seq - b.seq);
    }
    $effect(() => {
        void id;
        if (auth.session === undefined) return;
        if (!auth.session) return;
        load();
        unwatch?.();
        unwatch = watchJob(id, { onJob: (row) => { job = { ...(job ?? {}), ...row }; }, onEvent: addEvent });
        return () => { unwatch?.(); unwatch = null; };
    });
    onMount(() => { const t = setInterval(() => (now = Date.now()), 1000); return () => clearInterval(t); });

    // Timeline rendering helpers.
    function args(e) { try { return JSON.parse(e.data?.arguments ?? "{}"); } catch { return {}; } }
    function argSummary(e) {
        const a = args(e), name = e.data?.name;
        if (name === "read_file" || name === "write_file") return a.path ?? e.data?.summary?.path ?? "";
        if (name === "shell") return (a.command ?? a.cmd ?? "").slice(0, 160);
        if (name === "lean_check") { const c = a.commands ?? []; return `${c.length} command${c.length === 1 ? "" : "s"}: ${String(c[0] ?? "").slice(0, 120)}${c.length > 1 ? " …" : ""}`; }
        if (name === "submit") return a.note ?? "";
        const s = JSON.stringify(a); return s.length > 160 ? s.slice(0, 160) + "…" : s;
    }
    function leanCheckSummary(e) {
        try {
            const r = JSON.parse(e.data?.output ?? "[]");
            if (!Array.isArray(r)) return null;
            const ok = r.filter((x) => x.success).length, errors = r.reduce((n, x) => n + (x.messages ?? []).filter((m) => m.severity === "error").length, 0);
            return `${ok}/${r.length} succeeded${errors ? `, ${errors} error${errors === 1 ? "" : "s"}` : ""}`;
        } catch { return null; }
    }
    const TOOL_TONE = { lean_check: "sky", lean_sync: "sky", write_file: "amber", read_file: "zinc", shell: "zinc", submit: "emerald", spawn_subagents: "violet",
        mcp_retrieval_lean_loogle: "emerald", mcp_retrieval_lean_leansearch: "emerald", mcp_retrieval_lean_leanfinder: "emerald", mcp_retrieval_lean_hammer_premise: "emerald", mcp_retrieval_lean_local_search: "emerald" };
    const isSearch = (name) => String(name ?? "").startsWith("mcp_retrieval_");
    function toggleOutput(seq) { const s = new Set(openOutputs); s.has(seq) ? s.delete(seq) : s.add(seq); openOutputs = s; }
    function openInWorkbench(text) { handoff.request = { tool: "check", body: { content: text, environment: prefs.environment } }; navigate(href("workbench")); }
    async function copy(text) { toast((await copyText(text)) ? "Copied" : "Could not copy", { timeout: 1500 }); }
    const theoremsText = $derived((job?.theorems ?? []).join(", "));

    // Proof versions: every write of Solution.lean, with the next Lean sync's verdict.
    const versions = $derived.by(() => {
        const out = [];
        for (let i = 0; i < events.length; i++) {
            const e = events[i];
            if (e.event !== "tool_start" || e.data?.name !== "write_file") continue;
            const a = { ...args(e), content: e.data?.content ?? args(e).content };
            if (!String(a.path ?? e.data?.summary?.path ?? "").endsWith("Solution.lean") || typeof a.content !== "string") continue;
            let verdict = null;
            for (let j = i + 1; j < events.length; j++) {
                const f = events[j];
                if (f.event === "tool_start" && f.data?.name === "write_file") break;
                if (f.event === "tool" && f.data?.name === "lean_sync" && f.data?.summary) { verdict = f.data.summary; break; }
                if (f.event === "attempt_end") { verdict = { status: f.data?.status }; break; }
            }
            out.push({ seq: e.seq, ts: e.ts, content: a.content, sorries: e.data?.summary?.sorries ?? (a.content.match(/\bsorry\b/g) ?? []).length, verdict });
        }
        return out;
    });
    let versionSeq = $state(null); // null = latest
    const shownVersion = $derived(versions.find((v) => v.seq === versionSeq) ?? versions[versions.length - 1] ?? null);
    const liveAgent = $derived(agents.find((a) => a.status === "running"));

    // What worked and what did not, from the Lean tools.
    const findings = $derived.by(() => {
        let checks = 0, checksOk = 0; const unknown = new Set(), found = new Set(); let lastSync = null; let shells = 0;
        for (const e of events) {
            if (e.event !== "tool") continue;
            const s = e.data?.summary; const name = e.data?.name;
            if (name === "lean_check" && s) {
                checks += s.total; checksOk += s.succeeded;
                for (const c of s.commands ?? []) {
                    const m = /^#check\s+@?([\w.'!?]+)/.exec(c.command ?? "");
                    if (!m) continue;
                    (c.success ? found : unknown).add(m[1]);
                }
            } else if (name === "lean_sync" && s) lastSync = { ...s, ts: e.ts };
            else if (name === "shell") shells++;
        }
        for (const n of found) unknown.delete(n);
        return { checks, checksOk, found: [...found], unknown: [...unknown], lastSync, shells };
    });
    let openThinking = $state(new Set());
    function toggleThinking(seq) { const s = new Set(openThinking); s.has(seq) ? s.delete(seq) : s.add(seq); openThinking = s; }

    // -- the timeline as turns per agent ------------------------------------------------
    const t = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const AGENT_DOT = ["bg-sky-400", "bg-violet-400", "bg-amber-400", "bg-emerald-400", "bg-pink-400", "bg-teal-400"];
    const agentInfo = $derived.by(() => {
        const map = new Map();
        for (const e of events) if (e.event === "attempt_start" && e.attempt) map.set(e.attempt, { label: e.data?.label ?? e.attempt, role: e.data?.role ?? "", dot: AGENT_DOT[map.size % AGENT_DOT.length] });
        for (const a of agents) if (!map.has(a.attempt)) map.set(a.attempt, { label: a.label, role: a.role, dot: AGENT_DOT[map.size % AGENT_DOT.length] });
        return map;
    });
    let agentFilter = $state("all");
    // A turn: the model's answer plus the tool calls it made, keyed by attempt and turn number.
    const turns = $derived.by(() => {
        const out = []; const byKey = new Map(); const openCalls = new Map();
        const turnOf = (attempt, n) => { const k = `${attempt}#${n}`; let tr = byKey.get(k); if (!tr) { tr = { key: k, attempt, n, ts: null, model: null, calls: [], spawned: [], waits: 0, waitMs: 0, startSeq: Infinity }; byKey.set(k, tr); out.push(tr); } return tr; };
        const current = new Map(); // attempt -> turn number in progress
        for (const e of events) {
            const a = e.attempt; const d = e.data ?? {};
            if (e.event === "model_start") { current.set(a, e.turn); const tr = turnOf(a, e.turn); tr.ts ??= e.ts; tr.startSeq = Math.min(tr.startSeq, e.seq); }
            else if (e.event === "model") { const tr = turnOf(a, e.turn); tr.ts ??= e.ts; tr.model = e; tr.startSeq = Math.min(tr.startSeq, e.seq); current.set(a, e.turn); }
            else if (e.event === "tool_start") { const tr = turnOf(a, current.get(a) ?? 0); tr.ts ??= e.ts; openCalls.set(d.call_id, { start: e, tr }); const c = { start: e, end: null, name: d.name }; tr.calls.push(c); openCalls.get(d.call_id).c = c; }
            else if (e.event === "tool") { const o = openCalls.get(d.call_id); if (o) { o.c.end = e; openCalls.delete(d.call_id); } else { const tr = turnOf(a, current.get(a) ?? 0); tr.ts ??= e.ts; tr.calls.push({ start: null, end: e, name: d.name }); } }
            else if (e.event === "child_spawn") { const tr = turnOf(a, current.get(a) ?? 0); tr.spawned.push(d.label ?? d.child); }
            else if (["submit", "verification_start", "attempt_end", "agent_error", "request_retry", "attempt_start", "run_end", "normalized"].includes(e.event)) { const tr = turnOf(a ?? "harness", e.event === "attempt_start" ? 0 : current.get(a) ?? 0); tr.ts ??= e.ts; tr.startSeq = Math.min(tr.startSeq, e.seq); (tr.marks ??= []).push(e); }
        }
        for (const tr of out) {
            // Repeated wait_subagents polls collapse into one line.
            const waits = tr.calls.filter((c) => c.name === "wait_subagents");
            tr.waits = waits.length; tr.waitMs = waits.reduce((n, c) => n + (c.end?.data?.ms ?? 0), 0);
            tr.calls = tr.calls.filter((c) => c.name !== "wait_subagents");
            tr.running = !tr.model && !tr.calls.some((c) => c.end) && running;
        }
        return out.sort((x, y) => x.startSeq - y.startSeq);
    });
    const shownTurns = $derived(turns.filter((tr) => agentFilter === "all" || tr.attempt === agentFilter));
    const toolCount = $derived(events.filter((e) => e.event === "tool").length);
    function callArgs(c) { try { return JSON.parse((c.start ?? c.end)?.data?.arguments ?? "{}"); } catch { return {}; } }
    function callLabel(c) {
        const d = (c.end ?? c.start)?.data ?? {}; const a = callArgs(c); const s = d.summary;
        switch (c.name) {
            case "read_file": return `read ${a.path ?? s?.path ?? ""}`;
            case "write_file": return `wrote ${a.path ?? s?.path ?? "a file"}${s ? ` · ${s.lines} lines, ${s.sorries} sorr${s.sorries === 1 ? "y" : "ies"}` : ""}`;
            case "lean_sync": return `checked ${a.path ?? s?.path ?? "the solution"} with Lean`;
            case "lean_check": return s?.total > 1 ? `tried ${s.total} Lean commands` : s?.total === 1 ? "tried a Lean snippet" : "Lean check";
            case "shell": return "shell";
            case "spawn_subagents": return `spawned ${(a.tasks ?? []).length} subagent${(a.tasks ?? []).length === 1 ? "" : "s"}: ${(a.tasks ?? []).map((x) => x.label).join(", ")}`;
            case "lean_todo": return "listed the remaining sorries";
            case "lean_goals": return "read the goals";
            case "lean_workspace_symbols": return `looked up symbols${a.query ? ` for ${a.query}` : ""}`;
            case "submit": return "submitted the candidate";
            case "mcp_retrieval_lean_loogle": return `searched Loogle for ${a.query ?? ""}`;
            case "mcp_retrieval_lean_leansearch": return `searched LeanSearch for ${a.query ?? ""}`;
            case "mcp_retrieval_lean_leanfinder": return `searched Lean Finder for ${a.query ?? ""}`;
            case "mcp_retrieval_lean_hammer_premise": return "asked premise selection for lemmas for a goal";
            case "mcp_retrieval_lean_local_search": return `searched the sources for ${a.query ?? ""}`;
            default: return (c.name ?? "tool").replace(/^mcp_retrieval_/, "search: ");
        }
    }
    function callVerdict(c) {
        const d = c.end?.data; if (!d) return null; const s = d.summary;
        if (d.error) return { tone: "rose", text: "error" };
        if (c.name === "lean_check" && s) return { tone: s.succeeded === s.total ? "emerald" : s.succeeded ? "amber" : "rose", text: `${s.succeeded}/${s.total} ok` };
        if (c.name === "lean_sync" && s) return { tone: s.errors ? "rose" : "emerald", text: s.errors ? `${s.errors} error${s.errors === 1 ? "" : "s"}` : `no errors${s.warnings ? `, ${s.warnings} warning${s.warnings === 1 ? "" : "s"}` : ""}` };
        if (c.name === "shell" && s?.exit != null) return { tone: s.exit ? "rose" : "zinc", text: `exit ${s.exit}` };
        return null;
    }
    function shellOutput(c) { return (c.end?.data?.output ?? "").replace(/\n--- stderr ---\n/, "\n[stderr]\n").replace(/\n--- exit status: \d+ ---\s*$/, "").trim(); }
    const VERDICT = { emerald: "text-emerald-300", amber: "text-amber-300", rose: "text-rose-300", zinc: "text-zinc-400" };
    let openCall = $state(new Set());
    function toggleCall(k) { const s = new Set(openCall); s.has(k) ? s.delete(k) : s.add(k); openCall = s; }
</script>

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6">
    {#if auth.session === null}
        <div class="mx-auto mt-8 max-w-md"><SignInPanel title="Sign in to see your job" intro="Jobs belong to the account that submitted them." /></div>
    {:else if error}
        <p class="mt-6 rounded-md border border-rose-400/25 bg-rose-400/[0.05] p-3 text-sm text-rose-200" role="alert">{error} <a href={href("prove")} class={link}>Back to your theorems</a></p>
    {:else if !job}
        <div class="mt-6 space-y-3"><div class="wb-skeleton h-16"></div><div class="wb-skeleton h-64"></div></div>
    {:else}
        {@const { label, tone } = jobStatus(job)}
        {@const notStarted = startError(job)}
        <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0">
                <p class="text-xs text-zinc-500"><a href={href("prove")} class={link}>Your theorems</a> / job</p>
                <h1 class="mt-0.5 truncate font-mono text-lg font-semibold text-white" title={theoremsText}>{theoremsText}</h1>
                <p class="mt-1 text-xs text-zinc-500" title={when(job.created_at)}>
                    Submitted {ago(job.created_at, now)}{#if running} · running for {elapsed}{/if}{#if job.finished_at && job.started_at} · took {elapsed}{/if}{#if job.provider} · {providerLabel(job)}{#if job.model} (<span class="font-mono">{job.model}</span>){/if}{/if}{#if job.pool === "local"} · local sandboxes{/if}{#if job.retrieval === true} · <span class="text-emerald-300" title="Loogle, LeanSearch, Lean Finder, premise selection and local search were available to the agent">search tools on</span>{:else if job.retrieval === false} · <span class="text-zinc-500" title="The run had only lean_check and grep to find lemmas">no search tools</span>{/if}
                </p>
            </div>
            <span class="flex items-center gap-2">
                {#if stoppable(job)}{#if job.cancel_requested_at}<span class="text-xs text-amber-300">stopping…</span>{:else}<button type="button" onclick={stop} class="inline-flex h-7 items-center rounded-md border border-rose-400/30 px-2.5 text-xs font-medium text-rose-300 hover:bg-rose-400/10 {focus}">Stop</button>{/if}{/if}
                <span class={badge(tone)}>{#if running}<span class="size-1.5 animate-pulse rounded-full bg-sky-300" aria-hidden="true"></span>{/if}{label}</span>
            </span>
        </div>

        {#if notStarted}
            <div class="mt-4 rounded-lg border border-amber-400/25 bg-amber-400/[0.06] p-4" role="alert">
                <h2 class="text-sm font-semibold text-amber-100">The prover could not start this job</h2>
                <p class="mt-1 font-mono text-xs leading-5 whitespace-pre-wrap text-amber-100/90">{notStarted}</p>
                <p class="mt-2 text-xs text-zinc-400">Nothing was run and nothing was charged. Fix the file or the theorem list and submit again.</p>
            </div>
        {/if}
        <!-- Now -->
        <section class="{card} mt-4 p-4" aria-label="Current state">
            <div class="flex flex-wrap items-baseline justify-between gap-2">
                <h2 class="text-sm font-semibold text-white">{running ? "Now" : "Outcome"}</h2>
                <p class="text-xs text-zinc-500">{#if usage}{usageLine(usage)}{#if cost != null} · {usd(cost, 4)}{/if}{/if}{#if progress?.last_event_at} · last event {ago(progress.last_event_at, now)}{/if}</p>
            </div>
            {#if job.status === "queued"}
                <p class="mt-2 text-sm text-zinc-400">Waiting for a prover slot. The worker checks the queue every few seconds.</p>
            {:else if !agents.length}
                <p class="mt-2 text-sm text-zinc-400">{running ? "Starting the harness…" : "No trace was recorded for this run."}</p>
            {:else}
                <ul class="mt-2 divide-y divide-white/5">
                    {#each agents as a (a.attempt)}
                        <li class="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
                            <span class="font-mono text-zinc-200">{a.label}</span>{#if a.role}<span class="text-xs text-zinc-500">{a.role}</span>{/if}
                            <span class="text-xs text-zinc-500">turn {a.turns}</span>
                            {#if a.status === "running"}
                                <span class="inline-flex items-center gap-1.5 text-sky-200"><span class="size-1.5 animate-pulse rounded-full bg-sky-300" aria-hidden="true"></span>{phaseLabel(a)}{#if liveSince(a.since)} <span class="text-zinc-500">for {liveSince(a.since)}</span>{/if}</span>
                                {#if a.stream_bytes}<span class="text-xs text-zinc-500" title="Size of the model's stream for this turn">{bytes(a.stream_bytes)} streamed this turn</span>{/if}
                            {:else}
                                <span class={badge(a.status === "verified" ? "emerald" : a.status === "failed" ? "rose" : "zinc")}>{a.status}</span>
                            {/if}
                            <span class="ml-auto text-xs text-zinc-500">{usageLine({ ...a.usage, turns: undefined })}</span>
                        </li>
                    {/each}
                </ul>
                {#if running && liveAgent?.thinking}
                    <div class="mt-3 rounded-md border border-sky-400/15 bg-sky-400/[0.04] p-3" aria-label="Model reasoning, live">
                        <p class="flex items-center gap-2 text-[11px] font-semibold tracking-wide text-sky-300 uppercase"><span class="size-1.5 animate-pulse rounded-full bg-sky-300" aria-hidden="true"></span>{liveAgent.streaming === "answer" ? "Writing" : "Thinking"} · turn {liveAgent.stream_turn ?? liveAgent.turns}</p>
                        <p class="wb-scroll mt-1.5 max-h-40 overflow-auto font-mono text-[12px] leading-5 whitespace-pre-wrap text-zinc-300">…{liveAgent.thinking}</p>
                    </div>
                {:else if progress?.last_text && running}
                    <p class="mt-2 border-l-2 border-white/10 pl-3 text-sm text-zinc-300" title="The model's last message">“{progress.last_text.slice(0, 400)}{progress.last_text.length > 400 ? "…" : ""}”</p>
                {/if}
                {#if events.length}
                    <dl class="mt-3 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2 lg:grid-cols-4" aria-label="What worked and what did not">
                        <div><dt class="text-zinc-500">Lean checks</dt><dd class="text-zinc-200">{findings.checksOk} of {findings.checks} succeeded</dd></div>
                        <div><dt class="text-zinc-500">Lemmas confirmed</dt><dd class="truncate font-mono text-emerald-200" title={findings.found.join(", ")}>{findings.found.length}{#if findings.found.length}: {findings.found.slice(-4).join(", ")}{/if}</dd></div>
                        <div><dt class="text-zinc-500">Names that did not exist</dt><dd class="truncate font-mono text-rose-200" title={findings.unknown.join(", ")}>{findings.unknown.length}{#if findings.unknown.length}: {findings.unknown.slice(-4).join(", ")}{/if}</dd></div>
                        <div><dt class="text-zinc-500">Last full check of the solution</dt><dd class={findings.lastSync ? (findings.lastSync.errors ? "text-rose-200" : "text-emerald-200") : "text-zinc-500"}>{#if findings.lastSync}{findings.lastSync.errors} error{findings.lastSync.errors === 1 ? "" : "s"}, {findings.lastSync.warnings} warning{findings.lastSync.warnings === 1 ? "" : "s"} <span class="text-zinc-500">({ago(findings.lastSync.ts, now)})</span>{:else}none yet{/if}</dd></div>
                    </dl>
                    {#if findings.lastSync?.diagnostics?.length}
                        <ul class="mt-2 space-y-0.5 font-mono text-[11px] text-zinc-400">
                            {#each findings.lastSync.diagnostics.slice(0, 6) as d}<li><span class={d.severity === "error" ? "text-rose-300" : "text-amber-300"}>L{(d.line ?? 0) + 1}</span> {d.message}</li>{/each}
                            {#if findings.lastSync.diagnostics.length > 6}<li class="text-zinc-600">… {findings.lastSync.diagnostics.length - 6} more</li>{/if}
                        </ul>
                    {/if}
                {/if}
            {/if}
        </section>

        <div class="mt-4 grid gap-4 lg:grid-cols-5">
            <!-- Candidate / proof -->
            <section class="{card} min-w-0 p-4 lg:col-span-2" aria-label="Candidate proof">
                <div class="flex items-center justify-between gap-2">
                    <h2 class="text-sm font-semibold text-white">{job.proof ? "Proof, checked by Lean" : "Candidate proof"}</h2>
                    <span class="flex items-center gap-1">
                        {#if job.proof || progress?.candidate}<button type="button" onclick={() => copy(job.proof ?? progress.candidate)} class={small}>Copy</button><button type="button" onclick={() => openInWorkbench(job.proof ?? progress.candidate)} class={small}>Open in workbench</button>{/if}
                    </span>
                </div>
                {#if job.proof}
                    <div class="mt-2 h-[32rem] rounded-md border border-emerald-400/20"><LeanEditor value={job.proof} readOnly minHeight="30rem" /></div>
                {:else if shownVersion || progress?.candidate}
                    {#if versions.length}
                        <ul class="mt-2 flex flex-wrap gap-1" aria-label="Versions of the solution file">
                            {#each versions as v, i (v.seq)}
                                {@const current = v.seq === (shownVersion?.seq)}
                                {@const tone = v.verdict?.status === "verified" ? "emerald" : v.verdict?.errors === 0 ? "emerald" : v.verdict?.errors > 0 ? "rose" : "zinc"}
                                <li><button type="button" onclick={() => (versionSeq = v.seq)} aria-pressed={current} class="{small} h-6 gap-1 border {current ? 'border-white/30 bg-white/10 text-white' : 'border-white/10'}" title={`${when(v.ts)} · ${v.sorries} sorr${v.sorries === 1 ? "y" : "ies"}${v.verdict?.errors != null ? ` · ${v.verdict.errors} errors` : ""}`}>v{i + 1}<span class="size-1.5 rounded-full {tone === 'emerald' ? 'bg-emerald-400' : tone === 'rose' ? 'bg-rose-400' : 'bg-zinc-500'}" aria-hidden="true"></span><span class="text-zinc-500">{v.sorries ? `${v.sorries} sorry` : "no sorry"}{#if v.verdict?.errors != null} · {v.verdict.errors} err{/if}</span></button></li>
                            {/each}
                        </ul>
                    {/if}
                    <p class="mt-1 text-xs text-zinc-500">{#if shownVersion}Written {ago(shownVersion.ts, now)}{#if shownVersion.verdict?.errors != null} · Lean then reported {shownVersion.verdict.errors} error{shownVersion.verdict.errors === 1 ? "" : "s"}{/if}{:else}The agent's latest write to <span class="font-mono">Proofs/Solution.lean</span>{/if}; not yet verified by the harness.</p>
                    <div class="mt-2 h-[32rem] rounded-md border border-white/10"><LeanEditor value={shownVersion?.content ?? progress.candidate} readOnly minHeight="30rem" /></div>
                {:else}
                    <p class="mt-2 text-sm text-zinc-500">Nothing written yet. The agent reads the problem first, explores with <span class="font-mono">lean_check</span>, then writes a solution.</p>
                    <pre class="wb-scroll mt-3 max-h-80 overflow-auto rounded-md bg-zinc-950/80 p-2.5 font-mono text-[11px] leading-4 text-zinc-400 ring-1 ring-white/5">{job.lean}</pre>
                {/if}
            </section>

            <!-- Timeline: one card per model turn, with the tool calls it made -->
            <section class="{card} min-w-0 p-4 lg:col-span-3" aria-label="Timeline">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <h2 class="text-sm font-semibold text-white">What the agent did</h2>
                    <p class="text-xs text-zinc-500">{turns.length} turns · {toolCount} tool calls{#if running} · live{/if}</p>
                </div>
                {#if agentInfo.size > 1}
                    <div class="mt-2 flex flex-wrap gap-1" role="tablist" aria-label="Agent">
                        <button type="button" role="tab" aria-selected={agentFilter === "all"} onclick={() => (agentFilter = "all")} class="{small} h-6 border {agentFilter === 'all' ? 'border-white/30 bg-white/10 text-white' : 'border-white/10'}">all agents</button>
                        {#each [...agentInfo] as [attempt, info] (attempt)}
                            <button type="button" role="tab" aria-selected={agentFilter === attempt} onclick={() => (agentFilter = attempt)} class="{small} h-6 gap-1.5 border {agentFilter === attempt ? 'border-white/30 bg-white/10 text-white' : 'border-white/10'}"><span class="size-1.5 rounded-full {info.dot}" aria-hidden="true"></span>{info.label}{#if info.role} <span class="text-zinc-500">{info.role}</span>{/if}</button>
                        {/each}
                    </div>
                {/if}
                {#if !events.length}
                    <p class="mt-2 text-sm text-zinc-500">{running ? "Events appear here as the harness runs." : "No events recorded."}</p>
                {:else}
                    <ol class="wb-scroll mt-2 max-h-[44rem] space-y-1.5 overflow-auto pr-1 text-sm">
                        {#each shownTurns as tr (tr.key)}
                            {@const info = agentInfo.get(tr.attempt) ?? { label: tr.attempt, role: "", dot: "bg-zinc-500" }}
                            {@const m = tr.model?.data}
                            <li class="rounded-md border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                                <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-zinc-500">
                                    <span class="font-mono text-zinc-600">{tr.ts ? t(tr.ts) : ""}</span>
                                    <span class="inline-flex items-center gap-1.5 text-zinc-300"><span class="size-1.5 rounded-full {info.dot}" aria-hidden="true"></span>{info.label}</span>
                                    {#if tr.n}<span class="text-zinc-300">turn {tr.n}</span>{/if}
                                    {#if m}<span>{ms(m.ms)}{#if m.usage} · {tokens(m.usage.input_tokens)} in / {tokens(m.usage.output_tokens)} out{#if m.usage.reasoning_tokens} ({tokens(m.usage.reasoning_tokens)} reasoning){/if}{/if}</span>{/if}
                                    {#if m?.incomplete}<span class="text-amber-300">cut off: {m.incomplete}</span>{/if}
                                    {#if tr.running}<span class="inline-flex items-center gap-1.5 text-sky-200"><span class="size-1.5 animate-pulse rounded-full bg-sky-300" aria-hidden="true"></span>in progress</span>{/if}
                                    {#if m?.reasoning}<button type="button" onclick={() => toggleThinking(tr.model.seq)} class="ml-auto rounded px-1 text-[11px] text-sky-300 hover:bg-white/5 {focus}" aria-expanded={openThinking.has(tr.model.seq)}>{openThinking.has(tr.model.seq) ? "hide thinking" : "thinking"}</button>{/if}
                                </div>
                                {#if m?.reasoning && openThinking.has(tr.model.seq)}
                                    <p class="wb-scroll mt-1.5 max-h-96 overflow-auto rounded border border-sky-400/15 bg-sky-400/[0.04] p-2 font-mono text-[11px] leading-4 whitespace-pre-wrap text-zinc-300">{m.reasoning}</p>
                                {:else if m?.reasoning}
                                    <button type="button" onclick={() => toggleThinking(tr.model.seq)} class="mt-1 block w-full truncate rounded text-left font-mono text-[11px] text-zinc-500 hover:text-zinc-300 {focus}" title="Show the model's reasoning for this turn">💭 {m.reasoning.replace(/\s+/g, " ").slice(0, 220)}</button>
                                {/if}
                                {#if m?.text?.trim()}<p class="mt-1 whitespace-pre-wrap text-zinc-200">{m.text.trim()}</p>{/if}
                                {#each tr.marks ?? [] as e (e.seq)}
                                    {@const d = e.data ?? {}}
                                    <p class="mt-1 text-xs">
                                        {#if e.event === "attempt_start"}<span class="text-zinc-300">{d.label ?? e.attempt} starts{#if d.role}{" as "}{d.role}{/if}</span>
                                        {:else if e.event === "submit"}<span class={badge("emerald")}>submit</span> <span class="text-zinc-200">{d.note ?? "candidate submitted"}</span>
                                        {:else if e.event === "verification_start"}<span class="text-emerald-200">verifying the candidate with Lean…</span>
                                        {:else if e.event === "attempt_end"}<span class={badge(d.status === "verified" ? "emerald" : d.status === "failed" ? "rose" : "zinc")}>{d.status}</span> <span class="text-zinc-300">{d.label ?? e.attempt} finished after {d.turns} turn{d.turns === 1 ? "" : "s"}{#if d.termination} ({d.termination}){/if}</span>{#if d.detail} <button type="button" onclick={() => toggleCall("end" + e.seq)} class="rounded px-1 text-[11px] text-zinc-400 hover:bg-white/5 {focus}">{openCall.has("end" + e.seq) ? "hide" : "details"}</button>{/if}
                                            {#if d.detail && openCall.has("end" + e.seq)}<pre class="wb-scroll mt-1 max-h-72 overflow-auto rounded bg-zinc-950/80 p-2 font-mono text-[11px] leading-4 text-zinc-300 ring-1 ring-white/5">{d.detail}</pre>{/if}
                                        {:else if e.event === "agent_error"}<span class={badge("rose")}>error</span> <span class="font-mono text-rose-200">{d.error}</span>
                                        {:else if e.event === "request_retry"}<span class="text-amber-300">retrying the model request (try {d.try}): {d.reason}</span>
                                        {:else if e.event === "run_end"}<span class="text-zinc-400">run finished · {usageLine(d.usage)}</span>
                                        {:else}<span class="text-zinc-500">{e.event}</span>{/if}
                                    </p>
                                {/each}
                                {#if tr.calls.length || tr.waits || tr.spawned.length}
                                    <ul class="mt-1.5 space-y-1">
                                        {#each tr.calls as c, i (c.start?.seq ?? c.end?.seq ?? i)}
                                            {@const d = (c.end ?? c.start)?.data ?? {}}
                                            {@const v = callVerdict(c)}
                                            {@const k = `${tr.key}:${i}`}
                                            {@const a = callArgs(c)}
                                            <li class="rounded px-2 py-1 text-xs {c.end ? '' : 'bg-sky-400/[0.05]'}">
                                                <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                                    <span class={badge(d.error ? "rose" : TOOL_TONE[c.name] ?? "zinc")}>{isSearch(c.name) ? "search" : c.name}</span>
                                                    <span class="min-w-0 truncate text-zinc-300">{callLabel(c)}</span>
                                                    {#if !c.end}<span class="inline-flex items-center gap-1.5 text-sky-200"><span class="size-1.5 animate-pulse rounded-full bg-sky-300" aria-hidden="true"></span>running</span>{/if}
                                                    {#if v}<span class={VERDICT[v.tone]}>{v.text}</span>{/if}
                                                    {#if c.end?.data?.ms >= 1000}<span class="text-zinc-600">{ms(c.end.data.ms)}</span>{/if}
                                                    {#if (c.name === "shell" || c.name === "write_file" || c.name === "read_file" || c.name === "spawn_subagents" || c.name === "lean_todo" || isSearch(c.name)) && (d.output || d.content || a.command || a.tasks)}<button type="button" onclick={() => toggleCall(k)} class="rounded px-1 text-[11px] text-zinc-500 hover:bg-white/5 hover:text-white {focus}" aria-expanded={openCall.has(k)}>{openCall.has(k) ? "hide" : c.name === "write_file" ? "file" : c.name === "spawn_subagents" ? "tasks" : isSearch(c.name) ? "results" : "output"}</button>{/if}
                                                </div>
                                                {#if c.name === "shell"}<p class="mt-0.5 truncate font-mono text-[11px] text-zinc-400" title={a.command}>$ {a.command}</p>{/if}
                                                {#if c.name === "lean_check" && d.summary?.commands?.length}
                                                    <ul class="mt-0.5 font-mono text-[11px] leading-4">
                                                        {#each d.summary.commands as cmd}<li class="truncate" title={cmd.command}><span class={cmd.success ? "text-emerald-300" : "text-rose-300"}>{cmd.success ? "✓" : "✗"}</span> <span class="text-zinc-300">{cmd.command.split("\n")[0]}</span>{#if !cmd.success && cmd.errors?.length} <span class="text-zinc-500">— {cmd.errors[0]}</span>{/if}</li>{/each}
                                                    </ul>
                                                {/if}
                                                {#if c.name === "lean_sync" && d.summary?.diagnostics?.length}
                                                    <ul class="mt-0.5 font-mono text-[11px] leading-4 text-zinc-400">
                                                        {#each d.summary.diagnostics.slice(0, 5) as g}<li class="truncate" title={g.message}><span class={g.severity === "error" ? "text-rose-300" : "text-amber-300"}>L{(g.line ?? 0) + 1}</span> {g.message}</li>{/each}
                                                    </ul>
                                                {/if}
                                                {#if c.name === "spawn_subagents" && openCall.has(k)}
                                                    <ul class="mt-1 space-y-1">{#each a.tasks ?? [] as task}<li class="rounded bg-zinc-950/60 p-2 text-[11px] leading-4 text-zinc-300"><span class="font-mono text-white">{task.label}</span><p class="mt-0.5 whitespace-pre-wrap">{task.instructions}</p></li>{/each}</ul>
                                                {:else if openCall.has(k)}
                                                    <pre class="wb-scroll mt-1 max-h-72 overflow-auto rounded bg-zinc-950/80 p-2 font-mono text-[11px] leading-4 text-zinc-300 ring-1 ring-white/5">{c.name === "write_file" ? d.content ?? a.content ?? d.output : c.name === "shell" ? shellOutput(c) || "(no output)" : d.output ?? JSON.stringify(a)}</pre>
                                                {/if}
                                            </li>
                                        {/each}
                                        {#if tr.spawned.length}<li class="px-2 text-xs text-violet-200">→ {tr.spawned.join(", ")} started as subagents; their turns are listed under their own names.</li>{/if}
                                        {#if tr.waits}<li class="px-2 text-xs text-zinc-500">waited for the subagents ({tr.waits} × {ms(tr.waitMs / Math.max(tr.waits, 1))})</li>{/if}
                                    </ul>
                                {/if}
                            </li>
                        {/each}
                    </ol>
                {/if}
            </section>
        </div>

        {#if job.log && !running}
            <details class="{card} mt-4 p-4">
                <summary class="cursor-pointer text-sm font-semibold text-white {focus}">Run log</summary>
                <pre class="wb-scroll mt-2 max-h-80 overflow-auto rounded-md bg-zinc-950/80 p-2.5 font-mono text-[11px] leading-4 text-zinc-400 ring-1 ring-white/5">{job.log}</pre>
            </details>
        {/if}
    {/if}
</div>
