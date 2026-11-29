<script>
    // Bring your own model key: a DeepSeek API key, the spend limit it may not cross, and when
    // to use it. The key is written to model_keys and never read back; usage counters come from
    // the worker.
    import { saveModelKey, removeModelKey, keyBudget, usd, tokens, FALLBACK_MODEL, FALLBACK_MODEL_LABEL, PROVIDER_KEYS_URL, PRICING, PRICING_NOTE } from "../data/prover.js";
    import { when } from "../lib/format.js";
    import { focus, btn, primary, danger, input as inputClass, select as selectClass, link, panel } from "../lib/styles.js";

    let { modelKey = null, onchange, onclose } = $props();
    let apiKey = $state("");
    let spendLimit = $state(modelKey ? String(modelKey.spend_limit_usd) : "5");
    let useWhen = $state(modelKey?.use_when ?? "offline");
    let saving = $state(false);
    let message = $state({ tone: "", text: "" });
    const budget = $derived(keyBudget(modelKey));
    const price = PRICING[FALLBACK_MODEL];

    async function save(event) {
        event.preventDefault();
        saving = true; message = { tone: "", text: "" };
        try {
            await saveModelKey({ apiKey, spendLimit, useWhen, existing: modelKey });
            apiKey = "";
            message = { tone: "emerald", text: modelKey ? "Saved." : "Key saved. It is used by the prover only and never shown again." };
            await onchange?.();
        } catch (error) {
            message = { tone: "rose", text: error.message || String(error) };
        } finally { saving = false; }
    }
    async function remove() {
        if (!confirm("Remove your DeepSeek key? Your jobs will run on Eureka's credentials, and any job running on your key is stopped.")) return;
        saving = true;
        try { await removeModelKey(); message = { tone: "emerald", text: "Key removed." }; await onchange?.(); }
        catch (error) { message = { tone: "rose", text: error.message || String(error) }; }
        finally { saving = false; }
    }
</script>

<section class="{panel} p-4" aria-labelledby="model-key-title">
    <div class="flex items-start justify-between gap-3">
        <div>
            <h2 id="model-key-title" class="text-sm font-semibold text-white">Your own model key</h2>
            <p class="mt-1 max-w-2xl text-xs leading-5 text-zinc-500">Optional. Jobs normally run on credentials Eureka provides. With a key of your own the prover can run your jobs on <a href="https://api-docs.deepseek.com/" target="_blank" rel="noreferrer" class={link}>DeepSeek's API</a> ({FALLBACK_MODEL_LABEL}, <span class="font-mono">{FALLBACK_MODEL}</span>) when Eureka's credentials are unavailable or out of budget for the day, or always (without the per-job budget of the shared key). You pay DeepSeek directly; we stop at the limit you set here. <a href={PROVIDER_KEYS_URL} target="_blank" rel="noreferrer" class={link}>Create a key at DeepSeek</a> and set a spending cap in their console as well.</p>
        </div>
        {#if onclose}<button type="button" onclick={onclose} class="{btn} h-7 text-xs">Close</button>{/if}
    </div>

    {#if modelKey}
        <dl class="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt class="text-zinc-500">Key</dt><dd class="font-mono text-zinc-200">…{modelKey.key_hint || "????"} <span class="text-zinc-500">(stored; replace below)</span></dd>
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
        <div class="sm:col-span-2">
            <label for="model-key" class="block text-xs font-medium text-zinc-300">DeepSeek API key {#if modelKey}<span class="font-normal text-zinc-500">(leave empty to keep the stored one)</span>{/if}</label>
            <input id="model-key" type="password" bind:value={apiKey} autocomplete="off" spellcheck="false" placeholder="sk-…" class="mt-1 {inputClass} font-mono" />
        </div>
        <div>
            <label for="model-limit" class="block text-xs font-medium text-zinc-300">Spend limit (USD) <span class="text-rose-300" aria-hidden="true">*</span></label>
            <input id="model-limit" type="number" min="0.01" max="1000" step="0.01" bind:value={spendLimit} required class="mt-1 {inputClass}" aria-describedby="model-limit-help" />
            <p id="model-limit-help" class="mt-1 text-[11px] leading-4 text-zinc-500">Required. A job is not started past this, and a running job is stopped when it reaches it. Costs are {PRICING_NOTE}: ${price.input}/M input, ${price.cached}/M cached, ${price.output}/M output.</p>
        </div>
        <div>
            <label for="model-when" class="block text-xs font-medium text-zinc-300">Use my key</label>
            <select id="model-when" bind:value={useWhen} class="mt-1 {selectClass}">
                <option value="offline">only when Eureka's credentials are unavailable</option>
                <option value="always">always, for all my jobs</option>
            </select>
        </div>
        <div class="flex flex-wrap items-center gap-2 sm:col-span-2">
            <button type="submit" disabled={saving} class={primary}>{modelKey ? "Save changes" : "Save key"}</button>
            {#if modelKey}<button type="button" onclick={remove} disabled={saving} class={danger}>Remove key</button>{/if}
            {#if message.text}<p class="text-xs {message.tone === 'rose' ? 'text-rose-300' : 'text-emerald-300'}" role="status">{message.text}</p>{/if}
        </div>
    </form>
    <p class="mt-3 text-[11px] leading-4 text-zinc-600">The key is stored in our database where only the prover worker can read it (the browser cannot read it back), goes to the harness through a private file for the duration of each run, and is sent only to api.deepseek.com. Each job shows the tokens it used.</p>
</section>
