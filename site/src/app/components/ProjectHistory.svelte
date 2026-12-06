<script>
    // A project's history in plain words: who changed what, when; what each change was; and
    // "restore this version", which is itself a new entry and so can be undone too.
    import { onDestroy } from "svelte";
    import { repoHistory, repoDiff, repoRestore } from "../data/repo.js";
    import { toast } from "../lib/stores.svelte.js";
    import { ago, when } from "../lib/format.js";
    import { small, badge } from "../lib/styles.js";

    let { project, path = null, head = null, canWrite = false, onshow, onmoved } = $props();
    let snapshot = $state(null);
    let loadError = $state("");
    let onlyFile = $state(false);
    let reload = $state(0);
    const projectId = $derived(project.id);
    const scope = $derived({ id: projectId });
    let restoring = $state.raw(null);
    let comparison = 0, disposed = false;
    onDestroy(() => { disposed = true; });

    $effect(() => {
        const file = onlyFile ? path : null, knownHead = head;
        void reload;
        let active = true;
        snapshot = null;
        loadError = "";
        repoHistory(scope.id, { path: file, limit: 150 }).then(result => {
            if (!active) return;
            // Older Git services only return the commits. A filtered list can start before HEAD.
            const revision = result.head ?? (file ? knownHead : result.commits[0]?.commit);
            snapshot = { head: revision, commits: result.commits };
        }).catch(error => {
            if (active) loadError = error.message || String(error);
        });
        return () => { active = false; comparison++; };
    });

    async function show(commit) {
        const request = ++comparison;
        try {
            const diff = await repoDiff(scope.id, { to: commit.commit, parent: true });
            if (request === comparison) onshow?.({ title: commit.subject, files: diff.files.filter(file => !file.binary) });
        } catch (error) {
            if (request === comparison) toast(error.message || String(error), { tone: "rose" });
        }
    }
    async function restore(commit) {
        const projectScope = scope;
        if (restoring === projectScope || !confirm(`Put the whole project back to this version (${when(commit.date)})? Nothing is lost: the current state stays in the history.`)) return;
        restoring = projectScope;
        try {
            const out = await repoRestore(projectScope.id, commit.commit, snapshot.head);
            if (disposed || scope !== projectScope) return;
            toast(out.changed ? "Restored." : "The project is already at that version.", { tone: "emerald" });
            onmoved?.(out.head);
            reload++;
        } catch (error) {
            if (disposed || scope !== projectScope) return;
            toast(error.message || String(error), { tone: "rose" });
            if (error.status === 409) reload++;
        } finally {
            if (restoring === projectScope) restoring = null;
        }
    }
</script>

<div class="p-1">
    {#if path}<label class="mb-1 flex items-center gap-1.5 px-1 text-xs text-zinc-400"><input type="checkbox" bind:checked={onlyFile} class="accent-sky-400" /> only <span class="font-mono">{path}</span></label>{/if}
    {#if loadError}<div class="p-3 text-sm" role="alert">{loadError} <button type="button" class={small} onclick={() => reload++}>Retry history</button></div>
    {:else if snapshot === null}<div class="wb-skeleton h-24"></div>
    {:else if !snapshot.commits.length}<p class="p-3 text-center text-sm text-zinc-500">No history yet.</p>
    {:else}
        <ol class="divide-y divide-white/5">
            {#each snapshot.commits as c (c.commit)}
                <li class="px-1 py-2">
                    <p class="flex items-baseline gap-2 text-xs"><span class="text-zinc-200">{c.subject.replace(/ \[checked by Lean\]$/, "")}</span>{#if /\[checked by Lean\]/.test(c.subject)}<span class={badge("emerald")}>checked by Lean</span>{/if}{#if c.commit === snapshot.head}<span class={badge("zinc")}>now</span>{/if}</p>
                    <p class="mt-0.5 text-[11px] text-zinc-500" title={when(c.date)}>{c.email === "eureka@by-eureka.org" ? "Eureka" : c.author} · {ago(c.date)} · {c.files.length} file{c.files.length === 1 ? "" : "s"}: <span class="font-mono">{c.files.slice(0, 3).map((f) => f.path).join(", ")}{c.files.length > 3 ? "…" : ""}</span></p>
                    <p class="mt-1 flex gap-1"><button type="button" onclick={() => show(c)} class={small}>See what changed</button>{#if canWrite && snapshot.head && c.commit !== snapshot.head}<button type="button" disabled={restoring === scope} onclick={() => restore(c)} class={small}>Restore this version</button>{/if}</p>
                </li>
            {/each}
        </ol>
    {/if}
</div>
