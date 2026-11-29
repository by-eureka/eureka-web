<script>
    // The prover's status bar: whose model credentials jobs run on right now (the DeepSeek key
    // the service provides, the VISTA deployment, or the user's own key), where the sandboxes
    // run (a TACC pod per agent, or our server), and the harness version. Live through
    // prover_status.
    import { proverState, keyBudget, usd, FALLBACK_MODEL_LABEL, SERVICE_KEY } from "../data/prover.js";
    import { ago } from "../lib/format.js";
    import { small } from "../lib/styles.js";

    let { status = null, modelKey = null, keyLoaded = false, now = Date.now(), spend = null, onmanage } = $props();
    const state = $derived(proverState(status, now));
    const budget = $derived(keyBudget(modelKey));
    const TONE = { online: "bg-emerald-400", offline: "bg-amber-400", pool: "bg-rose-400", down: "bg-rose-400", unknown: "bg-zinc-500" };
    const KEY_TEXT = { zinc: "text-zinc-400", emerald: "text-emerald-300", amber: "text-amber-300", rose: "text-rose-300" };
    const KEY_DOT = { zinc: "bg-zinc-600", emerald: "bg-emerald-400", amber: "bg-amber-400", rose: "bg-rose-400" };
    // The allowance each account has on the service's key, and what this one has used of it.
    const credit = $derived(state.credit && spend != null ? { used: spend, limit: state.credit, out: spend >= state.credit } : null);
    const ownAlways = $derived(!!modelKey && modelKey.use_when === "always" && !budget?.exhausted);
    const keyState = $derived.by(() => {
        if (!keyLoaded) return { tone: "zinc", text: "checking your key…" };
        if (!modelKey) return { tone: state.kind === "offline" ? "amber" : "zinc", text: "no key of your own" };
        if (budget.exhausted) return { tone: "rose", text: `your DeepSeek key: limit reached (${usd(budget.spent)} of ${usd(budget.limit)})` };
        return { tone: "emerald", text: `your DeepSeek key ·${modelKey.key_hint ? ` …${modelKey.key_hint} ·` : ""} ${usd(budget.spent)} of ${usd(budget.limit)} used · ${modelKey.use_when === "always" ? "always used" : "used when Eureka's credentials are unavailable"}` };
    });
    const summary = $derived.by(() => {
        if (state.kind === "online") {
            if (ownAlways) return `Your jobs run on your own DeepSeek key (${FALLBACK_MODEL_LABEL}), as you chose.`;
            if (state.serving === SERVICE_KEY && credit?.out) return modelKey && !budget.exhausted ? `You have used the ${usd(credit.limit)} of model use Eureka provides per account, so your jobs now run on your own DeepSeek key.` : `You have used the ${usd(credit.limit)} of model use Eureka provides per account. Add a DeepSeek key of your own to keep going; new jobs wait until then.`;
            if (state.serving === SERVICE_KEY) return `Your jobs run on Eureka's DeepSeek key (${FALLBACK_MODEL_LABEL}) at no cost to you, while the VISTA nodes are away${credit ? `: each account has ${usd(credit.limit)} of model use, and you have used ${usd(credit.used)}` : ""}. Every workflow uses these credentials.`;
            return "Your jobs run on Eureka's VISTA deployment at no cost to you.";
        }
        if (state.kind === "offline") {
            if (!keyLoaded) return "No model is answering right now.";
            if (modelKey && !budget.exhausted) return `Eureka's own model credentials are unavailable (${state.detail}), so your jobs run on your DeepSeek key (${FALLBACK_MODEL_LABEL}).`;
            return `Eureka's model credentials are unavailable (${state.detail}); new jobs wait in the queue. A DeepSeek key of your own keeps them running.`;
        }
        if (state.kind === "pool") return `The sandboxes the agents work in cannot start (${state.detail}); jobs wait in the queue until they can.`;
        if (state.kind === "down") return "The prover worker has not reported recently; jobs wait until it is back.";
        return "Waiting for the prover to report.";
    });
    const sandboxNote = $derived(state.kind !== "pool" && state.fallback ? " Sandboxes run on our server for now (fewer jobs at once) until the TACC pods are connected." : "");
</script>

<div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-white/10 bg-white/[0.02] px-3 py-2 text-xs" role="status" aria-live="polite" aria-label="Prover status">
    <span class="inline-flex items-center gap-1.5 font-medium text-zinc-200">
        <span class="size-2 rounded-full {TONE[state.kind]}" aria-hidden="true"></span>{state.label}
        {#if status?.checked_at}<span class="font-normal text-zinc-500" title={state.detail}>checked {ago(status.checked_at, now)}</span>{/if}
    </span>
    {#if state.credentials}
        <span class="text-zinc-700" aria-hidden="true">·</span>
        <span class="inline-flex items-center gap-1.5 {ownAlways ? 'text-zinc-500' : 'text-emerald-300'}" title={state.detail || ""}>
            <span class="size-2 rounded-full {ownAlways ? 'bg-zinc-600' : 'bg-emerald-400'}" aria-hidden="true"></span>credentials: {state.credentials}
        </span>
    {/if}
    {#if credit && state.serving === SERVICE_KEY && !ownAlways}
        <span class="inline-flex items-center gap-1.5 {credit.out ? 'text-rose-300' : 'text-zinc-400'}" title="Estimated at DeepSeek's peak list price; the allowance is per account, in all">
            <span class="block h-1.5 w-16 overflow-hidden rounded bg-white/10"><span class="block h-full {credit.out ? 'bg-rose-400' : 'bg-emerald-400'}" style="width: {Math.min(100, Math.round((credit.used / credit.limit) * 100))}%"></span></span>{usd(credit.used)} of {usd(credit.limit)} used
        </span>
    {/if}
    {#if state.search && state.kind !== "down" && state.kind !== "unknown"}
        <span class="text-zinc-700" aria-hidden="true">·</span>
        <span class="inline-flex items-center gap-1.5 {state.search.on ? 'text-zinc-400' : 'text-amber-300'}" title={state.search.detail || ""}>
            <span class="size-2 rounded-full {state.search.on ? 'bg-emerald-400' : 'bg-amber-400'}" aria-hidden="true"></span>search tools {state.search.on ? "on" : "off"}
        </span>
    {/if}
    {#if state.sandboxes}
        <span class="text-zinc-700" aria-hidden="true">·</span>
        <span class="inline-flex items-center gap-1.5 {state.fallback ? 'text-amber-300' : 'text-zinc-400'}" title={state.sandboxDetail || ""}>
            <span class="size-2 rounded-full {state.fallback ? 'bg-amber-400' : 'bg-emerald-400'}" aria-hidden="true"></span>sandboxes: {state.sandboxes}
        </span>
    {/if}
    {#if state.runtime}
        <span class="text-zinc-700" aria-hidden="true">·</span>
        <span class="text-zinc-500" title="The harness version and the Lean toolchain jobs are checked against">{state.runtime}</span>
    {/if}
    <span class="text-zinc-700" aria-hidden="true">·</span>
    <span class="inline-flex items-center gap-1.5 {KEY_TEXT[keyState.tone]}">
        <span class="size-2 rounded-full {KEY_DOT[keyState.tone]}" aria-hidden="true"></span>{keyState.text}
    </span>
    <button type="button" onclick={onmanage} class="{small} ml-auto h-6 border border-white/10">{modelKey ? "Manage key" : "Use your own key"}</button>
    <p class="basis-full text-zinc-500">{summary}{sandboxNote}</p>
</div>
