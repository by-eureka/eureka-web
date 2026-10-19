<script>
    // Files: the user's saved Lean files. Search, new, duplicate, delete,
    // public toggle; a row opens the file in the workbench.
    import EmptyState from "../components/EmptyState.svelte";
    import Modal from "../components/Modal.svelte";
    import { auth, toast, prefs } from "../lib/stores.svelte.js";
    import { listFiles, createFile, deleteFile, saveFile, forkFile } from "../data/files.js";
    import { href, navigate } from "../lib/router.js";
    import { ago, when, bytes, byteLength, copyText } from "../lib/format.js";
    import { btn, primary, danger, input as inputClass, badge, th, td, small, focus } from "../lib/styles.js";

    let files = $state(null);
    let error = $state("");
    let q = $state("");
    let creating = $state(null); // {name}
    let started = false;
    const visible = $derived((files ?? []).filter((f) => !q.trim() || f.name.toLowerCase().includes(q.trim().toLowerCase()) || f.content.toLowerCase().includes(q.trim().toLowerCase())));

    async function load() {
        try { files = (await listFiles()).filter((f) => f.user_id === auth.session?.user?.id); error = ""; } catch (e) { error = e.message || String(e); files = []; }
    }
    $effect(() => { if (auth.session && !started) { started = true; load(); } });

    async function create(event) {
        event.preventDefault();
        const name = creating.name.trim();
        if (!name) return;
        try {
            const f = await createFile({ name, content: `import Mathlib\n\n`, environment: prefs.environment });
            creating = null;
            navigate(href("file", { id: f.id }));
        } catch (e) { toast(e.message, { tone: "rose" }); }
    }
    async function duplicate(f) {
        try { await forkFile(f); await load(); toast("Duplicated", { tone: "emerald", timeout: 1500 }); } catch (e) { toast(e.message, { tone: "rose" }); }
    }
    async function remove(f) {
        if (!confirm(`Delete “${f.name}”? Its versions go with it.`)) return;
        try { await deleteFile(f.id); files = files.filter((x) => x.id !== f.id); toast("Deleted", { tone: "emerald", timeout: 1500 }); } catch (e) { toast(e.message, { tone: "rose" }); }
    }
    async function togglePublic(f) {
        try { const updated = await saveFile(f.id, { is_public: !f.is_public }, f.content); files = files.map((x) => (x.id === f.id ? { ...x, is_public: updated.is_public } : x)); toast(updated.is_public ? "Public: anyone with the link can read it" : "Private again", { timeout: 2000 }); } catch (e) { toast(e.message, { tone: "rose" }); }
    }
    async function copyLink(f) { toast((await copyText(location.origin + href("file", { id: f.id }))) ? "Link copied" : "Could not copy", { timeout: 1500 }); }
</script>

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6">
    <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
            <h1 class="text-lg font-semibold text-white">Files</h1>
            <p class="mt-0.5 text-sm text-zinc-500">Lean files saved from the workbench. Every save keeps a version; public files are readable by anyone with the link.</p>
        </div>
        {#if auth.session}
            <div class="flex items-center gap-2">
                <input type="search" bind:value={q} placeholder="Search names and content" class="{inputClass} w-56" aria-label="Search files" />
                <button type="button" onclick={() => (creating = { name: "Untitled.lean" })} class={primary}>New file</button>
            </div>
        {/if}
    </div>

    {#if auth.session === undefined}
        <div class="mt-5 space-y-1.5">{#each [1, 2, 3, 4] as _}<div class="wb-skeleton h-9"></div>{/each}</div>
    {:else if !auth.session}
        <div class="mt-8"><EmptyState title="Files belong to an account" body="Signed in, the workbench saves your Lean files with their history, lets you share them by link and group them into projects." signIn /></div>
    {:else if error}
        <p class="mt-4 rounded-md border border-rose-400/30 bg-rose-400/[0.06] p-3 text-sm text-rose-200" role="alert">{error}</p>
    {:else if files === null}
        <div class="mt-5 space-y-1.5">{#each [1, 2, 3, 4] as _}<div class="wb-skeleton h-9"></div>{/each}</div>
    {:else if !files.length}
        <div class="mt-6"><EmptyState title="No saved files yet" body="Write something in the workbench and press Ctrl/Cmd+S, or start a blank file here."><button type="button" onclick={() => (creating = { name: "Untitled.lean" })} class={primary}>New file</button><a href={href("workbench")} class={btn}>Open the workbench</a></EmptyState></div>
    {:else}
        <div class="mt-4 overflow-x-auto rounded-lg border border-white/10">
            <table class="w-full min-w-[44rem] text-sm">
                <thead class="bg-white/[0.03]"><tr><th class={th}>Name</th><th class={th}>Environment</th><th class="{th} text-right">Size</th><th class={th}>Updated</th><th class={th}>Visibility</th><th class={th}><span class="sr-only">Actions</span></th></tr></thead>
                <tbody class="divide-y divide-white/5">
                    {#each visible as f (f.id)}
                        <tr class="cursor-pointer hover:bg-white/[0.04]" onclick={(e) => { if (!e.target.closest("button, a, input")) navigate(href("file", { id: f.id })); }}>
                            <td class="{td} py-1.5"><a href={href("file", { id: f.id })} class="font-mono text-zinc-100 hover:text-white {focus}">{f.name}</a></td>
                            <td class="{td} py-1.5 font-mono text-xs text-zinc-400">{f.environment ?? "—"}</td>
                            <td class="{td} py-1.5 text-right font-mono text-xs text-zinc-400">{bytes(byteLength(f.content))}</td>
                            <td class="{td} py-1.5 text-xs text-zinc-400" title={when(f.updated_at)}>{ago(f.updated_at)}</td>
                            <td class="{td} py-1.5"><button type="button" onclick={() => togglePublic(f)} class={badge(f.is_public ? "sky" : "zinc")} title="Toggle public">{f.is_public ? "public" : "private"}</button></td>
                            <td class="{td} py-1.5 text-right whitespace-nowrap">
                                {#if f.is_public}<button type="button" onclick={() => copyLink(f)} class={small}>Copy link</button>{/if}
                                <button type="button" onclick={() => duplicate(f)} class={small}>Duplicate</button>
                                <button type="button" onclick={() => remove(f)} class="{small} hover:text-rose-300">Delete</button>
                            </td>
                        </tr>
                    {/each}
                    {#if !visible.length}<tr><td colspan="6" class="{td} py-6 text-center text-zinc-500">No file matches “{q}”.</td></tr>{/if}
                </tbody>
            </table>
        </div>
        <p class="mt-2 text-xs text-zinc-500">{files.length} file{files.length === 1 ? "" : "s"}. Group files into a <a href={href("projects")} class="text-sky-300 underline">project</a> to analyse them together.</p>
    {/if}
</div>

{#if creating}
    <Modal title="New file" onclose={() => (creating = null)}>
        <form onsubmit={create} class="space-y-3">
            <label for="new-name" class="block text-sm text-zinc-300">Name</label>
            <input id="new-name" type="text" bind:value={creating.name} class="{inputClass} font-mono" maxlength="200" required autocomplete="off" />
            <div class="flex justify-end gap-2"><button type="button" onclick={() => (creating = null)} class={btn}>Cancel</button><button type="submit" class={primary}>Create and open</button></div>
        </form>
    </Modal>
{/if}
