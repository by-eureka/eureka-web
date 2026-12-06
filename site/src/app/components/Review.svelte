<script>
    // Review what Eureka suggests: the files it changed, one at a time, as a diff against the
    // project as it is now. Each change can be kept or turned down; what is kept becomes one
    // commit. The label says how far the result can be trusted, and a changed statement is
    // called out before anything else.
    import { onMount, tick } from "svelte";
    import { suggestionOf, resolveRequest } from "../data/repo.js";
    import { trustOf, changedStatements } from "../lib/trust.js";
    import { workflowOf } from "../../lib/lean.js";
    import { toast } from "../lib/stores.svelte.js";
    import { badge, btn, primary, danger, small, focus } from "../lib/styles.js";

    // request: a project_requests row; or `commit`: {commit, subject} to show what a commit changed (read only).
    let { project, request = null, files: given = null, title = "", readonly = false, onclose, ondone } = $props();
    let loading = $state(true);
    let error = $state("");
    let reviewedHead = null;
    let generation = 0;
    let files = $state([]); // A decision can be text, null for an absent file, or undefined before review.
    let index = $state(0);
    let host = $state(null);
    let working = $state(false);
    let diff = null;
    const trust = $derived(request ? trustOf(request) : null);
    const current = $derived(files[index] ?? null);
    const statementChanges = $derived(files.flatMap((f) => (f.path.endsWith(".lean") && f.before != null ? changedStatements(f.before, f.after ?? "").map((name) => ({ name, path: f.path })) : [])));
    const movedFiles = $derived(files.filter((f) => f.moved));

    async function load() {
        const ticket = ++generation;
        error = "";
        loading = true;
        index = 0;
        diff?.destroy(); diff = null;
        try {
            const result = given ? { files: given, head: null } : await suggestionOf(project.id, request.id);
            if (ticket !== generation) return;
            reviewedHead = result.head;
            const visible = given ? result.files : result.files.filter((f) => !f.binary);
            files = visible.map((f) => ({ ...f }));
            loading = false;
            await tick();
            if (ticket === generation) await mount(ticket);
        } catch (e) { if (ticket === generation) { error = e.message || String(e); loading = false; } }
    }
    function keep() {
        if (!diff || !current) return;
        const text = diff.text();
        // CodeMirror represents both an absent file and an empty file as an empty document.
        current.decided = text === "" && (current.after === null || (current.before === null && current.after !== "")) ? null : text;
    }
    async function mount(ticket) {
        diff?.destroy(); diff = null;
        if (!host || !current) return;
        const { createDiff } = await import("../editor/diff.js");
        if (ticket !== generation) return;
        host.replaceChildren();
        diff = createDiff({ parent: host, before: current.before ?? "", after: finalOf(current) ?? "",
            decide: !readonly, isLean: current.path.endsWith(".lean"), onChange: keep });
    }
    async function show(i) {
        keep();
        diff?.destroy(); diff = null;
        const ticket = ++generation;
        index = i;
        await tick();
        if (ticket === generation) await mount(ticket);
    }
    const finalOf = (f) => f.decided === undefined ? f.after : f.decided;
    const untouched = (f) => finalOf(f) === f.after;

    async function accept(all) {
        const done = ondone;
        keep();
        working = true;
        try {
            const changes = [];
            for (const f of files) {
                const text = all ? f.after : finalOf(f);
                if (text !== f.before) changes.push({ path: f.path, before: f.before, after: text });
            }
            if (!changes.length) { await resolveRequest(project.id, request.id, "reject"); toast("Nothing was kept; the suggestion is turned down.", { timeout: 3000 }); done?.("rejected"); return; }
            const whole = all || files.every(untouched);
            const out = Object.fromEntries(changes.map(f => [f.path, f.after]));
            const r = await resolveRequest(project.id, request.id, "accept", { files: out, whole, base: reviewedHead });
            toast(whole ? "Accepted. It is in your project now." : "The changes you kept are in your project now.", { tone: "emerald", timeout: 3000 });
            done?.("accepted", r, changes);
        } catch (e) {
            if (e.status === 409) error = e.message;
            else toast(e.message || String(e), { tone: "rose" });
        }
        finally { working = false; }
    }
    async function reject() {
        const done = ondone;
        working = true;
        try { await resolveRequest(project.id, request.id, "reject"); toast("Turned down. Nothing in your project changed.", { timeout: 2500 }); done?.("rejected"); }
        catch (e) { toast(e.message || String(e), { tone: "rose" }); }
        finally { working = false; }
    }
    onMount(() => { load(); return () => { generation++; diff?.destroy(); }; });
</script>

<div class="flex h-full min-h-0 flex-col bg-ink" role="region" aria-label="Review">
    <div class="flex flex-wrap items-center gap-2 border-b border-white/10 px-3 py-2">
        <p class="text-sm font-semibold text-white">{title || (request ? `Eureka's ${workflowOf(request).label.toLowerCase()}` : "Changes")}</p>
        {#if trust}<span class={badge(trust.tone)} title={trust.text}>{trust.label}</span>{/if}
        <span class="text-xs text-zinc-500">{files.length} file{files.length === 1 ? "" : "s"} changed</span>
        <span class="ml-auto flex items-center gap-1.5">
            {#if !readonly && request && !loading && !error && files.length}
                <button type="button" onclick={reject} disabled={working} class={danger}>Turn down</button>
                <button type="button" onclick={() => accept(false)} disabled={working} class={btn} title="Commit the changes you left in place; the ones you rejected stay as they were">Keep what I left</button>
                <button type="button" onclick={() => accept(true)} disabled={working} class={primary}>Accept all</button>
            {/if}
            <button type="button" onclick={onclose} class={btn}>Close</button>
        </span>
    </div>
    {#if trust && !readonly}
        <p class="border-b border-white/5 px-3 py-1.5 text-xs text-zinc-400">{trust.text}{#if request?.verified && movedFiles.length} <span class="text-amber-300">You have edited {movedFiles.map((f) => f.path).join(", ")} since the agent started, so the check was made on an earlier version of {movedFiles.length === 1 ? "that file" : "those files"}.</span>{/if}</p>
    {/if}
    {#if statementChanges.length && !readonly}
        <p class="border-b border-amber-400/20 bg-amber-400/[0.07] px-3 py-1.5 text-xs text-amber-100" role="alert"><span class="font-semibold">A statement changed:</span> {statementChanges.map((s) => s.name).join(", ")}. Look at {statementChanges.length === 1 ? "it" : "these"} first: a proof of a different statement is not a proof of yours.</p>
    {/if}
    {#if loading}
        <div class="p-4"><div class="wb-skeleton h-40"></div></div>
    {:else if error}
        <div class="p-4"><p class="text-sm text-rose-300" role="alert">{error}</p><button type="button" class={btn} onclick={load}>Reload review</button></div>
    {:else if !files.length}
        <p class="p-4 text-sm text-zinc-400">{request?.result_commit ? "This run left the project's files as they are now." : "No file was changed."}</p>
    {:else}
        <div class="grid min-h-0 flex-1 {files.length > 1 ? 'grid-cols-[14rem_minmax(0,1fr)]' : 'grid-cols-1'}">
            {#if files.length > 1}
                <ul class="wb-scroll overflow-y-auto border-r border-white/10 p-1" aria-label="Changed files">
                    {#each files as f, i (f.path)}
                        <li><button type="button" onclick={() => show(i)} aria-current={i === index} class="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left font-mono text-xs {i === index ? 'bg-white/10 text-white' : 'text-zinc-400 hover:bg-white/[0.05] hover:text-white'} {focus}">
                            <span class="size-1.5 shrink-0 rounded-full {f.before == null ? 'bg-emerald-400' : f.after == null ? 'bg-rose-400' : 'bg-amber-400'}" title={f.before == null ? "new file" : f.after == null ? "deleted" : "changed"}></span>
                            <span class="truncate">{f.path}</span>
                            {#if f.moved}<span class="ml-auto shrink-0 text-amber-300" title="You edited this file since the agent started">●</span>{/if}
                            {#if f.decided != null && !untouched(f)}<span class="ml-auto shrink-0 text-zinc-500" title="You turned some of its changes down">partly</span>{/if}
                        </button></li>
                    {/each}
                </ul>
            {/if}
            <div class="flex min-h-0 flex-col">
                <p class="flex items-center gap-2 border-b border-white/5 px-3 py-1 font-mono text-xs text-zinc-400">{current.path}{#if current.before == null}<span class={badge("emerald")}>new file</span>{:else if current.after == null}<span class={badge("rose")}>deleted</span>{/if}{#if !readonly}<span class="ml-auto font-sans text-zinc-500">Accept or reject each change, or use the buttons above for all.</span>{/if}</p>
                <div bind:this={host} class="wb-scroll min-h-0 flex-1 overflow-auto"></div>
            </div>
        </div>
    {/if}
</div>
