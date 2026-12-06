<script>
    // API: keys (the existing panel), per-key usage from engine_runs, and
    // cURL/Python/CLI snippets for the current workbench draft with a chosen key
    // placeholder.
    import { untrack } from "svelte";
    import ApiKeys from "../components/ApiKeys.svelte";
    import Snippets from "../components/Snippets.svelte";
    import EmptyState from "../components/EmptyState.svelte";
    import { auth, catalog, loadCatalog, prefs } from "../lib/stores.svelte.js";
    import { keyUsage } from "../data/runs.js";
    import { loadDraft } from "../data/files.js";
    import { href } from "../lib/router.js";
    import { ago, when } from "../lib/format.js";
    import { card, select as selectClass, th, td, badge, link } from "../lib/styles.js";

    let usage = $state(null);
    let usageError = $state("");
    let keys = $state([]);
    let chosen = $state("");
    let tool = $state("check");

    const userId = $derived(auth.session?.user.id);
    const draft = loadDraft();
    const body = $derived.by(() => {
        const content = draft?.text?.trim() ? draft.text : "import Mathlib\n\ntheorem t : 1 + 1 = 2 := by decide\n";
        if (tool === "verify_proof") return { formal_statement: "import Mathlib\n\ntheorem t : 1 + 1 = 2 := by sorry\n", content, environment: prefs.environment };
        if (tool === "merge") return { documents: [content, "theorem u : 2 = 2 := rfl"], environment: prefs.environment };
        if (tool === "rename") return { content, declarations: { old_name: "new_name" }, environment: prefs.environment };
        return { content, environment: prefs.environment };
    });
    const selectedKey = $derived(keys.find(k => k.id === chosen && !k.revoked));
    const placeholder = $derived(selectedKey ? `${selectedKey.key_prefix}…(your full key)` : null);

    $effect(() => {
        keys = [];
        chosen = "";
        usage = null;
        usageError = "";
        if (!userId) return;
        let current = true;
        keyUsage().then(result => { if (current) usage = result; })
            .catch(() => { if (current) usageError = "Could not load key usage. Reload to try again."; });
        untrack(loadCatalog);
        return () => { current = false; };
    });
</script>

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6">
    <h1 class="text-lg font-semibold text-white">API</h1>
    <p class="mt-0.5 max-w-3xl text-sm leading-6 text-zinc-500">The same tools from scripts: <code class="font-mono text-zinc-400">POST /api/v1/&lt;tool&gt;</code> with a JSON body, or the official <code class="font-mono text-zinc-400">axiom-axle</code> client and CLI pointed at this server. A key gives you the signed-in concurrency limit and records every call in your <a href={href("runs")} class={link}>Runs</a>. See the <a href={href("doc", { slug: "setup/quickstart" })} class={link}>quick start</a>, <a href={href("doc", { slug: "setup/python-api" })} class={link}>Python API</a> and <a href={href("doc", { slug: "setup/cli-reference" })} class={link}>CLI reference</a>.</p>

    <div class="mt-6 grid gap-6 lg:grid-cols-2">
        <section class="{card} p-4">
            {#if auth.session}
                {#key userId}
                    <ApiKeys onkeys={rows => { keys = rows; }} />
                {/key}
            {:else if auth.session === null}
                <EmptyState compact title="API keys belong to an account" body="Every call needs a key, and a key belongs to a TACC account." signIn />
            {:else}
                <div class="space-y-2">{#each [1, 2, 3] as _}<div class="wb-skeleton h-8"></div>{/each}</div>
            {/if}
        </section>

        <section class="{card} p-4" aria-labelledby="usage-title">
            <h2 id="usage-title" class="text-base font-semibold text-white">Usage per key</h2>
            <p class="mt-1 text-sm text-zinc-500">From your run history (the last 5000 key-authenticated requests).</p>
            {#if !auth.session}
                <p class="mt-3 text-sm text-zinc-500">Sign in to see usage.</p>
            {:else if usageError}
                <p class="mt-3 text-sm text-rose-300" role="alert">{usageError}</p>
            {:else if usage === null}
                <div class="mt-3 space-y-2">{#each [1, 2] as _}<div class="wb-skeleton h-8"></div>{/each}</div>
            {:else if !keys.length}
                <p class="mt-3 text-sm text-zinc-500">No keys yet: create one on the left.</p>
            {:else}
                <table class="mt-3 w-full text-sm">
                    <thead><tr><th class="{th} px-0">Key</th><th class="{th} text-right">Calls</th><th class="{th} text-right">Errors</th><th class={th}>Last used</th><th class={th}>By tool</th></tr></thead>
                    <tbody class="divide-y divide-white/5">
                        {#each keys as k (k.id)}
                            {@const u = usage.get(k.id)}
                            <tr class={k.revoked ? "opacity-60" : ""}>
                                <td class="{td} px-0 py-1.5"><span class="font-mono text-xs text-zinc-100">{k.key_prefix}…</span>{#if k.label}<span class="ml-2 text-xs text-zinc-400">{k.label}</span>{/if}{#if k.revoked}<span class="ml-2 {badge('zinc')}">revoked</span>{/if}</td>
                                <td class="{td} py-1.5 text-right font-mono text-xs">{u?.count ?? 0}</td>
                                <td class="{td} py-1.5 text-right font-mono text-xs {u?.errors ? 'text-rose-300' : ''}">{u?.errors ?? 0}</td>
                                <td class="{td} py-1.5 text-xs text-zinc-400" title={when(k.last_used_at)}>{k.last_used_at ? ago(k.last_used_at) : "never"}</td>
                                <td class="{td} py-1.5 text-xs text-zinc-400">{u ? Object.entries(u.byTool).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([t, n]) => `${t} ${n}`).join(" · ") : "—"}</td>
                            </tr>
                        {/each}
                    </tbody>
                </table>
            {/if}
        </section>
    </div>

    <section class="mt-6 {card} p-4" aria-labelledby="snippets-title">
        <div class="flex flex-wrap items-center gap-3">
            <h2 id="snippets-title" class="text-base font-semibold text-white">Call it from code</h2>
            <p class="text-sm text-zinc-500">Built from the workbench's current draft{draft?.name ? ` (${draft.name})` : ""}.</p>
            <div class="ml-auto flex flex-wrap items-center gap-2">
                <label class="text-xs text-zinc-500" for="snippet-tool">Tool</label>
                <select id="snippet-tool" bind:value={tool} class="{selectClass} w-auto font-mono text-xs">{#each Object.keys(catalog.tools ?? { check: 1 }) as t}<option value={t}>{t}</option>{/each}</select>
                {#if keys.length}
                    <label class="text-xs text-zinc-500" for="snippet-key">Key</label>
                    <select id="snippet-key" bind:value={chosen} class="{selectClass} w-auto font-mono text-xs"><option value="">placeholder</option>{#each keys.filter((k) => !k.revoked) as k}<option value={k.id}>{k.key_prefix}… {k.label}</option>{/each}</select>
                {/if}
            </div>
        </div>
        <p class="mt-1 text-xs text-zinc-500">Keys are never stored in full, so the snippet shows the prefix of the key you pick; paste the rest from where you saved it.</p>
        <div class="mt-3"><Snippets {tool} {body} keyPlaceholder={placeholder} /></div>
    </section>
</div>
