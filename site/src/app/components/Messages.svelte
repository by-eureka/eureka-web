<script>
    // {errors, warnings, infos} as a list: errors red, warnings amber, infos
    // muted. Messages with a position become buttons when `onjump` is given
    // (the workbench jumps the editor there).
    import { parseMessage, summary, toEditor } from "../lib/messages.js";
    let { title, messages, mono = false, onjump = null, offset = 0, sourceMap = null, sourceLineCount = Infinity } = $props();

    const LEVELS = [
        { key: "errors", label: "error", tone: "border-rose-400/30 bg-rose-400/[0.06] text-rose-200", dot: "bg-rose-400" },
        { key: "warnings", label: "warning", tone: "border-amber-300/30 bg-amber-300/[0.06] text-amber-300", dot: "bg-amber-300" },
        { key: "infos", label: "info", tone: "border-white/10 bg-white/[0.03] text-zinc-400", dot: "bg-sky-400" },
    ];
    const count = $derived(LEVELS.reduce((n, l) => n + (messages?.[l.key]?.length ?? 0), 0));
    let open = $state(true);
</script>

<section class="rounded-lg border border-white/10 bg-white/[0.02]">
    <button type="button" onclick={() => (open = !open)} aria-expanded={open} class="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm font-semibold text-white">
        <span>{title}</span>
        <span class="text-xs font-normal text-zinc-500">{count === 0 ? "none" : count === 1 ? "1 message" : `${count} messages`} <span aria-hidden="true" class="ml-1">{open ? "▾" : "▸"}</span></span>
    </button>
    {#if count && open}
        <ul class="space-y-1.5 border-t border-white/5 p-2">
            {#each LEVELS as level}
                {#each messages?.[level.key] ?? [] as text}
                    {@const parsed = parseMessage(text, level.label)}
                    {@const position = toEditor(parsed, offset, sourceLineCount, sourceMap)}
                    <li class="rounded-md border px-2.5 py-1.5 text-sm {level.tone}">
                        <span class="sr-only">{level.label}: </span>
                        {#if position.line != null && onjump}
                            <button type="button" onclick={() => onjump(position.line, position.col)} class="mb-0.5 inline-flex items-center gap-1 rounded font-mono text-[11px] text-zinc-400 hover:text-white">
                                <span class="size-1.5 rounded-full {level.dot}" aria-hidden="true"></span>line {position.line}:{position.col}
                            </button>
                        {:else if parsed.line != null}
                            <span class="mb-0.5 inline-flex items-center gap-1 font-mono text-[11px] text-zinc-500"><span class="size-1.5 rounded-full {level.dot}" aria-hidden="true"></span>{position.outside ? "processed line" : "line"} {position.line ?? parsed.line}:{position.col ?? parsed.col}</span>
                        {/if}
                        <pre class="whitespace-pre-wrap {mono ? 'font-mono text-xs leading-5' : 'font-sans text-[13px] leading-5'}">{parsed.line != null ? (/:\s*$/.test(parsed.text) ? summary(parsed.text) : parsed.text) : String(text).trimEnd()}</pre>
                    </li>
                {/each}
            {/each}
        </ul>
    {/if}
</section>
