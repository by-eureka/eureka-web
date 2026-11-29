<script>
    // A project's history in plain words: who changed what, when; what each change was; and
    // "restore this version", which is itself a new entry and so can be undone too.
    import { onMount } from "svelte";
    import { repoLog, repoDiff, repoRestore } from "../data/repo.js";
    import { toast } from "../lib/stores.svelte.js";
    import { ago, when } from "../lib/format.js";
    import { small, focus, badge } from "../lib/styles.js";

    let { project, path = null, head = null, canWrite = false, onshow, onmoved } = $props();
    let commits = $state(null);
    let onlyFile = $state(false);
    async function load() {
        try { commits = await repoLog(project.id, { path: onlyFile && path ? path : null, limit: 150 }); }
        catch (e) { commits = commits ?? []; toast(e.message || String(e), { tone: "rose" }); }
    }
    $effect(() => { void head; void onlyFile; void (onlyFile ? path : null); load(); });
    const kind = (c) => (c.email === "eureka@by-eureka.org" || /^Accept Eureka|^Eureka:/.test(c.subject) ? "eureka" : /^Restore /.test(c.subject) ? "restore" : "you");
    async function show(c) {
        try { const d = await repoDiff(project.id, { to: c.commit, parent: true }); onshow?.({ title: c.subject, files: d.files.filter((f) => !f.binary) }); }
        catch (e) { toast(e.message || String(e), { tone: "rose" }); }
    }
    async function restore(c) {
        if (!confirm(`Put the whole project back to this version (${when(c.date)})? Nothing is lost: the current state stays in the history.`)) return;
        try { const out = await repoRestore(project.id, c.commit); toast(out.changed ? "Restored." : "The project is already at that version.", { tone: "emerald" }); onmoved?.(out.head); load(); }
        catch (e) { toast(e.message || String(e), { tone: "rose" }); }
    }
    onMount(load);
</script>

<div class="p-1">
    {#if path}<label class="mb-1 flex items-center gap-1.5 px-1 text-xs text-zinc-400"><input type="checkbox" bind:checked={onlyFile} class="accent-sky-400" /> only <span class="font-mono">{path}</span></label>{/if}
    {#if commits === null}<div class="wb-skeleton h-24"></div>
    {:else if !commits.length}<p class="p-3 text-center text-sm text-zinc-500">No history yet.</p>
    {:else}
        <ol class="divide-y divide-white/5">
            {#each commits as c, i (c.commit)}
                <li class="px-1 py-2">
                    <p class="flex items-baseline gap-2 text-xs"><span class="text-zinc-200">{c.subject.replace(/ \[checked by Lean\]$/, "")}</span>{#if /\[checked by Lean\]/.test(c.subject)}<span class={badge("emerald")}>checked by Lean</span>{/if}{#if i === 0}<span class={badge("zinc")}>now</span>{/if}</p>
                    <p class="mt-0.5 text-[11px] text-zinc-500" title={when(c.date)}>{kind(c) === "eureka" && c.email === "eureka@by-eureka.org" ? "Eureka" : c.author} · {ago(c.date)} · {c.files.length} file{c.files.length === 1 ? "" : "s"}: <span class="font-mono">{c.files.slice(0, 3).map((f) => f.path).join(", ")}{c.files.length > 3 ? "…" : ""}</span></p>
                    <p class="mt-1 flex gap-1"><button type="button" onclick={() => show(c)} class={small}>See what changed</button>{#if canWrite && i > 0}<button type="button" onclick={() => restore(c)} class={small}>Restore this version</button>{/if}</p>
                </li>
            {/each}
        </ol>
    {/if}
</div>
