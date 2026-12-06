<script>
    // Environments: the catalog (/v1/environments) joined with live worker
    // counts (/v1/status.environments). Honest about cold starts.
    import { onMount } from "svelte";
    import { getJSON } from "../../lib/engine.js";
    import { catalog, loadCatalog, prefs, savePrefs, toast } from "../lib/stores.svelte.js";
    import { href, navigate } from "../lib/router.js";
    import { copyText } from "../lib/format.js";
    import { btn, primary, small, badge, card, focus } from "../lib/styles.js";
    import { describeEnvironment, mathlibLabel, mathlibUrl, libraryName, libraryUrl, leanLabel, recorded, packages, excludedModules, excludedCount } from "../lib/environment.js";

    let status = $state(null);
    let full = $state(null); // /v1/catalog: every environment, with `available` and `validated`
    let error = $state("");
    let lastPoll = 0;

    async function refresh() {
        const poll = ++lastPoll;
        try {
            const next = await getJSON("/v1/status");
            if (poll === lastPoll) { status = next; error = ""; }
        } catch (e) {
            if (poll === lastPoll) { status = null; error = e.message || String(e); }
        }
    }
    onMount(() => {
        loadCatalog();
        refresh();
        getJSON("/v1/catalog").then((list) => (full = Array.isArray(list) ? list : null)).catch(() => (full = null));
        const timer = setInterval(refresh, 15000);
        return () => { clearInterval(timer); lastPoll++; };
    });

    // The full catalog when the gateway has it, else what /v1/environments lists (all available).
    const envs = $derived((full ?? (catalog.environments ?? []).map((e) => ({ ...e, available: true, validated: true }))).map((e) => ({ ...e, live: status?.environments?.[e.name] ?? null })));
    const availableCount = $derived(envs.filter((e) => e.available).length);

    function workerState(live) {
        if (!live) return { label: "unknown", tone: "zinc" };
        if (live.busy > 0 && live.warm === 0) return { label: `${live.busy} busy`, tone: "amber" };
        if (live.warm > 0) return { label: `${live.warm} warm${live.busy ? ` · ${live.busy} busy` : ""}`, tone: "emerald" };
        if (live.starting > 0) return { label: `${live.starting} starting`, tone: "sky" };
        return { label: "cold", tone: "zinc" };
    }
    let open = $state(new Set()); // cards whose package list is expanded
    function togglePackages(name) { const s = new Set(open); s.has(name) ? s.delete(name) : s.add(name); open = s; }
    function use(name) { prefs.environment = name; savePrefs(); navigate(href("workbench")); }
    async function copy(text) { toast((await copyText(text)) ? "Copied" : "Could not copy", { timeout: 1200 }); }
</script>

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6">
    <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
            <h1 class="text-lg font-semibold text-white">Environments</h1>
            <p class="mt-0.5 max-w-3xl text-sm leading-6 text-zinc-500">Every request names an environment: a Lean toolchain with a prebuilt library, loaded into a sandboxed worker. Every environment includes Mathlib at the revision shown on its card; libraries pin their own Mathlib, which may lag the newest release. <strong class="font-medium text-zinc-300">Warm</strong> workers answer in about a second plus Lean's own time. When none is warm, the first request starts one, and loading Mathlib takes a minute or two; the gateway then keeps a worker ready for the next request.</p>
        </div>
        <span class="text-xs text-zinc-500">{status ? `live · refreshed every 15 s` : error ? "status unavailable" : "loading status…"}</span>
    </div>

    {#if catalog.error}
        <p class="mt-4 rounded-md border border-rose-400/30 bg-rose-400/[0.06] p-3 text-sm text-rose-200" role="alert">The engine isn't reachable: {catalog.error}</p>
    {:else if !catalog.environments}
        <div class="mt-5 grid gap-3 md:grid-cols-2 xl:grid-cols-3">{#each [1, 2, 3] as _}<div class="wb-skeleton h-44"></div>{/each}</div>
    {:else}
        <ul class="mt-5 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {#each envs as e (e.name)}
                {@const s = e.available ? workerState(e.live) : { label: "not resident", tone: "zinc" }}
                <li class="{card} flex flex-col p-4 {prefs.environment === e.name ? 'ring-1 ring-sky-400/40' : ''} {e.available ? '' : 'opacity-70'}">
                    <div class="flex items-start justify-between gap-2">
                        <h2 class="font-mono text-base font-semibold {e.available ? 'text-white' : 'text-zinc-400'}">{e.name}</h2>
                        <span class={badge(s.tone)}>{s.label}</span>
                    </div>
                    <p class="mt-1 text-sm text-zinc-400">{e.description}</p>
                    <a href={href("doc", { slug: `environments/${e.name}` })} class="mt-1 text-xs text-sky-300 underline">Version guide and Docker image</a>
                    <p class="mt-2 font-mono text-xs text-zinc-300" title={describeEnvironment(e)}>{describeEnvironment(e)}</p>
                    <!-- Contents: what the image was recorded to contain -->
                    <section class="mt-3 rounded-md border border-white/10 bg-zinc-950/40 p-2.5" aria-label="Contents of {e.name}">
                        <h3 class="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Contents</h3>
                        {#if !recorded(e)}
                            <p class="mt-1 text-xs text-zinc-500">Contents are recorded after the first build. Catalog toolchain: <span class="font-mono text-zinc-300">{e.lean_toolchain}</span>.</p>
                        {:else}
                            <dl class="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                                <dt class="text-zinc-500">Lean</dt><dd class="font-mono text-zinc-200">{leanLabel(e)}{#if e.lean_toolchain && !e.lean_toolchain.endsWith(leanLabel(e))} <span class="text-zinc-500">(catalog: {e.lean_toolchain})</span>{/if}</dd>
                                <dt class="text-zinc-500">Mathlib</dt>
                                <dd class="flex min-w-0 items-center gap-1.5 font-mono text-zinc-200">
                                    <a href={mathlibUrl(e)} target="_blank" rel="noreferrer" class="truncate hover:text-sky-300 hover:underline" title={e.mathlib?.rev}>{mathlibLabel(e)}</a>
                                    {#if e.mathlib?.rev}<button type="button" onclick={() => copy(e.mathlib.rev)} class="{small} h-5 px-1 text-[10px]" title="Copy the full Mathlib commit">copy sha</button>{/if}
                                </dd>
                                {#if e.repo_url}
                                    <dt class="text-zinc-500">{libraryName(e)}</dt>
                                    <dd class="min-w-0 truncate font-mono text-zinc-200"><a href={libraryUrl(e)} target="_blank" rel="noreferrer" class="hover:text-sky-300 hover:underline" title={e.revision}>@ {(e.revision ?? "").slice(0, 7) || "HEAD"}</a>{#if e.subdir} <span class="text-zinc-500">/{e.subdir}</span>{/if}</dd>
                                {/if}
                            </dl>
                            {#if excludedModules(e).length}
                                <details class="mt-2 text-xs">
                                    <summary class="cursor-pointer text-amber-300/90 hover:text-amber-200 {focus}">{excludedCount(e)} of the library's modules are not in the default header</summary>
                                    <p class="mt-1 text-zinc-400">Each defines a name that Mathlib also defines, so it cannot be imported together with <span class="font-mono">import Mathlib</span>. Modules importing them are left out too.</p>
                                    <ul class="mt-1 space-y-1 font-mono text-[11px]">
                                        {#each excludedModules(e) as x (x.module)}
                                            <li><span class="text-zinc-200">{x.module}</span> <span class="text-zinc-500">· {x.declaration} is in {x.conflicts_with}</span>{#if x.dependents?.length}<span class="text-zinc-500">{" · with "}{x.dependents.length} dependent{x.dependents.length === 1 ? "" : "s"}: {x.dependents.join(", ")}</span>{/if}</li>
                                        {/each}
                                    </ul>
                                </details>
                            {/if}
                            {#if packages(e).length}
                                <button type="button" onclick={() => togglePackages(e.name)} aria-expanded={open.has(e.name)} class="mt-2 text-xs text-zinc-400 hover:text-white {focus}">{open.has(e.name) ? "▾" : "▸"} All packages ({packages(e).length})</button>
                                {#if open.has(e.name)}
                                    <ul class="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 font-mono text-[11px]">
                                        {#each packages(e) as d (d.name)}<li class="contents"><span class="text-zinc-300">{d.name.replace(/[«»]/g, "")}</span><span class="truncate text-zinc-500" title={d.rev}>{d.input_rev && !/^[0-9a-f]{12,}$/i.test(d.input_rev) ? d.input_rev : ""} {d.rev?.slice(0, 7)}</span></li>{/each}
                                    </ul>
                                {/if}
                            {/if}
                        {/if}
                    </section>
                    <dl class="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                        {#if e.repo_url}<dt class="text-zinc-500">repository</dt><dd class="truncate font-mono text-zinc-200"><a href={e.repo_url} target="_blank" rel="noreferrer" class="hover:text-sky-300 hover:underline">{e.repo_url.replace(/^https?:\/\/(www\.)?/, "")}</a></dd>{/if}
                        {#if e.live}
                            <dt class="text-zinc-500">workers</dt><dd class="font-mono text-zinc-200">{e.live.warm} warm · {e.live.busy} busy · {e.live.starting} starting{#if e.live.queued} · {e.live.queued} queued{/if}</dd>
                        {/if}
                    </dl>
                    <div class="mt-3">
                        <p class="flex items-center justify-between text-[11px] text-zinc-500">default header (substituted when <span class="font-mono">ignore_imports</span> is on)<button type="button" onclick={() => copy(e.imports)} class={small}>Copy</button></p>
                        <pre class="mt-1 rounded-md bg-zinc-950/80 px-2.5 py-1.5 font-mono text-xs text-zinc-200 ring-1 ring-white/5">{e.imports}</pre>
                    </div>
                    <p class="mt-3 text-xs text-zinc-500">
                        {#if !e.available}Not resident on this server right now. {#if e.validated} Built and tested here; rebuilt on request (<a href={href("doc", { slug: "setup/configuration" })} class="text-sky-300 underline">how environments are built</a>).{:else} Not yet built on this host.{/if}
                        {:else if !e.live}Worker state unknown.{:else if e.live.warm > 0}Ready: your request starts at once.{:else if e.live.starting > 0}A worker is loading its imports now; a request will wait for it.{:else if e.live.busy > 0}All workers are busy. New requests wait for an available worker.{:else}Cold: the first request starts a worker and waits while it loads Mathlib (typically 1–3 minutes). Later requests reuse the warm pool.{/if}
                    </p>
                    <div class="mt-3 flex items-center gap-2">
                        {#if e.available}
                            <button type="button" onclick={() => use(e.name)} class={prefs.environment === e.name ? btn : primary}>{prefs.environment === e.name ? "Current · open workbench" : "Use in workbench"}</button>
                        {:else}
                            <span class={badge(e.validated ? "sky" : "zinc")}>{e.validated ? "validated here" : "never built here"}</span>
                        {/if}
                    </div>
                </li>
            {/each}
        </ul>
        <p class="mt-5 text-xs text-zinc-500">{availableCount} of {envs.length} catalog environments are resident on this server; the others are greyed out and can be rebuilt on request. How images are built and how to run your own copy are in the <a href={href("doc", { slug: "setup/configuration" })} class="text-sky-300 underline">configuration docs</a>.</p>
    {/if}
</div>
