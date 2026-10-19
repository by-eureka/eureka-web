<script>
    // A dialog: focus moves inside, Escape and the backdrop close it, focus
    // returns to the opener. `title` labels it; the body is the children snippet.
    import { onMount } from "svelte";
    import { icon } from "../lib/styles.js";

    let { title, onclose, wide = false, children, footer = null } = $props();
    let dialog;
    let opener = null;

    onMount(() => {
        opener = document.activeElement;
        const first = dialog.querySelector("input, textarea, select, button:not([data-close]), [tabindex]:not([tabindex='-1'])");
        (first ?? dialog).focus();
        return () => opener?.focus?.();
    });

    function keydown(event) {
        if (event.key === "Escape") { event.stopPropagation(); onclose?.(); return; }
        if (event.key !== "Tab") return;
        const items = [...dialog.querySelectorAll("a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])")];
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-4 pt-[10vh] backdrop-blur-[2px]" onkeydown={keydown} onclick={(e) => { if (e.target === e.currentTarget) onclose?.(); }} role="presentation">
    <div bind:this={dialog} role="dialog" aria-modal="true" aria-label={title} tabindex="-1"
        class="flex w-full {wide ? 'max-w-4xl' : 'max-w-lg'} flex-col rounded-lg border border-white/10 bg-ink shadow-2xl shadow-black/40 outline-none">
        <div class="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-2.5">
            <h2 class="text-sm font-semibold text-white">{title}</h2>
            <button type="button" data-close onclick={onclose} class={icon} aria-label="Close">
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" class="size-4" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15"/></svg>
            </button>
        </div>
        <div class="wb-scroll max-h-[70vh] overflow-y-auto p-4">
            {@render children()}
        </div>
        {#if footer}
            <div class="flex items-center justify-end gap-2 border-t border-white/10 px-4 py-2.5">{@render footer()}</div>
        {/if}
    </div>
</div>
