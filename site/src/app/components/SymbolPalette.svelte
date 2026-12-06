<script>
    // The symbol palette: grouped symbols that insert at the cursor. Each shows
    // its `\abbreviation` on hover and in the title so people learn to type it.
    import { palette } from "../editor/palette.js";
    import { focus, small } from "../lib/styles.js";

    let { oninsert, onclose, readOnly = false } = $props();
    let group = $state(palette[0].title);
    const current = $derived(palette.find((g) => g.title === group) ?? palette[0]);
</script>

<section class="border-t border-white/10" aria-label="Symbol palette">
    <div class="flex items-center gap-1 overflow-x-auto px-2 pt-1.5" role="tablist" aria-label="Symbol groups">
        {#each palette as g}
            <button type="button" role="tab" aria-selected={g.title === group} onclick={() => (group = g.title)}
                class="h-6 shrink-0 rounded px-2 text-xs transition {g.title === group ? 'bg-white/10 text-white' : 'text-zinc-500 hover:text-white'} {focus}">{g.title}</button>
        {/each}
        <button type="button" onclick={onclose} class="ml-auto {small}" aria-label="Hide palette">×</button>
    </div>
    <div class="flex flex-wrap gap-1 p-2" role="tabpanel">
        {#each current.items as { symbol, abbreviation } (symbol)}
            <button type="button" disabled={readOnly} onclick={() => oninsert(symbol)} title={abbreviation ? `\\${abbreviation}` : symbol}
                aria-label="Insert {symbol}{abbreviation ? `, abbreviation \\${abbreviation}` : ''}"
                class="group flex h-9 min-w-9 flex-col items-center justify-center rounded-md border border-white/10 px-1 font-mono text-zinc-100 transition hover:border-white/25 hover:bg-white/[0.06] {focus}">
                <span class="text-base leading-none">{symbol}</span>
                {#if abbreviation}<span class="mt-0.5 text-[9px] leading-none text-zinc-500 group-hover:text-sky-300">\{abbreviation}</span>{/if}
            </button>
        {/each}
    </div>
</section>
