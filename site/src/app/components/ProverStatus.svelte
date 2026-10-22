<script>
    // The prover's status bar: is VISTA answering, and is the user's own model key set up
    // (and funded) to take over when it is not. Live through prover_status.
    import { proverState, keyBudget, usd, FALLBACK_MODEL_LABEL } from "../data/prover.js";
    import { ago } from "../lib/format.js";
    import { focus, small } from "../lib/styles.js";

    let { status = null, modelKey = null, keyLoaded = false, now = Date.now(), onmanage } = $props();
    const state = $derived(proverState(status, now));
    const budget = $derived(keyBudget(modelKey));
    const TONE = { online: "bg-emerald-400", offline: "bg-amber-400", pool: "bg-rose-400", down: "bg-rose-400", unknown: "bg-zinc-500" };
    const KEY_TEXT = { zinc: "text-zinc-400", emerald: "text-emerald-300", amber: "text-amber-300", rose: "text-rose-300" };
    const KEY_DOT = { zinc: "bg-zinc-600", emerald: "bg-emerald-400", amber: "bg-amber-400", rose: "bg-rose-400" };
    const keyState = $derived.by(() => {
        if (!keyLoaded) return { tone: "zinc", text: "checking your key…" };
        if (!modelKey) return { tone: state.kind === "offline" ? "amber" : "zinc", text: "no key of your own" };
        if (budget.exhausted) return { tone: "rose", text: `your DeepSeek key: limit reached (${usd(budget.spent)} of ${usd(budget.limit)})` };
        return { tone: "emerald", text: `your DeepSeek key ·${modelKey.key_hint ? ` …${modelKey.key_hint} ·` : ""} ${usd(budget.spent)} of ${usd(budget.limit)} used · ${modelKey.use_when === "always" ? "always used" : "used when VISTA is offline"}` };
    });
    const failsafe = $derived(state.sandboxes === "local failsafe pool" ? " The Tapis sandbox pool is unreachable, so sandboxes run on this server for now (fewer jobs at once)." : "");
    const summary = $derived.by(() => {
        if (state.kind === "online") return modelKey?.use_when === "always" ? `Your jobs run on your DeepSeek key (${FALLBACK_MODEL_LABEL}); VISTA is available too.` : "Your jobs run on Eureka's VISTA deployment at no cost to you.";
        if (state.kind === "offline") {
            if (!keyLoaded) return "VISTA is not answering.";
            if (!modelKey) return `VISTA is not answering, so new jobs wait in the queue. Add your own DeepSeek key to keep proving with ${FALLBACK_MODEL_LABEL}.`;
            if (budget.exhausted) return "VISTA is not answering and your key's spend limit is reached, so your jobs wait. Raise the limit to continue.";
            return `VISTA is not answering, so your jobs run on your DeepSeek key (${FALLBACK_MODEL_LABEL}) until it is back.`;
        }
        if (state.kind === "pool") return `The Lean sandboxes the prover runs in are not reachable (${state.detail}); jobs wait in the queue until they are, whichever model they would use.`;
        if (state.kind === "down") return "The prover worker has not reported recently; jobs wait until it is back.";
        return "Waiting for the prover to report.";
    });
</script>

<div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-white/10 bg-white/[0.02] px-3 py-2 text-xs" role="status" aria-live="polite" aria-label="Prover status">
    <span class="inline-flex items-center gap-1.5 font-medium text-zinc-200">
        <span class="size-2 rounded-full {TONE[state.kind]}" aria-hidden="true"></span>{state.label}
        {#if state.kind === "online" && status?.vista_via === "litellm"}<span class="font-normal text-zinc-400" title="The deployment's own port is not answering; requests go through TACC's LiteLLM gateway with a Tapis token.">via TACC gateway</span>{/if}
        {#if status?.checked_at}<span class="font-normal text-zinc-500" title={state.detail}>checked {ago(status.checked_at, now)}</span>{/if}
    </span>
    {#if state.search}
        <span class="text-zinc-700" aria-hidden="true">·</span>
        <span class="inline-flex items-center gap-1.5 {state.search.on ? 'text-zinc-400' : 'text-amber-300'}" title={state.search.detail || ""}>
            <span class="size-2 rounded-full {state.search.on ? 'bg-emerald-400' : 'bg-amber-400'}" aria-hidden="true"></span>search tools {state.search.on ? "on" : "off"}
        </span>
    {/if}
    {#if state.sandboxes}
        <span class="text-zinc-700" aria-hidden="true">·</span>
        <span class="inline-flex items-center gap-1.5 {state.sandboxes === 'local failsafe pool' ? 'text-amber-300' : 'text-zinc-400'}" title={state.sandboxDetail || ""}>
            <span class="size-2 rounded-full {state.sandboxes === 'local failsafe pool' ? 'bg-amber-400' : 'bg-emerald-400'}" aria-hidden="true"></span>sandboxes: {state.sandboxes}
        </span>
    {/if}
    <span class="text-zinc-700" aria-hidden="true">·</span>
    <span class="inline-flex items-center gap-1.5 {KEY_TEXT[keyState.tone]}">
        <span class="size-2 rounded-full {KEY_DOT[keyState.tone]}" aria-hidden="true"></span>{keyState.text}
    </span>
    <button type="button" onclick={onmanage} class="{small} ml-auto h-6 border border-white/10">{modelKey ? "Manage key" : "Add your DeepSeek key"}</button>
    <p class="basis-full text-zinc-500">{summary}{failsafe}</p>
</div>
