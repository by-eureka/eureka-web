<script>
    // Status: /v1/status rendered and refreshed every 15 s: health, uptime,
    // queue, capacity, workers per environment, request totals by tool, cache.
    import { onMount } from "svelte";
    import { getJSON } from "../../lib/engine.js";
    import { getProverStatus, watchProverStatus, proverState } from "../data/prover.js";
    import { ago, ms, percent } from "../lib/format.js";
    import { card, badge, th, td, link } from "../lib/styles.js";
    import { href } from "../lib/router.js";

    let status = $state(null);
    let prover = $state(null);
    let now = $state(Date.now());
    const proverView = $derived(proverState(prover, now));
    let lastPoll = 0, lastProverRead = 0;
    async function loadProver() {
        const read = ++lastProverRead;
        try {
            const next = await getProverStatus();
            if (read === lastProverRead) prover = next;
        } catch { /* The last successful heartbeat still ages out. */ }
    }
    let error = $state("");
    let fetchedAt = $state(null);
    let timer;

    async function refresh() {
        now = Date.now();
        const poll = ++lastPoll;
        try {
            const next = await getJSON("/v1/status");
            if (poll === lastPoll) { status = next; error = ""; fetchedAt = new Date(); }
        } catch (e) {
            if (poll === lastPoll) error = e.message || String(e);
        }
    }
    // Coming back from connecting the operator's TACC account for the proof pods (tapis_auth.py).
    let podsNotice = $state(null);
    onMount(() => {
        const params = new URLSearchParams(location.hash.slice(1));
        if (params.get("pods") === "connected") podsNotice = { tone: "emerald", text: "TACC account connected. The prover starts a pod per proof agent as soon as its next check passes (within a minute)." };
        else if (params.get("pods_error")) podsNotice = { tone: "rose", text: params.get("pods_error") };
        if (podsNotice) history.replaceState(null, "", location.pathname + location.search);
    });
    onMount(() => { refresh(); loadProver(); const unwatch = watchProverStatus(loadProver); timer = setInterval(refresh, 15000); return () => { clearInterval(timer); unwatch(); lastPoll++; lastProverRead++; }; });

    function uptime(iso) {
        if (!iso) return "";
        const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
        const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
        return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
    }
    const tools = $derived(Object.entries(status?.stats?.by_tool ?? {}).sort((a, b) => b[1].total_requests - a[1].total_requests));
    const maxTool = $derived(Math.max(1, ...tools.map(([, t]) => t.total_requests)));
    const envs = $derived(Object.entries(status?.environments ?? {}).filter(([, e]) => e.image_present || e.warm || e.busy || e.starting || e.queued));
    const healthy = $derived(status?.status === "healthy");
</script>

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6">
    <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
            <h1 class="text-lg font-semibold text-white">Status</h1>
            <p class="mt-0.5 text-sm text-zinc-500">The gateway's own view of itself (<code class="font-mono text-zinc-400">/v1/status</code>), refreshed every 15 seconds.</p>
        </div>
        {#if fetchedAt}<span class="text-xs text-zinc-500" aria-live="polite">updated {fetchedAt.toLocaleTimeString()}</span>{/if}
    </div>

    {#if podsNotice}
        <p class="mt-4 rounded-md border p-3 text-sm {podsNotice.tone === 'rose' ? 'border-rose-400/25 bg-rose-400/[0.05] text-rose-200' : 'border-emerald-400/25 bg-emerald-400/[0.05] text-emerald-200'}" role="status">{podsNotice.text}</p>
    {/if}
    {#if prover}
        <section class="{card} mt-5 p-4" aria-label="Eureka prover">
            <h2 class="flex flex-wrap items-baseline gap-x-3 text-sm font-semibold text-white">Eureka prover <span class={badge(proverView.kind === "online" || proverView.kind === "own" ? "emerald" : proverView.kind === "offline" ? "amber" : proverView.kind === "unknown" ? "zinc" : "rose")}>{proverView.label}</span></h2>
            <dl class="mt-2 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
                <div><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Model credentials</dt><dd class="text-zinc-200">{proverView.credentials ?? "each account's own model"}</dd><dd class="text-xs text-zinc-500">{prover.serving_detail || prover.detail}</dd><dd class="mt-1 text-xs"><a href={href("prove") + "?model"} class={link}>Choose your model</a></dd></div>
                <div><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Sandboxes</dt><dd class={proverView.fallback ? "text-amber-200" : "text-zinc-200"}>{proverView.sandboxes || "unavailable"}</dd><dd class="text-xs text-zinc-500">{prover.pool_detail}</dd>{#if prover.pool !== "tapis"}<dd class="mt-1 text-xs"><a href="/auth/tapis/login?for=pods" class="text-sky-300 hover:underline" title="For the operator: sign in at TACC so each proof agent gets its own TACC pod">Operator: connect the TACC account for pods</a></dd>{/if}</div>
                <div><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Harness</dt><dd class="text-zinc-200">{prover.harness || "–"}</dd><dd class="text-xs text-zinc-500">{prover.lean}{#if prover.lean} with the matching Mathlib{/if}</dd></div>
                <div><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">VISTA deployment</dt><dd class={prover.vista_online ? "text-zinc-200" : "text-zinc-400"}>{prover.vista_online ? "online" : "offline"}</dd><dd class="truncate text-xs text-zinc-500" title={prover.detail}>{prover.vista_online ? "serving at TACC" : prover.detail}</dd></div>
            </dl>
        </section>
    {/if}
    {#if error && !status}
        <div class="mt-6 rounded-lg border border-rose-400/30 bg-rose-400/[0.06] p-4" role="alert"><h2 class="text-sm font-semibold text-rose-200">The engine isn't reachable</h2><p class="mt-1 text-sm text-rose-200/90">{error}</p></div>
    {:else if !status}
        <div class="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{#each [1, 2, 3, 4] as _}<div class="wb-skeleton h-20"></div>{/each}</div>
    {:else}
        {#if error}<p class="mt-3 text-xs text-amber-300">Last refresh failed ({error}); showing the previous numbers.</p>{/if}
        <dl class="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <div class="{card} p-4" aria-label="Prover"><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Prover</dt><dd class="mt-1 flex items-center gap-2 text-lg font-semibold text-white"><span class="size-2.5 rounded-full {proverView.kind === 'online' || proverView.kind === 'own' ? 'bg-emerald-400' : proverView.kind === 'offline' ? 'bg-amber-400' : proverView.kind === 'down' || proverView.kind === 'pool' ? 'bg-rose-400' : 'bg-zinc-500'}" aria-hidden="true"></span>{proverView.label}</dd><dd class="text-xs text-zinc-500" title={proverView.detail}>{prover?.checked_at ? `checked ${ago(prover.checked_at)}` : "not reported"}{#if proverView.kind === "own"} · jobs run on each account's own model{/if}</dd></div>
            <div class="{card} p-4"><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Health</dt><dd class="mt-1 flex items-center gap-2 text-lg font-semibold text-white"><span class="size-2.5 rounded-full {healthy ? 'bg-emerald-400' : 'bg-rose-400'}" aria-hidden="true"></span>{status.status}</dd><dd class="text-xs text-zinc-500">up {uptime(status.up_since)}</dd></div>
            <div class="{card} p-4"><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Queue</dt><dd class="mt-1 text-lg font-semibold text-white">{status.queue?.current_size ?? 0} waiting</dd><dd class="text-xs text-zinc-500">{status.queue?.total_active ?? 0} active · avg wait {ms(status.queue?.avg_wait_time_ms)}</dd></div>
            <div class="{card} p-4"><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Capacity</dt><dd class="mt-1 text-lg font-semibold text-white">{status.capacity?.healthy_available ?? 0} <span class="text-sm font-normal text-zinc-500">/ {status.capacity?.total_capacity ?? 0} slots free</span></dd><dd class="text-xs text-zinc-500">{status.capacity?.healthy_in_flight ?? 0} in flight</dd></div>
            <div class="{card} p-4"><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Cache</dt><dd class="mt-1 text-lg font-semibold text-white">{status.cache?.hit_rate_percent ?? 0}% <span class="text-sm font-normal text-zinc-500">hit rate</span></dd><dd class="text-xs text-zinc-500">{status.cache?.size ?? 0} responses · {status.cache?.hits ?? 0} hits</dd></div>
        </dl>

        <div class="mt-5 grid gap-4 lg:grid-cols-2">
            <section class="{card} p-4" aria-label="Workers per environment">
                <h2 class="text-sm font-semibold text-white">Workers per environment</h2>
                <table class="mt-2 w-full text-sm">
                    <thead><tr><th class="{th} px-0">Environment</th><th class="{th} text-right">Warm</th><th class="{th} text-right">Busy</th><th class="{th} text-right">Starting</th><th class="{th} text-right">Queued</th></tr></thead>
                    <tbody class="divide-y divide-white/5">
                        {#each envs as [name, e] (name)}
                            <tr><td class="{td} px-0 py-1.5 font-mono text-zinc-100">{name}</td><td class="{td} py-1.5 text-right font-mono {e.warm ? 'text-emerald-300' : 'text-zinc-500'}">{e.warm}</td><td class="{td} py-1.5 text-right font-mono {e.busy ? 'text-amber-300' : 'text-zinc-500'}">{e.busy}</td><td class="{td} py-1.5 text-right font-mono {e.starting ? 'text-sky-300' : 'text-zinc-500'}">{e.starting}</td><td class="{td} py-1.5 text-right font-mono text-zinc-500">{e.queued}</td></tr>
                        {/each}
                    </tbody>
                </table>
                {#if status.executors}
                    <ul class="mt-3 space-y-1 text-xs text-zinc-500">
                        {#each Object.values(status.executors) as ex}<li><span class="font-mono text-zinc-300">{ex.name}</span> · {ex.backend} · {ex.in_flight}/{ex.capacity} in flight · <span class={badge(ex.healthy ? "emerald" : "rose")}>{ex.healthy ? "healthy" : "unhealthy"}</span></li>{/each}
                    </ul>
                {/if}
            </section>

            <section class="{card} p-4" aria-label="Requests by tool">
                <h2 class="flex items-baseline justify-between text-sm font-semibold text-white">Requests by tool <span class="text-xs font-normal text-zinc-500">{status.stats?.total_requests ?? 0} total · {status.stats?.failed_requests ?? 0} failed</span></h2>
                {#if !tools.length}<p class="mt-2 text-sm text-zinc-500">No requests recorded yet.</p>{/if}
                <ul class="mt-2 space-y-1.5">
                    {#each tools as [name, t] (name)}
                        <li class="grid grid-cols-[9rem_minmax(0,1fr)_auto] items-center gap-2 text-xs">
                            <span class="truncate font-mono text-zinc-200">{name}</span>
                            <div class="h-2 overflow-hidden rounded-full bg-white/5" role="img" aria-label="{t.total_requests} requests, {t.failed_requests} failed">
                                <div class="flex h-full" style="width:{percent(t.total_requests, maxTool)}%">
                                    <div class="h-full bg-sky-400/70" style="width:{percent(t.successful_requests, t.total_requests)}%"></div>
                                    <div class="h-full bg-rose-400/70" style="width:{percent(t.failed_requests, t.total_requests)}%"></div>
                                </div>
                            </div>
                            <span class="font-mono text-zinc-400">{t.total_requests}{#if t.okay_proof_count != null} <span class="text-emerald-300" title="verified proofs">✓{t.okay_proof_count}</span>{/if}</span>
                        </li>
                    {/each}
                </ul>
            </section>
        </div>
    {/if}
</div>
