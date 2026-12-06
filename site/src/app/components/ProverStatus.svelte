<script>
    // The prover's status bar: which model a job would run on right now (the account's own
    // gateway, model and key; or one the service provides, when it has one), where the
    // sandboxes run (a TACC pod per agent, or our server), and the harness version. Live through
    // prover_status.
    import { proverState, keyBudget, keyCheck, usd, hostOf, SERVICE_KEY } from "../data/prover.js";
    import { ago } from "../lib/format.js";
    import { small } from "../lib/styles.js";

    let { status = null, modelKey = null, keyLoaded = false, now = Date.now(), spend = null, onmanage } = $props();
    const state = $derived(proverState(status, now));
    const budget = $derived(keyBudget(modelKey));
    const check = $derived(keyCheck(modelKey));
    const TONE = { online: "bg-emerald-400", own: "bg-emerald-400", pool: "bg-rose-400", down: "bg-rose-400", unknown: "bg-zinc-500" };
    const KEY_TEXT = { zinc: "text-zinc-400", emerald: "text-emerald-300", amber: "text-amber-300", rose: "text-rose-300" };
    const KEY_DOT = { zinc: "bg-zinc-600", emerald: "bg-emerald-400", amber: "bg-amber-400", rose: "bg-rose-400" };
    // The allowance each account has on the model the service provides, and what this one has used.
    const credit = $derived(state.credit && spend != null ? { used: spend, limit: state.credit, out: spend >= state.credit } : null);
    const usable = $derived(!!modelKey && !budget?.exhausted && check?.state !== "failed");
    const ownAlways = $derived(usable && modelKey.use_when === "always");
    const mine = $derived(modelKey ? `${modelKey.model} through ${hostOf(modelKey.base_url)}` : "");
    const keyState = $derived.by(() => {
        if (!keyLoaded) return { tone: "zinc", text: "checking your model…" };
        if (!modelKey) return { tone: state.kind === "own" ? "amber" : "zinc", text: "no model of your own" };
        if (check.state === "failed") return { tone: "rose", text: `your model does not work: ${check.text}` };
        if (budget.exhausted) return { tone: "rose", text: `your model: limit reached (${usd(budget.spent)} of ${usd(budget.limit)})` };
        return { tone: check.state === "ok" ? "emerald" : "zinc", text: `your model: ${mine} · ${usd(budget.spent)} of ${usd(budget.limit)} used${check.state === "checking" ? " · being checked" : ""}` };
    });
    const summary = $derived.by(() => {
        if (state.kind === "online") {
            if (ownAlways) return `Your jobs run on your own model (${mine}), as you chose.`;
            if (state.serving === SERVICE_KEY && credit?.out) {
                if (status.vista_online) return "Your shared allowance is used. Your jobs now run on Eureka's VISTA deployment at TACC.";
                return usable ? `You have used the ${usd(credit.limit)} of model use Eureka provides per account, so your jobs now run on your own model (${mine}).` : `You have used the ${usd(credit.limit)} of model use Eureka provides per account. Choose a model of your own to keep going; new jobs wait until then.`;
            }
            if (state.serving === SERVICE_KEY) return `Your jobs run on a model Eureka provides at no cost to you${credit ? `: each account has ${usd(credit.limit)} of model use, and you have used ${usd(credit.used)}` : ""}. You can choose your own model instead.`;
            return "Your jobs run on Eureka's VISTA deployment at TACC at no cost to you. You can choose your own model instead.";
        }
        if (state.kind === "own") {
            if (!keyLoaded) return "Checking which model your jobs run on.";
            if (usable) return `Your jobs run on your own model (${mine}).`;
            if (modelKey && check.state === "failed") return "Your model setting does not work, so new jobs wait in the queue. Open it to see what the gateway said.";
            if (modelKey) return "Your spend limit is reached, so new jobs wait in the queue. Raise it to keep going.";
            return "Eureka does not come with a model: you choose the gateway and the model, and use your own API key for it. Set that up once and your jobs run; until then they wait in the queue.";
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
        <span class="inline-flex items-center gap-1.5 {credit.out ? 'text-rose-300' : 'text-zinc-400'}" title="An estimate; the allowance is per account, in all">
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
    <button type="button" onclick={onmanage} class="{small} ml-auto h-6 border border-white/10">{modelKey ? "Your model" : "Choose your model"}</button>
    <p class="basis-full text-zinc-500">{summary}{sandboxNote}</p>
</div>
