<script>
    // Ctrl/Cmd+K: jump to a page, open a tool in the workbench, or run an
    // action. Type to filter; arrows move; Enter chooses; Escape closes.
    import { onMount } from "svelte";
    import { toggleTheme } from "../../lib/theme.svelte.js";
    import { href, navigate } from "../lib/router.js";
    import { catalog, prefs, handoff, savePrefs, auth, signOut } from "../lib/stores.svelte.js";
    import { input as inputClass, kbd } from "../lib/styles.js";
    import { rememberReturn, signInHref } from "../lib/auth.js";

    let { onclose } = $props();
    let q = $state("");
    let index = $state(0);
    let box;

    const PAGES = [
        ["Workbench", "workbench"], ["Runs", "runs"], ["Proofs", "proofs"], ["Files", "files"], ["Projects", "projects"],
        ["Environments", "environments"], ["Docs", "docs"], ["Status", "status"], ["API keys and usage", "api"],
    ];

    const items = $derived.by(() => {
        const out = [];
        for (const [label, name] of PAGES) out.push({ group: "Pages", label, hint: href(name), run: () => navigate(href(name)) });
        out.push({ group: "Pages", label: "Prove with Eureka", hint: href("prove"), run: () => navigate(href("prove")) });
        for (const [name, spec] of Object.entries(catalog.tools ?? {})) {
            out.push({ group: "Tools", label: `Open ${name} in the workbench`, mono: name, hint: spec.description, run: () => { handoff.request = { tool: name, body: { environment: prefs.environment } }; navigate(href("workbench")); } });
            out.push({ group: "Docs", label: `Docs: ${name}`, hint: spec.title, run: () => navigate(href("doc", { slug: `tools/${name}` })) });
        }
        for (const env of catalog.environments ?? []) out.push({ group: "Environments", label: `Use ${env.name}`, hint: env.description, run: () => { prefs.environment = env.name; savePrefs(); } });
        out.push({ group: "Actions", label: prefs.palette ? "Hide symbol palette" : "Show symbol palette", run: () => { prefs.palette = !prefs.palette; savePrefs(); } });
        out.push({ group: "Actions", label: "Toggle theme", run: toggleTheme });
        if (auth.session) out.push({ group: "Actions", label: "Sign out", run: signOut });
        else out.push({ group: "Actions", label: "Sign in", run: () => { rememberReturn(); navigate(signInHref); } });
        return out;
    });

    function score(item, needle) {
        const hay = `${item.label} ${item.mono ?? ""} ${item.hint ?? ""}`.toLowerCase();
        if (!needle) return 1;
        if (hay.includes(needle)) return 3 - (hay.indexOf(needle) > 0 ? 1 : 0);
        // subsequence match
        let i = 0;
        for (const ch of hay) if (ch === needle[i]) i++;
        return i === needle.length ? 1 : 0;
    }
    const visible = $derived.by(() => {
        const needle = q.trim().toLowerCase();
        return items.map((it) => ({ it, s: score(it, needle) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 40).map((x) => x.it);
    });
    $effect(() => { void visible; index = 0; });

    function choose(item) { onclose(); item.run(); }
    function keydown(event) {
        if (event.key === "Escape") { event.preventDefault(); onclose(); }
        else if (event.key === "ArrowDown") { event.preventDefault(); index = Math.min(visible.length - 1, index + 1); }
        else if (event.key === "ArrowUp") { event.preventDefault(); index = Math.max(0, index - 1); }
        else if (event.key === "Enter") { event.preventDefault(); if (visible[index]) choose(visible[index]); }
    }
    onMount(() => {
        const opener = document.activeElement;
        box.focus();
        return () => { if (opener?.isConnected) opener.focus(); };
    });
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="fixed inset-0 z-50 flex items-start justify-center bg-black/60 p-4 pt-[12vh]" role="presentation" onkeydown={keydown} onclick={(e) => { if (e.target === e.currentTarget) onclose(); }}>
    <div role="dialog" aria-modal="true" aria-label="Command palette" tabindex="-1" class="w-full max-w-xl overflow-hidden rounded-lg border border-white/10 bg-ink shadow-2xl shadow-black/50 outline-none">
        <div class="flex items-center gap-2 border-b border-white/10 px-3">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" class="size-4 text-zinc-500" aria-hidden="true"><circle cx="9" cy="9" r="5.5"/><path d="M13 13l4 4"/></svg>
            <input bind:this={box} bind:value={q} type="text" placeholder="Jump to a page, a tool, an environment…" class="h-11 w-full bg-transparent text-sm text-white placeholder:text-zinc-600 focus:outline-none"
                role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={visible[index] ? `palette-${index}` : undefined} aria-autocomplete="list" autocomplete="off" spellcheck="false" />
            <span class={kbd}>esc</span>
        </div>
        <ul id="palette-list" role="listbox" class="wb-scroll max-h-[50vh] overflow-y-auto p-1">
            {#if !visible.length}<li class="px-3 py-6 text-center text-sm text-zinc-500">Nothing matches.</li>{/if}
            {#each visible as item, i (item.label)}
                {#if i === 0 || visible[i - 1].group !== item.group}
                    <li class="px-2 pt-2 pb-0.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase" role="presentation">{item.group}</li>
                {/if}
                <li id="palette-{i}" role="option" aria-selected={i === index}>
                    <button type="button" onclick={() => choose(item)} onmousemove={() => (index = i)}
                        class="flex w-full items-center gap-3 rounded px-2 py-1.5 text-left text-sm {i === index ? 'bg-white/10 text-white' : 'text-zinc-300'}">
                        <span class="min-w-0 flex-1 truncate">{#if item.mono}<span class="font-mono">{item.mono}</span> · {/if}{item.label}</span>
                        {#if item.hint}<span class="hidden max-w-56 truncate text-xs text-zinc-500 sm:inline">{item.hint}</span>{/if}
                    </button>
                </li>
            {/each}
        </ul>
    </div>
</div>
