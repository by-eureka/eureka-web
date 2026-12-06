<script>
    // Runs: every request the gateway recorded for this account (web and API
    // keys), a dense table with filters, keyset pagination, live inserts and
    // bulk actions. Row click opens /app/runs/<id>.
    import { untrack } from "svelte";
    import EmptyState from "../components/EmptyState.svelte";
    import EnvName from "../components/EnvName.svelte";
    import { auth } from "../lib/stores.svelte.js";
    import { toast } from "../lib/stores.svelte.js";
    import { listRuns, matchingRun, allRuns, deleteRuns, clearRuns, runFacets, subscribeRuns, PAGE } from "../data/runs.js";
    import { db } from "../../lib/supabase.js";
    import { href, navigate } from "../lib/router.js";
    import { ms, when, ago, outcome, download, toCSV } from "../lib/format.js";
    import { btn, danger, input as inputClass, select as selectClass, checkbox, badge, th, td, small, focus } from "../lib/styles.js";

    let rows = $state(null); // null while loading the first page
    let error = $state("");
    let more = $state(true);
    let loadingMore = $state(false);
    const emptyFilters = { tool: "", environment: "", outcome: "", source: "", from: "", to: "", q: "" };
    let filters = $state({ ...emptyFilters });
    let facets = $state({ tools: [], environments: [] });
    let keys = $state(new Map()); // key_id -> label/prefix
    let selected = $state(new Set());
    let focusIndex = $state(-1);
    let accountVersion = 0, queryVersion = 0;
    let cursor = null, incoming = [], removed = new Set();
    let searchTimer;

    const user = $derived(auth.session?.user ?? null);
    const accountId = $derived(user?.id);
    const active = $derived(Object.entries(filters).filter(([, v]) => v).length);

    async function load(reset = true) {
        if (!accountId) return;
        if (reset) {
            queryVersion++;
            cursor = null;
            incoming = [];
            rows = null;
            selected = new Set();
            focusIndex = -1;
        }
        loadingMore = !reset;
        const version = queryVersion;
        try {
            const page = await listRuns({ ...filters }, cursor);
            if (version !== queryVersion) return;
            const earlier = rows ?? incoming;
            const shown = new Set(earlier.map(r => r.id));
            rows = [...earlier, ...page.filter(r => !shown.has(r.id) && !removed.has(r.id))];
            incoming = [];
            cursor = page.at(-1);
            more = page.length === PAGE;
            error = "";
        } catch (e) {
            if (version === queryVersion) { error = e.message || String(e); rows ??= incoming; }
        } finally { if (version === queryVersion) loadingMore = false; }
    }

    async function inserted(row, account) {
        if (account !== accountVersion) return;
        const version = queryVersion;
        if (active) {
            try { row = await matchingRun(row.id, { ...filters }); }
            catch (e) { if (version === queryVersion) error = e.message || String(e); return; }
        }
        if (!row || version !== queryVersion || removed.has(row.id)) return;
        const visible = rows ?? incoming;
        if (visible.some(r => r.id === row.id)) return;
        if (rows === null) incoming.unshift(row);
        else rows = [row, ...rows];
    }

    function sourceLabel(row) {
        if (row.source === "web") return "web";
        if (row.source === "admin") return "admin";
        const k = keys.get(row.key_id);
        return k ? (k.label || `${k.key_prefix}…`) : "key";
    }

    function toggle(id) { const s = new Set(selected); s.has(id) ? s.delete(id) : s.add(id); selected = s; }
    function toggleAll() { selected = selected.size === rows.length ? new Set() : new Set(rows.map((r) => r.id)); }

    async function removeSelected() {
        if (!selected.size || !confirm(`Delete ${selected.size} run${selected.size === 1 ? "" : "s"} from your history?`)) return;
        const confirmed = new Set(selected), account = accountVersion;
        try {
            await deleteRuns([...confirmed]);
            if (account !== accountVersion) return;
            for (const id of confirmed) removed.add(id);
            if (rows) rows = rows.filter(r => !confirmed.has(r.id));
            incoming = incoming.filter(r => !confirmed.has(r.id));
            selected = new Set([...selected].filter(id => !confirmed.has(id)));
            focusIndex = -1;
            toast("Deleted", { tone: "emerald", timeout: 1500 });
        } catch (e) { if (account === accountVersion) toast(e.message, { tone: "rose" }); }
    }
    async function clearAll() {
        if (!confirm("Delete your whole run history? This cannot be undone.")) return;
        const account = accountVersion;
        try {
            await clearRuns(accountId);
            if (account !== accountVersion) return;
            await load();
            if (account === accountVersion) toast("History cleared", { tone: "emerald" });
        } catch (e) { if (account === accountVersion) toast(e.message, { tone: "rose" }); }
    }
    async function exportRuns(format) {
        const account = accountVersion;
        try {
            const all = await allRuns({ ...filters }, 5000, format === "json");
            if (account !== accountVersion) return;
            const stamp = new Date().toISOString().slice(0, 10);
            if (format === "json") download(`eureka-runs-${stamp}.json`, JSON.stringify(all, null, 2), "application/json");
            else download(`eureka-runs-${stamp}.csv`, toCSV(all.map((r) => ({ ...r, source: sourceLabel(r), outcome: outcome(r).label })), ["id", "created_at", "tool", "environment", "outcome", "status", "error_type", "okay", "duration_ms", "queue_ms", "source", "request_id"]), "text/csv");
            toast(`Exported ${all.length} runs`, { tone: "emerald" });
        } catch (e) { if (account === accountVersion) toast(e.message, { tone: "rose" }); }
    }

    function onSearch() { clearTimeout(searchTimer); searchTimer = setTimeout(() => load(), 350); }
    function keydown(event) {
        if (!rows?.length || /^(INPUT|SELECT|TEXTAREA)$/.test(event.target.tagName)) return;
        if (event.key === "j" || event.key === "ArrowDown") { event.preventDefault(); focusIndex = Math.min(rows.length - 1, focusIndex + 1); focusRow(); }
        else if (event.key === "k" || event.key === "ArrowUp") { event.preventDefault(); focusIndex = Math.max(0, focusIndex - 1); focusRow(); }
        else if (event.key === "Enter" && focusIndex >= 0) navigate(href("run", { id: rows[focusIndex].id }));
        else if (event.key === "x" && focusIndex >= 0) toggle(rows[focusIndex].id);
    }
    function focusRow() { document.getElementById(`run-row-${focusIndex}`)?.focus(); }

    $effect(() => {
        const id = accountId, account = ++accountVersion;
        filters = { ...emptyFilters };
        rows = null;
        error = "";
        keys = new Map();
        facets = { tools: [], environments: [] };
        selected = new Set();
        removed = new Set();
        if (!id) return;
        untrack(() => load());
        db.from("engine_api_keys").select("id, key_prefix, label").then(({ data }) => {
            if (account === accountVersion) keys = new Map((data ?? []).map(k => [k.id, k]));
        });
        runFacets().then(f => { if (account === accountVersion) facets = f; });
        const unsubscribe = subscribeRuns(id, row => inserted(row, account));
        return () => { accountVersion++; queryVersion++; unsubscribe(); clearTimeout(searchTimer); };
    });
</script>

<svelte:window onkeydown={keydown} />

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6">
    <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
            <h1 class="text-lg font-semibold text-white">Runs</h1>
            <p class="mt-0.5 text-sm text-zinc-500">Every request made from the workbench or with your API keys. New runs appear as they happen.</p>
        </div>
        {#if user}
            <div class="flex flex-wrap items-center gap-2">
                <button type="button" onclick={() => exportRuns("csv")} class={btn} disabled={!rows?.length}>Export CSV</button>
                <button type="button" onclick={() => exportRuns("json")} class={btn} disabled={!rows?.length}>Export JSON</button>
                {#if selected.size}<button type="button" onclick={removeSelected} class={danger}>Delete {selected.size}</button>{/if}
                <button type="button" onclick={clearAll} class="{danger} border-transparent" disabled={!rows?.length}>Clear history</button>
            </div>
        {/if}
    </div>

    {#if auth.session === undefined}
        <div class="mt-6 space-y-2">{#each [1, 2, 3, 4, 5] as _}<div class="wb-skeleton h-9"></div>{/each}</div>
    {:else if !user}
        <div class="mt-8"><EmptyState title="Your runs live with your account" body="Signed in, every check, verification and transformation you run here or with an API key is kept, with its request and response, so you can come back to it, re-run it or export it." signIn /></div>
    {:else}
        <!-- Filters -->
        <form class="mt-4 grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-8" onsubmit={(e) => { e.preventDefault(); load(); }} aria-label="Filters">
            <label class="xl:col-span-2"><span class="sr-only">Search request content</span><input type="search" bind:value={filters.q} oninput={onSearch} placeholder="Search in content…" class={inputClass} /></label>
            <label><span class="sr-only">Tool</span><select bind:value={filters.tool} onchange={() => load()} class="{selectClass} font-mono text-xs"><option value="">All tools</option>{#each facets.tools as t}<option value={t}>{t}</option>{/each}</select></label>
            <label><span class="sr-only">Environment</span><select bind:value={filters.environment} onchange={() => load()} class="{selectClass} font-mono text-xs"><option value="">All environments</option>{#each facets.environments as e}<option value={e}>{e}</option>{/each}</select></label>
            <label><span class="sr-only">Outcome</span><select bind:value={filters.outcome} onchange={() => load()} class={selectClass}><option value="">Any outcome</option><option value="okay">✓ okay</option><option value="not_okay">✗ not okay</option><option value="user_error">user error</option><option value="internal_error">internal error</option><option value="error">error</option><option value="timeout">timeout</option></select></label>
            <label><span class="sr-only">Source</span><select bind:value={filters.source} onchange={() => load()} class={selectClass}><option value="">Web and keys</option><option value="web">web</option><option value="api_key">API key</option></select></label>
            <label><span class="sr-only">From date</span><input type="date" bind:value={filters.from} onchange={() => load()} class={inputClass} /></label>
            <label><span class="sr-only">To date</span><input type="date" bind:value={filters.to} onchange={() => load()} class={inputClass} /></label>
        </form>
        {#if active}<button type="button" onclick={() => { filters = { ...emptyFilters }; load(); }} class="mt-2 {small}">Clear {active} filter{active === 1 ? "" : "s"}</button>{/if}

        {#if error}<p class="mt-4 rounded-md border border-rose-400/30 bg-rose-400/[0.06] p-3 text-sm text-rose-200" role="alert">{error}</p>{/if}

        {#if rows === null}
            <div class="mt-4 space-y-1.5">{#each [1, 2, 3, 4, 5, 6] as _}<div class="wb-skeleton h-9"></div>{/each}</div>
        {:else if !rows.length}
            <div class="mt-6">
                <EmptyState title={active ? "No runs match these filters" : "No runs yet"} body={active ? "Loosen the filters or clear them." : "Run check on a file in the workbench, or call the API with one of your keys, and the request lands here with its full response."}>
                    <a href={href("workbench")} class={btn}>Open the workbench</a>
                </EmptyState>
            </div>
        {:else}
            <div class="mt-4 overflow-x-auto rounded-lg border border-white/10">
                <table class="w-full min-w-[56rem] text-sm">
                    <thead class="bg-white/[0.03]">
                        <tr>
                            <th class="w-8 px-3 py-2"><input type="checkbox" class={checkbox} checked={selected.size === rows.length && rows.length > 0} onchange={toggleAll} aria-label="Select all" /></th>
                            <th class={th}>When</th><th class={th}>Tool</th><th class={th}>Environment</th><th class={th}>Outcome</th><th class="{th} text-right">Duration</th><th class={th}>Source</th><th class={th}><span class="sr-only">Open</span></th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-white/5">
                        {#each rows as row, i (row.id)}
                            {@const o = outcome(row)}
                            <tr id="run-row-{i}" tabindex="-1" class="wb-row-link cursor-pointer hover:bg-white/[0.04] {focusIndex === i ? 'bg-white/[0.05]' : ''}" onclick={(e) => { if (e.target.closest("input, a, button")) return; navigate(href("run", { id: row.id })); }} onfocus={() => (focusIndex = i)}>
                                <td class="px-3 py-1.5"><input type="checkbox" class={checkbox} checked={selected.has(row.id)} onchange={() => toggle(row.id)} aria-label="Select run" /></td>
                                <td class="{td} py-1.5 whitespace-nowrap text-zinc-400" title={when(row.created_at)}>{ago(row.created_at)}</td>
                                <td class="{td} py-1.5 font-mono text-zinc-100">{row.tool}</td>
                                <td class="{td} py-1.5 text-xs text-zinc-400"><EnvName name={row.environment} /></td>
                                <td class="{td} py-1.5"><span class={badge(o.tone)}><span aria-hidden="true">{o.glyph}</span> {o.label}</span>{#if row.truncated}<span class="ml-1 text-[10px] text-zinc-500" title="Request or response was cut down for storage">trunc.</span>{/if}</td>
                                <td class="{td} py-1.5 text-right font-mono text-xs whitespace-nowrap">{ms(row.duration_ms)}{#if row.queue_ms > 500}<span class="text-zinc-600"> +{ms(row.queue_ms)} q</span>{/if}</td>
                                <td class="{td} py-1.5 text-xs"><span class={badge(row.source === "web" ? "zinc" : "sky")}>{sourceLabel(row)}</span></td>
                                <td class="{td} py-1.5 text-right"><a href={href("run", { id: row.id })} class="text-xs text-zinc-500 hover:text-white {focus}">Open →</a></td>
                            </tr>
                        {/each}
                    </tbody>
                </table>
            </div>
            <div class="mt-3 flex items-center justify-between text-xs text-zinc-500">
                <span>{rows.length} shown{selected.size ? ` · ${selected.size} selected` : ""} · <kbd class="rounded border border-white/15 px-1 font-mono">j</kbd>/<kbd class="rounded border border-white/15 px-1 font-mono">k</kbd> move, <kbd class="rounded border border-white/15 px-1 font-mono">x</kbd> select, <kbd class="rounded border border-white/15 px-1 font-mono">↵</kbd> open</span>
                {#if more}<button type="button" onclick={() => load(false)} disabled={loadingMore} class={btn}>{loadingMore ? "Loading…" : `Load ${PAGE} more`}</button>{/if}
            </div>
        {/if}
    {/if}
</div>
