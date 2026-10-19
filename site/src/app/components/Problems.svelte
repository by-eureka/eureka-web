<script>
    // The Problems list under the editor: every Lean and tool message of the
    // last run, in editor coordinates. Clicking one moves the cursor there.
    import { badge } from "../lib/styles.js";
    import { summary } from "../lib/messages.js";

    // problems: [{line, col, severity, text, source, outside, file?, fileId?}] (see lib/messages.js).
    // When problems carry `file`, they are grouped by file and onjump gets (line, col, fileId).
    let { problems = [], onjump, stale = false, open = $bindable(true) } = $props();
    const grouped = $derived.by(() => {
        if (!problems.some((p) => p.file)) return null;
        const map = new Map();
        for (const p of problems) { const k = p.file ?? ""; if (!map.has(k)) map.set(k, { file: k, fileId: p.fileId, items: [] }); map.get(k).items.push(p); }
        return [...map.values()];
    });
    const counts = $derived({
        error: problems.filter((p) => p.severity === "error").length,
        warning: problems.filter((p) => p.severity === "warning").length,
        info: problems.filter((p) => p.severity === "info").length,
    });
    const dot = { error: "bg-rose-400", warning: "bg-amber-300", info: "bg-sky-400" };
</script>

<section class="flex min-h-0 flex-col border-t border-white/10" aria-label="Problems">
    <button type="button" onclick={() => (open = !open)} aria-expanded={open} class="flex h-8 w-full items-center gap-3 px-3 text-left text-xs">
        <span class="font-semibold tracking-wide text-zinc-400 uppercase">Problems</span>
        <span class="flex items-center gap-2 font-mono text-zinc-500">
            <span class="inline-flex items-center gap-1"><span class="size-1.5 rounded-full bg-rose-400" aria-hidden="true"></span>{counts.error}</span>
            <span class="inline-flex items-center gap-1"><span class="size-1.5 rounded-full bg-amber-300" aria-hidden="true"></span>{counts.warning}</span>
            <span class="inline-flex items-center gap-1"><span class="size-1.5 rounded-full bg-sky-400" aria-hidden="true"></span>{counts.info}</span>
        </span>
        {#if stale}<span class="text-amber-300" title="The text changed since the last run">stale</span>{/if}
        <span class="ml-auto text-zinc-600" aria-hidden="true">{open ? "▾" : "▸"}</span>
    </button>
    {#if open}
        <ul class="wb-scroll max-h-48 min-h-0 overflow-auto border-t border-white/5 text-[13px]">
            {#if !problems.length}
                <li class="px-3 py-2 text-zinc-500">No messages. Run <span class="font-mono">check</span> to see Lean's diagnostics here.</li>
            {/if}
            {#each grouped ?? [] as g (g.file)}
                <li class="sticky top-0 flex items-center gap-2 bg-ink/95 px-3 py-1 font-mono text-[11px] text-zinc-400 backdrop-blur">
                    <span class="truncate">{g.file || "(untitled)"}</span>
                    <span class="text-zinc-600">{g.items.length} message{g.items.length === 1 ? "" : "s"}</span>
                    {#if g.fileId}<button type="button" onclick={() => onjump?.(1, 0, g.fileId)} class="ml-auto text-zinc-500 hover:text-white">open</button>{/if}
                </li>
                {#each g.items as p, i (g.file + i)}
                    <li>
                        <button type="button" onclick={() => p.line != null && onjump?.(p.line, p.col, p.fileId)} disabled={p.line == null}
                            class="flex w-full items-start gap-2 px-3 py-1 text-left hover:bg-white/[0.04] disabled:cursor-default">
                            <span class="mt-2 size-1.5 shrink-0 rounded-full {dot[p.severity] ?? dot.info}" aria-hidden="true"></span>
                            <span class="sr-only">{p.severity}</span>
                            <span class="min-w-0 flex-1 truncate font-mono text-zinc-200" title={p.text}>{summary(p.text)}</span>
                            {#if p.source === "tool"}<span class={badge("zinc")}>tool</span>{/if}
                            <span class="shrink-0 font-mono text-xs text-zinc-500">{p.line != null ? `${p.line}:${p.col}` : p.outside ? "header" : ""}</span>
                        </button>
                    </li>
                {/each}
            {/each}
            {#each grouped ? [] : problems as p, i (i)}
                <li>
                    <button type="button" onclick={() => p.line != null && onjump?.(p.line, p.col)} disabled={p.line == null}
                        class="flex w-full items-start gap-2 px-3 py-1 text-left hover:bg-white/[0.04] disabled:cursor-default">
                        <span class="mt-2 size-1.5 shrink-0 rounded-full {dot[p.severity] ?? dot.info}" aria-hidden="true"></span>
                        <span class="sr-only">{p.severity}</span>
                        <span class="min-w-0 flex-1 truncate font-mono text-zinc-200" title={p.text}>{summary(p.text)}</span>
                        {#if p.source === "tool"}<span class={badge("zinc")}>tool</span>{/if}
                        <span class="shrink-0 font-mono text-xs text-zinc-500">{p.line != null ? `${p.line}:${p.col}` : p.outside ? "header" : ""}</span>
                    </button>
                </li>
            {/each}
        </ul>
    {/if}
</section>
