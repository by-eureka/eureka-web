<script>
    // Ask Eureka, in place: opened on a declaration, a selection, a file or a passage of a
    // source. It says in plain words what will be worked on and what may change before
    // anything is sent; the request then lives as a thread in the Eureka rail.
    import { onDestroy, onMount, untrack } from "svelte";
    import { theoremsWithSorry, projectTheorems, fileProblem } from "../../lib/lean.js";
    import { ask } from "../data/repo.js";
    import { toast } from "../lib/stores.svelte.js";
    import { focus, primary, btn, textarea as textareaClass, small, kbd } from "../lib/styles.js";

    // context: {project, path, text, selection: {fromLine, toLine, text}, declaration: {name}, source: {path, quote, label, start, end},
    //           files: [{path, content}] (the project's Lean files as they stand), anchor: {x, y}}
    let { context, onclose, onsent, credit = null } = $props();
    const ACTIONS = [
        { id: "prove", workflow: "autoprove", label: "Prove", hint: "Fill the sorry. The result is kernel-checked against your statement." },
        { id: "golf", workflow: "golf", label: "Golf", hint: "Shorten the proof. The statement stays fixed and the result is kernel-checked." },
        { id: "refactor", workflow: "refactor", label: "Refactor", hint: "Restructure proofs, possibly across files. The named theorems must still hold." },
        { id: "draft", workflow: "draft", label: "Draft here", hint: "State something in Lean at this place, proofs left as sorry. A proposal for you to read." },
        { id: "formalize", workflow: "formalize", label: "Formalize", hint: "State the passage in Lean and work through its proof. A proposal for you to read." },
        { id: "explain", workflow: "learn", label: "Explain", hint: "A written explanation grounded in what Lean reports. Nothing is changed." },
        { id: "review", workflow: "review", label: "Review", hint: "A read-only review. Nothing is changed." },
    ];
    // The workbench mounts one composer for each selected context.
    const initialContext = untrack(() => context);
    const fromSource = !!initialContext.source;
    // A real selection: several lines, or a good part of one (a stray click-drag is not one).
    const selection = initialContext.selection;
    const hasSelection = !!selection && (selection.toLine > selection.fromLine || (selection.text ?? "").trim().length >= 12);
    const lineText = (s) => (s.toLine > s.fromLine ? `lines ${s.fromLine}–${s.toLine}` : `line ${s.fromLine}`);
    let scope = $state(fromSource ? "selection" : hasSelection ? "selection" : initialContext.declaration ? "declaration" : initialContext.path ? "file" : "project");
    let action = $state(fromSource ? "formalize" : initialContext.declaration && /\bsorry\b/.test(initialContext.text ?? "") ? "prove" : hasSelection ? "draft" : "prove");
    let prompt = $state("");
    let sending = $state(false);
    let closed = false;
    let box;
    const chosen = $derived(ACTIONS.find((a) => a.id === action));
    const files = $derived(context.files ?? []);
    const inScope = $derived(scope === "project" ? files : files.filter((f) => f.path === context.path));
    // The theorems the request is about, from a text scan of what is in scope.
    const theorems = $derived.by(() => {
        if (scope === "declaration" && context.declaration) return [context.declaration.name];
        if (action === "prove") return inScope.flatMap((f) => theoremsWithSorry(f.content));
        if (action === "golf" || action === "refactor") return projectTheorems(scope === "project" || action === "refactor" ? files : inScope);
        return [];
    });
    const where = $derived(scope === "declaration" ? `the declaration ${context.declaration?.name}` : scope === "selection" ? (fromSource ? `the passage you selected in ${context.source.path}` : `${lineText(context.selection)} of ${context.path}`) : scope === "file" ? context.path : `the whole project (${files.length} Lean file${files.length === 1 ? "" : "s"})`);
    const promise = $derived(action === "prove" || action === "golf" ? "Your statements stay fixed; the result comes back as a suggestion, marked checked only if Lean's kernel accepts it." : action === "refactor" ? `The ${theorems.length} theorem${theorems.length === 1 ? "" : "s"} of the project must still hold; the result comes back as a suggestion.` : action === "draft" || action === "formalize" ? "What comes back is a proposal, never marked as checked: you read the statements and decide." : "Nothing in your files is changed.");
    // The file itself may be unusable as it is: say why and how to fix it before anything is sent.
    const trouble = $derived(context.path ? fileProblem(context.path, context.text, files.map((f) => f.path)) : null);
    const blocked = $derived(trouble ? " " : (action === "prove" && !theorems.length) ? "There is no theorem with a sorry here." : (action === "golf" && !theorems.length) ? "There is no theorem here." : (action === "draft" && !prompt.trim()) ? "Say what to state." : "");

    async function send() {
        if (blocked || sending) return;
        sending = true;
        try {
            const sel = context.selection;
            const body = {
                workflow: chosen.workflow, prompt, theorems: theorems.slice(0, 200),
                scope: { kind: scope, path: context.path ?? null, name: scope === "declaration" ? context.declaration?.name : null,
                    from_line: scope === "selection" && !fromSource ? sel.fromLine : scope === "declaration" ? context.declaration?.line : sel?.cursorLine ?? null,
                    to_line: scope === "selection" && !fromSource ? sel.toLine : null, quote: scope === "selection" && !fromSource ? Array.from(sel.text).slice(0, 3000).join("") : null,
                    source: fromSource ? context.source : null },
            };
            // Source offsets refer to the paper. The destination in Lean is the cursor.
            if (context.path && (fromSource || (action === "draft" && scope !== "selection"))) { body.scope.kind = "selection"; body.scope.from_line = sel?.cursorLine ?? 1; body.scope.to_line = sel?.cursorLine ?? 1; }
            const row = await ask(context.project.id, body);
            if (!closed) onsent?.(row);
        } catch (e) {
            if (!closed) toast(e.message || String(e), { tone: "rose" });
        } finally { sending = false; }
    }
    function keydown(e) {
        if (e.key === "Escape") { e.stopPropagation(); onclose?.(); }
        else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); send(); }
    }
    onMount(() => { box?.querySelector("textarea")?.focus(); });
    onDestroy(() => { closed = true; });
    const style = $derived.by(() => {
        const a = context.anchor;
        if (!a) return "top: 6rem; left: 50%; transform: translateX(-50%);";
        const left = Math.max(12, Math.min(a.x, window.innerWidth - 500));
        const top = Math.min(a.y + 8, window.innerHeight - 380);
        return `top: ${Math.max(60, top)}px; left: ${left}px;`;
    });
    const pill = (on) => `inline-flex h-7 items-center rounded-md border px-2 text-xs transition ${focus} ${on ? "border-white/30 bg-white/10 text-white" : "border-white/10 text-zinc-400 hover:border-white/20 hover:text-white"}`;
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="fixed inset-0 z-40" onmousedown={(e) => { if (e.target === e.currentTarget) onclose?.(); }}>
    <div bind:this={box} role="dialog" aria-label="Ask Eureka" tabindex="-1" onkeydown={keydown} class="fixed z-50 w-[30rem] max-w-[calc(100vw-1.5rem)] rounded-xl border border-white/15 bg-zinc-900 p-3 shadow-2xl" {style}>
        <div class="flex items-center justify-between gap-2">
            <p class="text-sm font-semibold text-white"><span class="eureka">Ask Eureka</span></p>
            <button type="button" onclick={onclose} class={small} aria-label="Close">Esc</button>
        </div>
        {#if fromSource}
            <p class="wb-scroll mt-2 max-h-24 overflow-auto border-l-2 border-sky-400/40 pl-2 text-xs leading-5 whitespace-pre-wrap text-zinc-300">{context.source.quote}</p>
        {/if}
        <div class="mt-2 flex flex-wrap gap-1" role="group" aria-label="What to do">
            {#each ACTIONS.filter((a) => fromSource ? ["formalize", "draft", "explain"].includes(a.id) : a.id !== "formalize") as a (a.id)}
                <button type="button" onclick={() => (action = a.id)} aria-pressed={action === a.id} title={a.hint} class={pill(action === a.id)}>{a.label}</button>
            {/each}
        </div>
        {#if !fromSource}
            <div class="mt-2 flex flex-wrap items-center gap-1 text-xs text-zinc-500" role="group" aria-label="On what">
                <span class="mr-1">on</span>
                {#if context.declaration}<button type="button" onclick={() => (scope = "declaration")} aria-pressed={scope === "declaration"} class="{pill(scope === 'declaration')} font-mono">{context.declaration.name}</button>{/if}
                {#if hasSelection}<button type="button" onclick={() => (scope = "selection")} aria-pressed={scope === "selection"} class={pill(scope === "selection")}>{lineText(context.selection)}</button>{/if}
                {#if context.path}<button type="button" onclick={() => (scope = "file")} aria-pressed={scope === "file"} class={pill(scope === "file")}>this file</button>{/if}
                <button type="button" onclick={() => (scope = "project")} aria-pressed={scope === "project"} class={pill(scope === "project")}>whole project</button>
            </div>
        {/if}
        <textarea bind:value={prompt} rows="3" placeholder={action === "draft" ? "What to state here, in words or LaTeX." : action === "formalize" ? "Anything to add: which reading you intend, names to use… (optional)" : "Anything the agent should know or prefer (optional)."} class="mt-2 {textareaClass} font-sans"></textarea>
        <div class="mt-2 rounded-md bg-white/[0.03] p-2 text-xs leading-5 text-zinc-400">
            <p><span class="text-zinc-200">{chosen.label}</span> on <span class="text-zinc-200">{where}</span>{#if theorems.length && scope !== "declaration"} · {theorems.length} theorem{theorems.length === 1 ? "" : "s"}{/if}.</p>
            <p>{promise}</p>
            <p class="text-zinc-500">The agent works on its own branch and may edit the project's Lean files there. Your files change only when you accept.</p>
        </div>
        {#if trouble}
            <div class="mt-2 rounded-md border border-amber-400/30 bg-amber-400/[0.07] p-2 text-xs leading-5 text-amber-100" role="alert">
                {#if trouble.kind === "name"}
                    <p><span class="font-mono">{context.path}</span> cannot be a Lean module: a module name has only letters, digits and underscores, and each part starts with a letter. Lean could not import it, so the prover cannot work on it under this name.</p>
                    {#if context.rename}<button type="button" onclick={() => context.rename(trouble.suggestion)} class="{btn} mt-1.5 h-7 text-xs">Rename it to <span class="font-mono">{trouble.suggestion}</span></button>{/if}
                {:else}
                    <p>This file imports <span class="font-mono">{trouble.missing.join(", ")}</span>, which is neither in this project nor part of Mathlib, so it will not build here. Add <span class="font-mono">{trouble.missing[0].replaceAll(".", "/")}.lean</span> to the project (the Upload button in the Explorer, or File → New file), or remove the import, then ask again.</p>
                {/if}
            </div>
        {/if}
        <div class="mt-2 flex items-center gap-2">
            <button type="button" onclick={send} disabled={!!blocked || sending} class={primary}>{sending ? "Sending…" : `${chosen.label}`} <span class="{kbd} ml-1 border-zinc-400 text-zinc-600">⌘↵</span></button>
            <button type="button" onclick={onclose} class={btn}>{sending ? "Dismiss" : "Cancel"}</button>
            <span class="ml-auto text-xs {blocked ? 'text-amber-300' : 'text-zinc-500'}">{blocked || (credit ?? "")}</span>
        </div>
    </div>
</div>
