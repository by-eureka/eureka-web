<script>
    // The informal side of a project, beside the code: its papers and notes (files under
    // sources/ in the repository), typeset. Select a passage and ask for it to be formalized;
    // passages already tied to a declaration show which one and whether it is proved.
    import "katex/dist/katex.min.css";
    import { addSource, listLinks, removeLink } from "../data/repo.js";
    import { blocks } from "../lib/tex.js";
    import { theoremsWithSorry, projectTheorems, arxivId } from "../../lib/lean.js";
    import { toast } from "../lib/stores.svelte.js";
    import { badge, btn, primary, small, input as inputClass, textarea as textareaClass, focus, link } from "../lib/styles.js";

    // sources: [{path, content}] of the project; files: its Lean files as they stand.
    let { project, sources = [], files = [], canWrite = false, head = null, linksVersion = 0, onformalize, onjump, onadded } = $props();
    let path = $state(null);
    let adding = $state(null); // null | {mode: arxiv | text, arxiv, name, text, busy}
    let links = $state([]);
    let picked = $state(null); // {start, end, quote, label, x, y}
    let pane = $state();
    const source = $derived(sources.find((s) => s.path === path) ?? sources[0] ?? null);
    const parsed = $derived(source ? blocks(source.content) : []);
    const proved = $derived.by(() => { const all = new Set(projectTheorems(files)); const open = new Set(files.flatMap((f) => theoremsWithSorry(f.content))); return { all, open }; });
    const linksHere = $derived(links.filter((l) => l.source_path === source?.path));
    const linkAt = (b) => linksHere.filter((l) => l.start_offset < b.end && l.end_offset > b.start);
    const status = (decl) => (!proved.all.has(decl) ? { tone: "zinc", text: "not in the project" } : proved.open.has(decl) ? { tone: "amber", text: "stated, sorry" } : { tone: "emerald", text: "proved" });
    const statements = $derived(parsed.filter((b) => b.kind === "statement"));
    const covered = $derived(statements.filter((b) => linkAt(b).length).length);

    $effect(() => {
        void head; void linksVersion;
        let current = true;
        links = [];
        listLinks(project.id).then(rows => { if (current) links = rows; }).catch(() => {});
        return () => { current = false; };
    });
    $effect(() => {
        void project.id; void head; void source?.path; void source?.content;
        picked = null;
    });

    function selected() {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !pane?.contains(sel.anchorNode) || !pane.contains(sel.focusNode)) { picked = null; return; }
        const block = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest("[data-start]");
        const a = block(sel.anchorNode), b = block(sel.focusNode);
        if (!a || !b) { picked = null; return; }
        const start = Math.min(Number(a.dataset.start), Number(b.dataset.start));
        const end = Math.max(Number(a.dataset.end), Number(b.dataset.end));
        const inside = parsed.filter((x) => x.start >= start && x.end <= end);
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        picked = { start, end, quote: source.content.slice(start, end).trim(), label: inside.find((x) => x.kind === "statement")?.label ?? "", x: rect.left, y: rect.bottom };
    }
    function formalize(b = null) {
        const p = b ? { start: b.start, end: b.end, quote: source.content.slice(b.start, b.end).trim(), label: b.label } : picked;
        if (!p) return;
        onformalize?.({ path: source.path, quote: p.quote, label: p.label, start: p.start, end: p.end }, p.x != null ? { x: p.x, y: p.y } : null);
        picked = null;
        window.getSelection()?.removeAllRanges();
    }
    async function add(event) {
        event.preventDefault();
        adding.busy = true;
        try {
            const body = adding.mode === "arxiv" ? { arxiv: arxivId(adding.arxiv) } : { name: adding.name || "notes.md", text: adding.text };
            if (adding.mode === "arxiv" && !body.arxiv) { toast("That does not look like an arXiv identifier (like 2401.01234).", { tone: "amber" }); return; }
            const out = await addSource(project.id, body);
            path = out.path; adding = null;
            toast("Added to the project.", { tone: "emerald", timeout: 2000 });
            onadded?.(out);
        } catch (e) { toast(e.message || String(e), { tone: "rose" }); }
        finally { if (adding) adding.busy = false; }
    }
    async function upload(event) {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        if (/\.pdf$/i.test(file.name)) { toast("A PDF cannot be read here. Give the arXiv id, or the paper's .tex or text.", { tone: "amber", timeout: 6000 }); return; }
        adding = { mode: "text", name: file.name, text: await file.text(), arxiv: "", busy: false };
    }
    async function unlink(l) { try { await removeLink(l.id); links = links.filter((x) => x.id !== l.id); } catch (e) { toast(e.message, { tone: "rose" }); } }
</script>

<div class="flex h-full min-h-0 flex-col">
    <div class="flex flex-wrap items-center gap-1 border-b border-white/10 px-2 py-1.5">
        {#each sources as s (s.path)}
            <button type="button" onclick={() => (path = s.path)} aria-pressed={s.path === source?.path} class="{small} h-6 border font-mono {s.path === source?.path ? 'border-white/30 bg-white/10 text-white' : 'border-white/10'}">{s.path.replace(/^sources\//, "")}</button>
        {/each}
        {#if canWrite}
            <button type="button" onclick={() => (adding = { mode: "arxiv", arxiv: "", name: "", text: "", busy: false })} class={small}>+ arXiv paper</button>
            <button type="button" onclick={() => (adding = { mode: "text", arxiv: "", name: "notes.md", text: "", busy: false })} class={small}>+ notes</button>
            <label class="{small} cursor-pointer">+ upload<input type="file" accept=".tex,.txt,.md,.markdown,text/plain" class="sr-only" onchange={upload} /></label>
        {/if}
        {#if statements.length}<span class="ml-auto text-xs text-zinc-500" title="Theorem-like statements of this source tied to a Lean declaration">{covered} of {statements.length} statements linked</span>{/if}
    </div>
    {#if adding}
        <form onsubmit={add} class="space-y-2 border-b border-white/10 p-2">
            {#if adding.mode === "arxiv"}
                <!-- svelte-ignore a11y_autofocus -->
                <input bind:value={adding.arxiv} autofocus placeholder="2401.01234 or https://arxiv.org/abs/2401.01234" aria-label="arXiv identifier" class="{inputClass} font-mono" />
                <p class="text-xs text-zinc-500">The paper's TeX source is fetched from arXiv and saved in the project as a file under <span class="font-mono">sources/</span>.</p>
            {:else}
                <input bind:value={adding.name} placeholder="notes.md" aria-label="Name" class="{inputClass} font-mono" />
                <textarea bind:value={adding.text} rows="6" placeholder="Paste the text (TeX or Markdown with $math$)." aria-label="Text" class={textareaClass}></textarea>
            {/if}
            <div class="flex gap-2"><button type="submit" disabled={adding.busy} class={primary}>{adding.busy ? "Adding…" : "Add to the project"}</button><button type="button" onclick={() => (adding = null)} class={btn}>Cancel</button></div>
        </form>
    {/if}
    {#if !source}
        <div class="p-4 text-sm leading-6 text-zinc-400">
            <p class="font-medium text-zinc-200">Bring the mathematics you are formalizing next to the code.</p>
            <p class="mt-1">Add an arXiv paper or your notes. They are typeset here; select a statement and Eureka drafts it in Lean at your cursor, as a suggestion you review. Each passage stays tied to its declaration, so you can see what is stated, what is proved and what is left.</p>
        </div>
    {:else}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div bind:this={pane} onmouseup={selected} onkeyup={selected} class="tex wb-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[13.5px] leading-6 text-zinc-200">
            {#each parsed as b (b.start)}
                {@const tied = linkAt(b)}
                {#if b.kind === "heading"}
                    <p data-start={b.start} data-end={b.end} class="mt-4 mb-1 font-semibold text-white {b.level === 1 ? 'text-base' : 'text-sm'}">{@html b.html}</p>
                {:else}
                    <div data-start={b.start} data-end={b.end} class="group relative my-2 rounded {b.kind === 'statement' ? 'border-l-2 border-sky-400/50 bg-white/[0.03] py-1.5 pr-2 pl-3' : ''} {tied.length ? 'ring-1 ring-emerald-400/20' : ''}">
                        {#if b.kind === "statement"}<p class="flex items-center gap-2 text-xs font-semibold text-sky-200">{b.label}{#if canWrite && !tied.length}<button type="button" onclick={() => formalize(b)} class="{link} font-normal opacity-0 group-hover:opacity-100 focus:opacity-100">Formalize this</button>{/if}</p>{/if}
                        <div>{@html b.html}</div>
                        {#each tied as l (l.id)}
                            {@const st = status(l.decl)}
                            <p class="mt-1 flex items-center gap-1.5 text-xs"><span class="text-zinc-500">in Lean:</span><button type="button" onclick={() => onjump?.(l)} class="font-mono text-emerald-200 hover:underline {focus}">{l.decl}</button><span class={badge(st.tone)}>{st.text}</span>{#if canWrite}<button type="button" onclick={() => unlink(l)} class="{small} h-5" title="Remove this link">unlink</button>{/if}</p>
                        {/each}
                    </div>
                {/if}
            {/each}
        </div>
        {#if picked && canWrite}
            <button type="button" onmousedown={(e) => e.preventDefault()} onclick={() => formalize()} class="{primary} fixed z-30 shadow-xl" style="left: {Math.min(picked.x, window.innerWidth - 200)}px; top: {picked.y + 6}px">Formalize this passage</button>
        {/if}
    {/if}
</div>

<style>
    .tex :global(.katex-display) { margin: 0.5em 0; overflow-x: auto; overflow-y: hidden; }
    .tex :global(.tex-ref) { color: var(--color-zinc-500, #71717a); font-size: 0.85em; }
    .tex :global(code) { font-size: 0.9em; }
</style>
