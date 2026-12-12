<script>
    // One tool result: status, messages and every field the tools return. Used
    // by the workbench, the run detail page and the proofs ledger. Callbacks are
    // optional: `onreplace(content)` puts a returned content in the editor,
    // `onopen(content)` opens it as a new file, `onjump(line, col)` moves the
    // cursor to a message (lines already in editor coordinates via `offset`).
    import CodeBlock from "./CodeBlock.svelte";
    import Messages from "./Messages.svelte";
    import { fatal } from "../../lib/engine.js";
    import { ms } from "../lib/format.js";
    import { focus, small, badge } from "../lib/styles.js";

    // phase: idle | running | done | failed. `result` is the tool's JSON when
    // done; `error` an EngineError when failed. `elapsed` is seconds so far.
    let { phase = "idle", result = null, error = null, elapsed = 0, onreplace = null, onopen = null, onjump = null, offset = 0, sourceMap = null, sourceLineCount = Infinity, tool = "" } = $props();

    const fatalError = $derived(fatal(result));
    const errorCount = $derived((result?.lean_messages?.errors?.length ?? 0) + (result?.tool_messages?.errors?.length ?? 0));
    const info = $derived(result?.info ?? null);
    const documents = $derived(result?.documents && typeof result.documents === "object" ? Object.entries(result.documents) : []);
    const STATS = ["timings", "repair_stats", "simplification_stats", "normalize_stats"];
    const stats = $derived(STATS.filter((k) => result?.[k] && typeof result[k] === "object" && Object.keys(result[k]).length).map((k) => [k, result[k]]));
    const disprove = $derived(result?.results && typeof result.results === "object" ? Object.keys(result.results) : []);
    const disproofOutcomes = $derived(result?.disproof_outcomes ?? null);
    const negationsProved = $derived(disprove.filter(name => disproofOutcomes?.[name] === "negation_proved").length);
    const counterexamples = $derived(disprove.filter(name => disproofOutcomes?.[name] === "counterexample").length);
    let showRaw = $state(false);

    function sourceLine(line) {
        const mapped = line - offset;
        if (sourceMap && line < sourceMap.content.line) return null;
        return Number.isInteger(line) && mapped >= 1 && mapped <= sourceLineCount ? mapped : null;
    }

    function lines(doc) {
        if (doc.line_pos == null) return "";
        const mapped = sourceLine(doc.line_pos);
        const a = mapped ?? doc.line_pos;
        const end = doc.end_line_pos ?? doc.line_pos;
        const b = mapped == null ? end : Math.min(sourceLineCount, end - offset);
        const prefix = mapped == null ? "processed " : "";
        return prefix + (b !== a ? `lines ${a}–${b}` : `line ${a}`);
    }
    const DEPS = ["local_value_dependencies", "local_type_dependencies", "external_value_dependencies", "external_type_dependencies", "local_syntactic_dependencies", "external_syntactic_dependencies"];
</script>

{#snippet contentActions(text)}
    {#if onreplace}<button type="button" onclick={() => onreplace(text)} class={small} title="Replace the editor's text with this">Replace editor text</button>{/if}
    {#if onopen}<button type="button" onclick={() => onopen(text)} class={small}>Open in new file</button>{/if}
{/snippet}

<div class="space-y-3">
    {#if phase === "idle"}
        <div class="rounded-lg border border-dashed border-white/10 p-6 text-center">
            <p class="font-mono text-sm text-zinc-400"><span class="text-fuchsia-400">by</span> <span class="eureka animate-flow">eureka</span></p>
            <p class="mt-2 text-sm text-zinc-500">Results appear here. Press <kbd class="rounded border border-white/15 px-1 font-mono text-[11px]">Ctrl</kbd>+<kbd class="rounded border border-white/15 px-1 font-mono text-[11px]">Enter</kbd> to check the file.</p>
        </div>

    {:else if phase === "running"}
        <div class="rounded-lg border border-sky-400/25 bg-sky-400/[0.04] p-4" role="status" aria-live="polite">
            <p class="flex items-center gap-3 text-sm text-sky-300">
                <span class="size-2 animate-pulse rounded-full bg-sky-300" aria-hidden="true"></span>
                Running {tool}… {elapsed} s
            </p>
            <p class="mt-1.5 text-xs text-zinc-500">A warm worker answers in under a second plus Lean's time; a cold environment first loads Mathlib, which takes a minute or two.</p>
        </div>

    {:else if phase === "failed"}
        <div class="rounded-lg border border-rose-400/30 bg-rose-400/[0.06] p-4" role="alert">
            <h2 class="text-sm font-semibold text-rose-200">{error?.kind === "busy" ? "The engine is busy" : error?.kind === "network" ? "No connection" : "Request failed"}</h2>
            <p class="mt-1.5 text-sm leading-6 text-rose-200/90">{error?.message}</p>
            {#if error?.kind === "busy"}<p class="mt-1.5 text-xs text-zinc-500">Signed-in users and API keys get a higher limit.</p>{/if}
        </div>

    {:else if fatalError}
        <div class="rounded-lg border p-4 {fatalError.kind === 'user' ? 'border-amber-300/30 bg-amber-300/[0.05]' : 'border-rose-400/30 bg-rose-400/[0.06]'}" role="alert">
            <h2 class="text-sm font-semibold {fatalError.kind === 'user' ? 'text-amber-300' : 'text-rose-200'}">
                {fatalError.title}{#if fatalError.type}<span class="ml-2 font-mono text-xs font-normal text-zinc-500">{fatalError.type}</span>{/if}
            </h2>
            <pre class="mt-2 whitespace-pre-wrap font-mono text-xs leading-5 text-zinc-200">{fatalError.message}</pre>
            {#if fatalError.type === "LeanTimeout"}<p class="mt-2 text-xs text-zinc-500">Raise <code class="font-mono">timeout_seconds</code> in the tool's options (up to 900 s), or split the file.</p>{/if}
            {#if info}<p class="mt-2 text-xs text-zinc-500">{ms(info.total_request_time_ms)} · request {info.request_id}</p>{/if}
        </div>

    {:else if result}
        <!-- Status line -->
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" role="status">
            {#if typeof result.okay === "boolean"}
                <span class={badge(result.okay ? "emerald" : "rose")}><span aria-hidden="true">{result.okay ? "✓" : "✗"}</span> okay: {result.okay}</span>
            {:else if errorCount}
                <span class={badge("rose")}>{errorCount} {errorCount === 1 ? "error" : "errors"}</span>
            {:else}
                <span class={badge("zinc")}>done</span>
            {/if}
            {#if result.comparator && typeof result.comparator === "object"}
                <span class={badge(result.comparator.okay === true ? "emerald" : result.comparator.okay === false ? "rose" : "zinc")} title={result.comparator.report || ""}>Comparator: {result.comparator.verdict ?? (result.comparator.okay === true ? "accepted" : result.comparator.okay === false ? "rejected" : "unavailable")}</span>
            {/if}
            {#if info}
                <span class="text-xs text-zinc-500">
                    {#if info.cached_response}cached{:else}{ms(info.total_request_time_ms)}{#if info.execution_time_ms != null} · Lean {ms(info.execution_time_ms)}{/if}{#if info.queue_time_ms} · queued {ms(info.queue_time_ms)}{/if}{/if}
                    · <span class="font-mono" title="request id {info.request_id}">{String(info.request_id ?? "").slice(0, 8)}</span>
                </span>
            {/if}
            <button type="button" onclick={() => (showRaw = !showRaw)} aria-pressed={showRaw} class="ml-auto {small}">{showRaw ? "Hide raw JSON" : "Raw JSON"}</button>
        </div>

        {#if showRaw}
            <CodeBlock code={JSON.stringify(result, null, 2)} label="Response" tall />
        {/if}

        {#if result.truncated}
            <p class="rounded-md border border-amber-300/30 bg-amber-300/[0.06] p-2.5 text-sm text-amber-300" role="note">The proof states were cut at the size cap; see the warnings.</p>
        {/if}

        {#if result.comparator?.report}
            <details class="rounded-lg border border-white/10 bg-white/[0.02]">
                <summary class="cursor-pointer px-3 py-2 text-sm font-semibold text-white {focus}">Comparator report</summary>
                <pre class="wb-scroll max-h-72 overflow-auto border-t border-white/5 p-3 font-mono text-xs leading-5 text-zinc-300">{result.comparator.report}</pre>
            </details>
        {/if}

        {#if result.tool_messages}<Messages title="Tool messages" messages={result.tool_messages} {onjump} {offset} {sourceMap} {sourceLineCount} />{/if}
        {#if result.lean_messages}<Messages title="Lean messages" messages={result.lean_messages} mono {onjump} {offset} {sourceMap} {sourceLineCount} />{/if}

        {#if Array.isArray(result.failed_declarations) && result.failed_declarations.length}
            <section class="rounded-lg border border-white/10 bg-white/[0.02] p-3">
                <h3 class="text-sm font-semibold text-white">Failed declarations</h3>
                <ul class="mt-2 flex flex-wrap gap-1.5">
                    {#each result.failed_declarations as name}<li class="{badge('rose')} font-mono">{name}</li>{/each}
                </ul>
            </section>
        {/if}

        {#if result.negation && typeof result.negation === "object"}
            <section class="rounded-lg border border-white/10 bg-white/[0.02] p-3">
                <h3 class="flex items-center gap-3 text-sm font-semibold text-white">
                    Negation
                    {#if typeof result.negation.okay === "boolean"}
                        <span class={badge(result.negation.okay ? "amber" : "zinc")}>{result.negation.okay ? "content proves the negation" : "does not prove the negation"}</span>
                    {/if}
                </h3>
                {#if result.negation.tool_messages}<div class="mt-2"><Messages title="Tool messages (negation)" messages={result.negation.tool_messages} /></div>{/if}
                {#if Array.isArray(result.negation.failed_declarations) && result.negation.failed_declarations.length}
                    <p class="mt-2 font-mono text-xs text-zinc-400">failed: {result.negation.failed_declarations.join(", ")}</p>
                {/if}
            </section>
        {/if}

        {#if typeof result.content === "string"}
            <CodeBlock code={result.content} label="content (as processed)" tall>
                {#snippet actions()}{@render contentActions(result.content)}{/snippet}
            </CodeBlock>
        {/if}

        {#if Array.isArray(result.lemma_names)}
            <section class="rounded-lg border border-white/10 bg-white/[0.02] p-3">
                <h3 class="text-sm font-semibold text-white">Lemma names <span class="text-xs font-normal text-zinc-500">{result.lemma_names.length}</span></h3>
                {#if result.lemma_names.length}
                    <ul class="mt-2 flex flex-wrap gap-1.5">
                        {#each result.lemma_names as name}<li class="{badge('zinc')} font-mono">{name}</li>{/each}
                    </ul>
                {:else}<p class="mt-2 text-sm text-zinc-500">None were extracted.</p>{/if}
            </section>
        {/if}

        {#if Array.isArray(result.proof_states)}
            <section class="rounded-lg border border-white/10 bg-white/[0.02] p-3">
                <h3 class="text-sm font-semibold text-white">Proof states <span class="text-xs font-normal text-zinc-500">{result.proof_states.length}</span></h3>
                <ol class="mt-2 space-y-1.5">
                    {#each result.proof_states as ps}
                        {@const line = sourceLine(ps.line)}
                        <li class="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-2">
                            {#if onjump && line != null}
                                <button type="button" onclick={() => onjump(line, 0)} class="pt-1.5 text-left font-mono text-xs text-zinc-500 hover:text-white">line {line}</button>
                            {:else}
                                <span class="pt-1.5 font-mono text-xs text-zinc-500">{line == null ? "processed line" : "line"} {line ?? ps.line}</span>
                            {/if}
                            <pre class="wb-scroll overflow-x-auto rounded-md bg-zinc-950/80 p-2 font-mono text-xs leading-5 text-zinc-200 ring-1 ring-white/5">{ps.proof_state}</pre>
                        </li>
                    {/each}
                </ol>
            </section>
        {/if}

        {#if documents.length}
            <section class="rounded-lg border border-white/10 bg-white/[0.02] p-3">
                <h3 class="text-sm font-semibold text-white">Documents <span class="text-xs font-normal text-zinc-500">{documents.length}</span></h3>
                <ul class="mt-2 space-y-2">
                    {#each documents as [name, doc] (name)}
                        {@const line = sourceLine(doc.line_pos)}
                        <li class="rounded-md border border-white/10 p-2.5">
                            <div class="flex flex-wrap items-center gap-2">
                                <span class="font-mono text-sm text-zinc-100">{name}</span>
                                {#if doc.kind}<span class="{badge('fuchsia')} font-mono">{doc.kind}</span>{/if}
                                {#if doc.is_sorry}<span class={badge("amber")}>sorry</span>{/if}
                                {#if doc.declaration_messages?.errors?.length}<span class={badge("rose")}>{doc.declaration_messages.errors.length} error{doc.declaration_messages.errors.length === 1 ? "" : "s"}</span>{/if}
                                <span class="ml-auto text-xs text-zinc-500">
                                    {#if onjump && line != null}<button type="button" onclick={() => onjump(line, 0)} class="hover:text-white">{lines(doc)}</button>{:else}{lines(doc)}{/if}{#if doc.index != null} · #{doc.index}{/if}
                                </span>
                            </div>
                            {#if doc.signature}<pre class="wb-scroll mt-1.5 overflow-x-auto font-mono text-xs leading-5 text-zinc-300">{doc.signature}</pre>{/if}
                            {#if doc.type}<p class="wb-scroll mt-1 overflow-x-auto font-mono text-xs text-zinc-500">: {doc.type}</p>{/if}
                            {#if doc.content || DEPS.some((k) => doc[k]?.length)}
                                <details class="mt-1.5">
                                    <summary class="inline-flex h-7 cursor-pointer items-center rounded text-xs text-zinc-400 hover:text-white {focus}">Content and dependencies</summary>
                                    {#if doc.content}
                                        <div class="mt-2"><CodeBlock code={doc.content} label="content">{#snippet actions()}{@render contentActions(doc.content)}{/snippet}</CodeBlock></div>
                                    {/if}
                                    <dl class="mt-2 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
                                        {#each DEPS as key}
                                            {#if doc[key]?.length}
                                                <dt class="font-mono text-zinc-500">{key.replace(/_dependencies$/, "")}</dt>
                                                <dd class="font-mono break-words text-zinc-300">{doc[key].join(", ")}</dd>
                                            {/if}
                                        {/each}
                                    </dl>
                                </details>
                            {/if}
                        </li>
                    {/each}
                </ul>
            </section>
        {/if}

        {#if disprove.length}
            <section class="rounded-lg border border-white/10 bg-white/[0.02] p-3">
                <h3 class="text-sm font-semibold text-white">
                    Disprove
                    <span class="text-xs font-normal text-zinc-500">
                        {#if disproofOutcomes}
                            {negationsProved} negation{negationsProved === 1 ? "" : "s"} proved · {counterexamples} counterexample{counterexamples === 1 ? "" : "s"} reported
                        {:else}
                            {(result.disproved_theorems ?? []).length} of {disprove.length} disproved
                        {/if}
                    </span>
                </h3>
                <ul class="mt-2 space-y-2">
                    {#each disprove as name (name)}
                        {@const reported = disproofOutcomes?.[name] === "counterexample"}
                        {@const disproved = disproofOutcomes ? disproofOutcomes[name] === "negation_proved" : (result.disproved_theorems ?? []).includes(name)}
                        {@const label = disproofOutcomes ? (reported ? "counterexample reported" : disproved ? "negation proved" : "inconclusive") : (disproved ? "disproved" : "not disproved")}
                        <li class="rounded-md border p-2.5 {reported ? 'border-amber-400/30 bg-amber-400/[0.04]' : disproved ? 'border-rose-400/30 bg-rose-400/[0.04]' : 'border-white/10'}">
                            <div class="flex flex-wrap items-center gap-2">
                                <span class="font-mono text-sm text-zinc-100">{name}</span>
                                <span class={badge(reported ? "amber" : disproved ? "rose" : "zinc")}>{label}</span>
                            </div>
                            {#if result.negated?.[name]}<p class="mt-1.5 font-mono text-xs text-zinc-400">negation: <span class="text-zinc-200">{result.negated[name]}</span></p>{/if}
                            <pre class="wb-scroll mt-1.5 overflow-x-auto rounded-md bg-zinc-950/80 p-2 font-mono text-xs leading-5 text-zinc-300 ring-1 ring-white/5">{String(result.results[name]).trimEnd()}</pre>
                        </li>
                    {/each}
                </ul>
            </section>
        {/if}

        {#if stats.length}
            <div class="grid gap-3 sm:grid-cols-2">
                {#each stats as [key, table] (key)}
                    <section class="rounded-lg border border-white/10 bg-white/[0.02] p-3">
                        <h3 class="font-mono text-xs font-semibold text-zinc-200">{key}</h3>
                        <table class="mt-1.5 w-full text-xs">
                            <tbody>
                                {#each Object.entries(table) as [k, v]}
                                    <tr class="border-t border-white/5">
                                        <th scope="row" class="py-1 pr-3 text-left font-mono font-normal text-zinc-500">{k}</th>
                                        <td class="py-1 text-right font-mono text-zinc-200">{typeof v === "object" ? JSON.stringify(v) : key === "timings" ? ms(v) : v}</td>
                                    </tr>
                                {/each}
                            </tbody>
                        </table>
                    </section>
                {/each}
            </div>
        {/if}
    {/if}
</div>
