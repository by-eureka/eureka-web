<script>
    // The first thing a new user sees in the workbench: say what you want to formalize and
    // Eureka drafts the first Lean project. Also: a small example to try, or an empty project.
    import { createProject } from "../data/projects.js";
    import { addSource, ask, repoCommit } from "../data/repo.js";
    import { arxivId } from "../../lib/lean.js";
    import { toast } from "../lib/stores.svelte.js";
    import { href } from "../lib/router.js";
    import { primary, btn, link, input as inputClass, textarea as textareaClass, small } from "../lib/styles.js";

    let { onclose } = $props();
    let what = $state("");
    let paper = $state("");
    let busy = $state("");
    const IDEAS = [
        "Define what it means for a natural number to be perfect, and state that 6 and 28 are perfect.",
        "State and prove that the sum of the first n odd numbers is n².",
        "State the Cauchy–Schwarz inequality for finite sums of real numbers.",
    ];
    const nameFrom = (text) => (text.trim().split(/\s+/).slice(0, 5).join(" ").replace(/[^\w\s-]/g, "").trim() || "My first project").slice(0, 60);
    const open = (id) => window.location.assign(`${href("workbench")}?project=${id}&eureka=1`);

    async function draft(event) {
        event?.preventDefault();
        const id = paper.trim() ? arxivId(paper) : "";
        if (paper.trim() && !id) { toast("That does not look like an arXiv identifier (like 2401.01234).", { tone: "amber" }); return; }
        if (!what.trim() && !id) { toast("Say what you want to formalize, or give an arXiv paper.", { tone: "amber" }); return; }
        try {
            busy = "Creating your project…";
            const p = await createProject({ name: id ? `arXiv ${id}` : nameFrom(what) });
            let source = null;
            if (id) { busy = "Fetching the paper from arXiv…"; source = (await addSource(p.id, { arxiv: id })).path; }
            busy = "Handing it to Eureka…";
            await ask(p.id, { workflow: id ? "autoformalize" : "draft", prompt: what.trim() || "Formalize the main definitions and the main results of the paper, in order.",
                scope: { kind: "project", path: "Main.lean", source: source ? { path: source, quote: "" } : null } });
            open(p.id);
        } catch (e) { busy = ""; toast(e.message || String(e), { tone: "rose" }); }
    }
    async function example() {
        try {
            busy = "Setting up the example…";
            const p = await createProject({ name: "Doubling (example)" });
            await repoCommit(p.id, [
                { path: "Main.lean", delete: true },
                { path: "Demo/Basic.lean", content: "import Mathlib\n\nnamespace Demo\n\n/-- Twice a natural number. -/\ndef double (n : ℕ) : ℕ := n + n\n\ntheorem double_add (a b : ℕ) : double (a + b) = double a + double b := by\n  sorry\n\nend Demo\n" },
                { path: "Demo/Main.lean", content: "import Demo.Basic\n\nnamespace Demo\n\ntheorem double_even (n : ℕ) : Even (double n) := by\n  sorry\n\nend Demo\n" },
                { path: "sources/notes.tex", content: "\\section{Doubling}\nLet $d(n) = n + n$ for a natural number $n$.\n\n\\begin{theorem}\nFor every $n$, $d(n)$ is even, and\n\\[ d(a+b) = d(a) + d(b). \\]\n\\end{theorem}\n\n\\begin{lemma}[Monotone]\nIf $a \\le b$ then $d(a) \\le d(b)$.\n\\end{lemma}\n" },
            ], { message: "Start the example", base: null });
            open(p.id);
        } catch (e) { busy = ""; toast(e.message || String(e), { tone: "rose" }); }
    }
    async function empty() {
        try { busy = "Creating your project…"; const p = await createProject({ name: "My project" }); open(p.id); }
        catch (e) { busy = ""; toast(e.message || String(e), { tone: "rose" }); }
    }
</script>

<div class="wb-scroll h-full overflow-y-auto bg-ink" role="region" aria-label="Start your first project">
    <div class="mx-auto max-w-2xl px-6 py-10">
        <h1 class="text-xl font-semibold text-white">What would you like to formalize?</h1>
        <p class="mt-2 text-sm leading-6 text-zinc-400">Describe it in your own words, or point to a paper. <span class="eureka font-semibold">Eureka</span> writes the first draft of a Lean project for you: definitions and statements, with the proofs left open. You read the statements, change what is not what you meant, and then ask it to prove them, one <span class="font-mono text-zinc-300">⌘I</span> at a time.</p>
        <form onsubmit={draft} class="mt-5 space-y-3">
            <!-- svelte-ignore a11y_autofocus -->
            <textarea bind:value={what} rows="4" autofocus placeholder="For example: define the doubling map on the natural numbers and state that it is additive and always even." aria-label="What to formalize" class="{textareaClass} font-sans text-sm"></textarea>
            <div class="flex flex-wrap gap-1.5">
                {#each IDEAS as idea}<button type="button" onclick={() => (what = idea)} class="{small} h-auto border border-white/10 py-1 text-left whitespace-normal">{idea}</button>{/each}
            </div>
            <div>
                <label for="welcome-paper" class="block text-xs text-zinc-400">Or start from a paper on arXiv <span class="text-zinc-600">(optional; say above which results matter)</span></label>
                <input id="welcome-paper" bind:value={paper} spellcheck="false" placeholder="2401.01234 or https://arxiv.org/abs/2401.01234" class="mt-1 {inputClass} font-mono" />
            </div>
            <div class="flex flex-wrap items-center gap-3">
                <button type="submit" disabled={!!busy} class="{primary} h-9 px-4">{busy || "Draft my first project"}</button>
                <span class="text-xs text-zinc-500">Takes a few minutes. Nothing is certified until Lean has checked a proof.</span>
            </div>
        </form>
        <div class="mt-8 grid gap-3 border-t border-white/10 pt-5 sm:grid-cols-2">
            <button type="button" onclick={example} disabled={!!busy} class="rounded-lg border border-white/10 p-3 text-left hover:border-white/25"><span class="block text-sm font-medium text-white">Try a small example</span><span class="mt-0.5 block text-xs leading-5 text-zinc-400">Two files, two theorems with a sorry, and a page of notes. Put the cursor on a theorem and press ⌘I.</span></button>
            <button type="button" onclick={empty} disabled={!!busy} class="rounded-lg border border-white/10 p-3 text-left hover:border-white/25"><span class="block text-sm font-medium text-white">I already have Lean</span><span class="mt-0.5 block text-xs leading-5 text-zinc-400">An empty project to paste or upload your files into.</span></button>
        </div>
        <p class="mt-5 text-xs leading-5 text-zinc-500">A project is kept as a git repository on Eureka's server and backed up; every change is a version you can restore. It is private to you unless you share it. <button type="button" onclick={onclose} class={link}>Just show me the editor</button></p>
    </div>
</div>
