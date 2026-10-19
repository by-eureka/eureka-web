<script>
    // A monospace block with a label, a copy button and optional extra actions
    // (passed as a snippet).
    import { small } from "../lib/styles.js";
    import { copyText } from "../lib/format.js";
    let { code = "", label = "", tall = false, tone = "", actions = null, maxHeight = "" } = $props();
    let copied = $state(false);

    async function copy() {
        if (await copyText(code)) {
            copied = true;
            setTimeout(() => (copied = false), 1500);
        }
    }
</script>

<div class="rounded-md bg-zinc-950/80 ring-1 {tone || 'ring-white/10'}">
    <div class="flex items-center justify-between gap-2 px-2.5 pt-1">
        <span class="truncate text-[11px] text-zinc-500">{label}</span>
        <div class="flex items-center gap-1">
            {#if actions}{@render actions()}{/if}
            <button type="button" onclick={copy} class={small} aria-live="polite">{copied ? "Copied" : "Copy"}</button>
        </div>
    </div>
    <pre class="wb-scroll overflow-auto px-3 pb-3 font-mono text-xs leading-5 text-zinc-200 {tall ? 'max-h-[32rem]' : 'max-h-80'}" style={maxHeight ? `max-height:${maxHeight}` : ""}><code>{code}</code></pre>
</div>
