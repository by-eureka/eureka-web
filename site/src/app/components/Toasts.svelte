<script>
    // Transient notices in the corner (lib/stores.svelte.js: toast()).
    import { toasts, dismissToast } from "../lib/stores.svelte.js";
    const tones = {
        zinc: "border-white/15 bg-zinc-950 text-zinc-100",
        emerald: "border-emerald-400/30 bg-zinc-950 text-emerald-200",
        rose: "border-rose-400/30 bg-zinc-950 text-rose-200",
        amber: "border-amber-300/30 bg-zinc-950 text-amber-200",
    };
</script>

<div class="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex flex-col items-center gap-2 px-4 sm:items-end sm:pr-6" aria-live="polite" aria-atomic="false">
    {#each toasts.list as t (t.id)}
        <div role="status" class="pointer-events-auto flex max-w-md items-center gap-3 rounded-md border px-3 py-2 text-sm shadow-lg shadow-black/40 {tones[t.tone] ?? tones.zinc}">
            <span class="min-w-0 flex-1">{t.message}</span>
            {#if t.action}
                <button type="button" onclick={() => { t.action.run(); dismissToast(t.id); }} class="rounded px-1.5 text-xs font-semibold text-sky-300 hover:text-sky-200">{t.action.label}</button>
            {/if}
            <button type="button" onclick={() => dismissToast(t.id)} class="rounded px-1 text-zinc-500 hover:text-white" aria-label="Dismiss">×</button>
        </div>
    {/each}
</div>
