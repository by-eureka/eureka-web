<script>
    // The proof state at the cursor's line, from the last extract_proof_states
    // run. Hypotheses are dim, the goal (⊢) bold, case labels small caps.
    import { stateForLine, proofStateLines } from "../lib/messages.js";
    import { small, kbd } from "../lib/styles.js";

    // states: [{line, proof_state}] already in editor coordinates; stale: the text changed since.
    let { states = null, line = 1, stale = false, running = false, onrefresh, onclose = null, fromLine = null } = $props();
    const current = $derived(stateForLine(states, line));
    const display = $derived(current ? proofStateLines(current.proof_state) : []);
</script>

<section class="flex min-h-0 flex-col rounded-lg border border-white/10 bg-white/[0.02]" aria-label="Goals">
    <header class="flex items-center gap-2 border-b border-white/5 px-3 py-1.5">
        <h2 class="text-sm font-semibold text-white">Goals</h2>
        <span class="font-mono text-xs text-zinc-500">line {line}{#if current?.inferred} <span title="No state recorded on this line; showing the nearest one before it">(from {current.line})</span>{/if}</span>
        {#if stale}<span class="text-[11px] text-amber-300" title="The text changed since these goals were computed">stale</span>{/if}
        <span class="ml-auto flex items-center gap-1">
            <button type="button" onclick={onrefresh} disabled={running} class={small} title="Run extract_proof_states (Ctrl/Cmd+Shift+Enter)">{running ? "Refreshing…" : "Refresh goals"}</button>
            {#if onclose}<button type="button" onclick={onclose} class={small} aria-label="Hide goals">×</button>{/if}
        </span>
    </header>
    <div class="wb-scroll min-h-0 flex-1 overflow-auto p-3">
        {#if !states}
            <p class="text-sm text-zinc-500">No goals yet. Press <kbd class={kbd}>Ctrl</kbd><kbd class={kbd}>⇧</kbd><kbd class={kbd}>↵</kbd> or “Refresh goals” to run <code class="font-mono text-zinc-300">extract_proof_states</code>; then move the cursor through a proof to follow the goal.</p>
        {:else if !current}
            <p class="text-sm text-zinc-500">No proof state on this line. Move into a tactic block.</p>
        {:else}
            <pre class="font-mono text-[13px] leading-6 whitespace-pre-wrap">{#each display as l}{#if l.kind === "case"}<span class="block text-[11px] tracking-wide text-fuchsia-400 uppercase">{l.text}</span>{:else if l.kind === "goal"}<span class="block font-semibold text-white">{l.text}</span>{:else if l.kind === "done"}<span class="block text-emerald-300">{l.text} ✓</span>{:else if l.kind === "hyp"}<span class="block text-zinc-400">{l.text}</span>{:else}<span class="block text-zinc-400">{l.text}</span>{/if}{/each}</pre>
        {/if}
    </div>
</section>
