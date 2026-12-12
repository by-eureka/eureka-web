<script>
    // One recorded run: the request (Lean rendered read-only), the response
    // with the same renderer as the workbench, timings and raw JSON. "Open in
    // workbench" and "Re-run" hand the request to the workbench.
    import LeanEditor from "../editor/LeanEditor.svelte";
    import Results from "../components/Results.svelte";
    import CodeBlock from "../components/CodeBlock.svelte";
    import EmptyState from "../components/EmptyState.svelte";
    import EnvName from "../components/EnvName.svelte";
    import { auth, handoff, toast } from "../lib/stores.svelte.js";
    import { completeRunRequest, getRun, deleteRuns } from "../data/runs.js";
    import { db } from "../../lib/supabase.js";
    import { href, navigate } from "../lib/router.js";
    import { ms, when, outcome } from "../lib/format.js";
    import { responseCoordinates } from "../lib/messages.js";
    import { btn, primary, danger, badge, link } from "../lib/styles.js";

    let { route } = $props();
    let run = $state(undefined); // undefined loading, null missing
    let error = $state("");
    let key = $state(null);
    let showRequest = $state(false);

    const request = $derived(run?.request ?? {});
    const content = $derived(typeof request.content === "string" ? request.content : Array.isArray(request.documents) ? request.documents.join("\n\n-- ---- next document ----\n\n") : "");
    const extra = $derived(Object.fromEntries(Object.entries(request).filter(([k]) => !["content", "documents", "formal_statement", "environment"].includes(k))));
    const o = $derived(run ? outcome(run) : null);
    const response = $derived(run ? (run.response?.info ? run.response : { ...run.response, info: { request_id: run.request_id, environment: run.environment, total_request_time_ms: run.duration_ms, queue_time_ms: run.queue_ms } }) : null);

    let revision = 0;
    $effect(() => {
        const account = auth.session?.user.id;
        const id = route.params.id;
        const current = ++revision;
        run = undefined;
        key = null;
        error = "";
        showRequest = false;
        if (account) load();
        return () => { revision++; };

        async function load() {
            let record;
            try { record = await getRun(id); }
            catch (e) {
                if (revision === current) { error = e.message || String(e); run = null; }
                return;
            }
            if (revision !== current) return;
            run = record;
            if (record?.key_id) {
                const { data } = await db.from("engine_api_keys").select("key_prefix, label").eq("id", record.key_id).maybeSingle();
                if (revision === current) key = data;
            }
        }
    });

    function openInWorkbench(autorun = false) {
        handoff.request = { tool: run.tool, body: { ...run.request, environment: run.environment ?? run.request?.environment },
            ...(autorun ? { autorun: true } : {}) };
        navigate(href("workbench"));
    }
    async function remove() {
        if (!confirm("Delete this run from your history?")) return;
        const current = revision;
        try {
            await deleteRuns([run.id]);
            if (revision !== current) return;
            toast("Deleted", { tone: "emerald", timeout: 1500 });
            navigate(href("runs"));
        } catch (e) { if (revision === current) toast(e.message, { tone: "rose" }); }
    }
</script>

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6">
    <p class="text-xs text-zinc-500"><a href={href("runs")} class={link}>Runs</a> <span aria-hidden="true">/</span> <span class="font-mono">{route.params.id.slice(0, 8)}</span></p>

    {#if auth.session === null}
        <div class="mt-6"><EmptyState title="Sign in to see your runs" signIn /></div>
    {:else if run === undefined}
        <div class="mt-4 space-y-3">{#each [1, 2, 3] as _}<div class="wb-skeleton h-24"></div>{/each}</div>
    {:else if run === null}
        <div class="mt-6"><EmptyState title="This run is not in your history" body={error || "It may have been deleted, or it belongs to another account."}><a href={href("runs")} class={btn}>Back to runs</a></EmptyState></div>
    {:else}
        <div class="mt-2 flex flex-wrap items-center gap-3">
            <h1 class="font-mono text-lg font-semibold text-white">{run.tool}</h1>
            <span class={badge(o.tone)}><span aria-hidden="true">{o.glyph}</span> {o.label}</span>
            <span class="text-xs text-zinc-400"><EnvName name={run.environment} /></span>
            <span class="text-xs text-zinc-500">{when(run.created_at)}</span>
            <span class={badge(run.source === "web" ? "zinc" : "sky")}>{run.source === "web" ? "web" : key ? (key.label || `${key.key_prefix}…`) : run.source}</span>
            <div class="ml-auto flex items-center gap-2">
                <button type="button" onclick={() => openInWorkbench()} class={btn}>Open in workbench</button>
                <button type="button" onclick={() => openInWorkbench(true)} class={primary} disabled={!completeRunRequest(run)}>Re-run</button>
                <button type="button" onclick={remove} class={danger}>Delete</button>
            </div>
        </div>

        <!-- Timings -->
        <dl class="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {#each [["Total", ms(run.duration_ms)], ["Queued", ms(run.queue_ms)], ["Lean", ms(run.response?.info?.execution_time_ms ?? run.response?.timings?.total_ms)], ["Request id", (run.request_id ?? "").slice(0, 8)]] as [label, value]}
                <div class="rounded-lg border border-white/10 bg-white/[0.02] px-3 py-2"><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">{label}</dt><dd class="mt-0.5 font-mono text-sm text-zinc-100">{value || "—"}</dd></div>
            {/each}
        </dl>
        {#if run.truncated}<p class="mt-3 rounded-md border border-amber-300/30 bg-amber-300/[0.06] p-2.5 text-sm text-amber-300">The stored request or response was cut down to fit; long fields end with a note of how much was dropped.</p>{/if}
        {#if !completeRunRequest(run)}<p class="mt-2 text-sm text-zinc-400">Open the request in the workbench and restore the missing input before running it again.</p>{/if}

        <div class="mt-4 grid gap-4 lg:grid-cols-2">
            <section aria-label="Request" class="min-w-0 space-y-3">
                <h2 class="text-sm font-semibold text-white">Request</h2>
                {#if typeof request.formal_statement === "string"}
                    <div class="rounded-lg border border-white/10"><p class="border-b border-white/5 px-3 py-1.5 font-mono text-xs text-zinc-500">formal_statement</p><div class="h-48"><LeanEditor value={request.formal_statement} readOnly minHeight="12rem" /></div></div>
                {/if}
                <div class="rounded-lg border border-white/10"><p class="border-b border-white/5 px-3 py-1.5 font-mono text-xs text-zinc-500">{Array.isArray(request.documents) ? "documents" : "content"}</p><div class="h-96"><LeanEditor value={content} readOnly minHeight="24rem" /></div></div>
                {#if Object.keys(extra).length}
                    <CodeBlock code={JSON.stringify(extra, null, 2)} label="other arguments" />
                {/if}
                <button type="button" onclick={() => (showRequest = !showRequest)} class="text-xs text-zinc-400 hover:text-white">{showRequest ? "Hide" : "Show"} raw request JSON</button>
                {#if showRequest}<CodeBlock code={JSON.stringify(run.request, null, 2)} label="request" tall />{/if}
            </section>
            <section aria-label="Response" class="min-w-0">
                <h2 class="mb-3 text-sm font-semibold text-white">Response</h2>
                <Results phase="done" result={response} tool={run.tool} {...responseCoordinates(content, response)} sourceLineCount={content ? content.split("\n").length : Infinity} />
            </section>
        </div>
    {/if}
</div>
