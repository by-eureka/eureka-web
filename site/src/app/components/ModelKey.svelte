<script>
    // The account's own model: which gateway (any endpoint that speaks OpenAI's Responses API),
    // which model of it, the account's API key, the spend limit it may not cross, and when to
    // use it. The key is written to model_keys and never read back; the worker tries a new
    // setting once and says here whether it works; usage counters come from the worker.
    import { untrack } from "svelte";
    import { saveModelKey, removeModelKey, keyBudget, keyCheck, usd, tokens, GATEWAYS, gatewayOf, hostOf } from "../data/prover.js";
    import { when } from "../lib/format.js";
    import { btn, primary, danger, input as inputClass, select as selectClass, link, panel } from "../lib/styles.js";

    let { modelKey = null, serviceModel = false, onchange, onclose } = $props();
    // The worker refreshes the saved key status while this form is being edited.
    const initial = untrack(() => modelKey);
    let gateway = $state(initial?.gateway ?? "openrouter");
    let baseUrl = $state(initial?.gateway === "custom" ? initial.base_url : "");
    let model = $state(initial?.model ?? "");
    let apiKey = $state("");
    let spendLimit = $state(initial ? String(initial.spend_limit_usd) : "5");
    let useWhen = $state(initial?.use_when ?? "always");
    let priceInput = $state(initial?.price_input ?? "");
    let priceCached = $state(initial?.price_cached ?? "");
    let priceOutput = $state(initial?.price_output ?? "");
    let saving = $state(false);
    let message = $state({ tone: "", text: "" });
    const budget = $derived(keyBudget(modelKey));
    const check = $derived(keyCheck(modelKey));
    const preset = $derived(gatewayOf(gateway));
    const target = $derived(hostOf(preset.base || baseUrl) || "the gateway you name");
    const hasPricePair = (input, output) => input != null && input !== "" && output != null && output !== "";
    const pricesInitiallyOpen = hasPricePair(initial?.price_input, initial?.price_output);
    const hasPrices = $derived(hasPricePair(priceInput, priceOutput));

    async function save(event) {
        event.preventDefault();
        saving = true; message = { tone: "", text: "" };
        try {
            await saveModelKey({ gateway, baseUrl, model, apiKey, spendLimit, useWhen, priceInput, priceCached, priceOutput, existing: modelKey });
            apiKey = "";
            message = { tone: "emerald", text: "Saved. We are trying it with your gateway now; the result appears above in a moment." };
            await onchange?.();
        } catch (error) {
            message = { tone: "rose", text: error.message || String(error) };
        } finally { saving = false; }
    }
    async function remove() {
        if (!confirm("Remove your model key? Any job running on it is stopped, and new jobs wait until you add one again" + (serviceModel ? " or run on the model Eureka provides." : "."))) return;
        saving = true;
        try { await removeModelKey(); message = { tone: "emerald", text: "Removed." }; await onchange?.(); }
        catch (error) { message = { tone: "rose", text: error.message || String(error) }; }
        finally { saving = false; }
    }
</script>

<section class="{panel} p-4" aria-labelledby="model-key-title">
    <div class="flex items-start justify-between gap-3">
        <div>
            <h2 id="model-key-title" class="text-sm font-semibold text-white">Your model</h2>
            <p class="mt-1 max-w-2xl text-xs leading-5 text-zinc-500">You choose the model that proves for you: a gateway, a model it serves, and your own API key for it. You pay the gateway directly, and we stop at the limit you set here. Any gateway works that speaks OpenAI's Responses API (<span class="font-mono">POST …/responses</span>), which is what the prover sends; one that offers only chat completions does not.</p>
        </div>
        {#if onclose}<button type="button" onclick={onclose} class="{btn} h-7 text-xs">Close</button>{/if}
    </div>

    {#if modelKey}
        <dl class="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt class="text-zinc-500">Model</dt><dd class="text-zinc-200"><span class="font-mono">{modelKey.model}</span> <span class="text-zinc-500">through</span> <span class="font-mono">{hostOf(modelKey.base_url)}</span></dd>
            <dt class="text-zinc-500">Check</dt>
            <dd class={check.state === "ok" ? "text-emerald-300" : check.state === "failed" ? "text-rose-300" : "text-zinc-400"} role="status">
                {#if check.state === "ok"}It works: {check.text}{:else if check.state === "failed"}It does not work: <span class="font-mono">{check.text}</span>. Jobs wait until you fix the setting below.{:else}{check.text}{/if}
            </dd>
            <dt class="text-zinc-500">Key</dt><dd class="font-mono text-zinc-200">…{modelKey.key_hint || "????"} <span class="font-sans text-zinc-500">(stored; replace below)</span></dd>
            <dt class="text-zinc-500">Spent</dt>
            <dd class="text-zinc-200">
                {usd(budget.spent)} of {usd(budget.limit)}{#if budget.exhausted} <span class="text-rose-300">· limit reached</span>{/if}
                <span class="mt-1 block h-1.5 w-48 overflow-hidden rounded bg-white/10"><span class="block h-full {budget.exhausted ? 'bg-rose-400' : 'bg-emerald-400'}" style="width: {Math.round(budget.fraction * 100)}%"></span></span>
            </dd>
            <dt class="text-zinc-500">Tokens</dt><dd class="text-zinc-200">{tokens(modelKey.input_tokens)} in ({tokens(modelKey.cached_input_tokens)} cached) · {tokens(modelKey.output_tokens)} out ({tokens(modelKey.reasoning_tokens)} reasoning) · {modelKey.jobs_run} job{modelKey.jobs_run === 1 ? "" : "s"}</dd>
            {#if modelKey.last_used_at}<dt class="text-zinc-500">Last used</dt><dd class="text-zinc-200">{when(modelKey.last_used_at)}</dd>{/if}
            {#if modelKey.last_error}<dt class="text-zinc-500">Last error</dt><dd class="font-mono text-rose-300">{modelKey.last_error}</dd>{/if}
        </dl>
    {/if}

    <form onsubmit={save} class="mt-4 grid gap-3 sm:grid-cols-2">
        <div>
            <label for="model-gateway" class="block text-xs font-medium text-zinc-300">Gateway</label>
            <select id="model-gateway" bind:value={gateway} class="mt-1 {selectClass}">
                {#each GATEWAYS as g}<option value={g.id}>{g.label}{g.base ? ` (${hostOf(g.base)})` : ""}</option>{/each}
            </select>
            {#if preset.keys}<p class="mt-1 text-[11px] leading-4 text-zinc-500"><a href={preset.keys} target="_blank" rel="noreferrer" class={link}>Create a key at {preset.label}</a>, and set a spending cap there as well.</p>{/if}
        </div>
        <div>
            <label for="model-name" class="block text-xs font-medium text-zinc-300">Model <span class="text-rose-300" aria-hidden="true">*</span></label>
            <input id="model-name" bind:value={model} required spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="model id" class="mt-1 {inputClass} font-mono" aria-describedby="model-name-help" />
            <p id="model-name-help" class="mt-1 text-[11px] leading-4 text-zinc-500">Exactly {preset.modelHint}.{#if preset.models} <a href={preset.models} target="_blank" rel="noreferrer" class={link}>See its models</a>.{/if} Proving needs a model that calls tools well.</p>
        </div>
        {#if !preset.base}
            <div class="sm:col-span-2">
                <label for="model-base" class="block text-xs font-medium text-zinc-300">Gateway address <span class="text-rose-300" aria-hidden="true">*</span></label>
                <input id="model-base" bind:value={baseUrl} required spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="https://gateway.example/v1" class="mt-1 {inputClass} font-mono" aria-describedby="model-base-help" />
                <p id="model-base-help" class="mt-1 text-[11px] leading-4 text-zinc-500">The base address, without <span class="font-mono">/responses</span>. It must be https and reachable from the public internet.</p>
            </div>
        {/if}
        <div class="sm:col-span-2">
            <label for="model-key" class="block text-xs font-medium text-zinc-300">API key {#if modelKey}<span class="font-normal text-zinc-500">(leave empty to keep the stored one)</span>{:else}<span class="text-rose-300" aria-hidden="true">*</span>{/if}</label>
            <input id="model-key" type="password" bind:value={apiKey} autocomplete="off" spellcheck="false" placeholder="sk-…" class="mt-1 {inputClass} font-mono" />
        </div>
        <div>
            <label for="model-limit" class="block text-xs font-medium text-zinc-300">Spend limit (USD) <span class="text-rose-300" aria-hidden="true">*</span></label>
            <input id="model-limit" type="number" min="0.01" max="1000" step="0.01" bind:value={spendLimit} required class="mt-1 {inputClass}" aria-describedby="model-limit-help" />
            <p id="model-limit-help" class="mt-1 text-[11px] leading-4 text-zinc-500">A job is not started past this, and a running job is stopped when it reaches it. {#if hasPrices}Counted at the prices you give below.{:else if preset.priced}Counted at {preset.label}'s list price for the model.{:else}<span class="text-amber-300">We know no price for this gateway's models, so we cannot count dollars: give the prices below, or rely on the cap you set at the gateway.</span>{/if}</p>
        </div>
        <div>
            <label for="model-when" class="block text-xs font-medium text-zinc-300">Use my model</label>
            <select id="model-when" bind:value={useWhen} class="mt-1 {selectClass}">
                <option value="always">always, for all my jobs</option>
                <option value="offline">only when Eureka provides no model</option>
            </select>
        </div>
        <details class="sm:col-span-2" open={pricesInitiallyOpen}>
            <summary class="cursor-pointer text-xs font-medium text-zinc-300">Prices, to count the spend limit {#if preset.priced}<span class="font-normal text-zinc-500">(optional: {preset.label}'s list price is used otherwise)</span>{/if}</summary>
            <div class="mt-2 grid gap-3 sm:grid-cols-3">
                <label class="block text-[11px] text-zinc-400">Input, $ per million tokens<input type="number" min="0" step="any" bind:value={priceInput} class="mt-1 {inputClass}" /></label>
                <label class="block text-[11px] text-zinc-400">Cached input <span class="text-zinc-600">(optional)</span><input type="number" min="0" step="any" bind:value={priceCached} class="mt-1 {inputClass}" /></label>
                <label class="block text-[11px] text-zinc-400">Output, $ per million tokens<input type="number" min="0" step="any" bind:value={priceOutput} class="mt-1 {inputClass}" /></label>
            </div>
        </details>
        <div class="flex flex-wrap items-center gap-2 sm:col-span-2">
            <button type="submit" disabled={saving} class={primary}>{modelKey ? "Save changes" : "Save"}</button>
            {#if modelKey}<button type="button" onclick={remove} disabled={saving} class={danger}>Remove</button>{/if}
            {#if message.text}<p class="text-xs {message.tone === 'rose' ? 'text-rose-300' : 'text-emerald-300'}" role="status">{message.text}</p>{/if}
        </div>
    </form>
    <p class="mt-3 text-[11px] leading-4 text-zinc-600">The key is stored in our database where only the prover worker can read it (the browser cannot read it back), goes to the prover through a private file for the duration of each run, and is sent only to <span class="font-mono">{target}</span>. Your Lean files and prompts are sent to that gateway and the model behind it, under their terms. Each job shows the tokens it used.</p>
</section>
