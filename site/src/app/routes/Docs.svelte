<script>
    // Docs: the engine's markdown pages (/v1/docs) with a sidebar from
    // pages.json, a table of contents, and "Try this tool" on tool pages.
    import { getJSON, base } from "../../lib/engine.js";
    import Markdown from "../components/Markdown.svelte";
    import { resolveDocLink, outline } from "../../lib/markdown.js";
    import { catalog, loadCatalog, prefs, handoff } from "../lib/stores.svelte.js";
    import { exampleBody } from "../lib/form.js";
    import { href, navigate } from "../lib/router.js";
    import { focus, primary, btn, input as inputClass, link } from "../lib/styles.js";

    let { route } = $props();
    let pages = $state(null);
    let pagesError = $state("");
    let body = $state(null); // markdown of the current page
    let bodyError = $state("");
    let q = $state("");
    const slug = $derived(route.params.slug ?? "index");
    const toolName = $derived(slug.startsWith("tools/") ? slug.slice(6) : null);
    const page = $derived(pages?.find((p) => p.slug === slug) ?? null);
    const toc = $derived(body ? outline(body).filter((h) => h.level === 2) : []);

    const SECTIONS = [["Start here", (p) => p.slug === "index" || p.slug.startsWith("setup/")], ["Tools", (p) => p.slug.startsWith("tools/")], ["More", () => true]];
    const grouped = $derived.by(() => {
        if (!pages) return [];
        const seen = new Set();
        const needle = q.trim().toLowerCase();
        return SECTIONS.map(([title, test]) => ({ title, pages: pages.filter((p) => !seen.has(p.slug) && test(p) && seen.add(p.slug) && (!needle || p.title.toLowerCase().includes(needle) || p.slug.includes(needle))) })).filter((s) => s.pages.length);
    });

    async function loadPages() {
        try { const r = await getJSON("/v1/docs/pages.json"); pages = (r?.pages ?? []).sort((a, b) => (a.slug === "index" ? -1 : b.slug === "index" ? 1 : a.slug.localeCompare(b.slug))); }
        catch (e) { pagesError = e.message || String(e); }
    }
    async function loadBody(s) {
        body = null; bodyError = "";
        try {
            const res = await fetch(`${base()}/v1/docs/raw/${s}.md`);
            if (!res.ok) throw new Error(res.status === 404 ? "There is no page with this address." : `HTTP ${res.status}`);
            body = await res.text();
            queueMicrotask(() => { if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView(); });
        } catch (e) { bodyError = e.message || String(e); }
    }
    $effect(() => { if (!pages && !pagesError) { loadPages(); loadCatalog(); } });
    $effect(() => { loadBody(slug); });

    function resolve(target) {
        const r = resolveDocLink(slug, target);
        if (!r) return null;
        if (r.startsWith("#")) return r;
        const [path, anchor] = r.split("#");
        return href("doc", { slug: path }) + (anchor ? `#${anchor}` : "");
    }
    function tryTool() {
        const spec = catalog.tools?.[toolName];
        const example = exampleBody(spec) ?? { environment: prefs.environment };
        handoff.request = { tool: toolName, body: { ...example, environment: catalog.environments?.some((e) => e.name === example.environment) ? example.environment : prefs.environment } };
        navigate(href("workbench"));
    }
</script>

<div class="mx-auto grid max-w-screen-2xl gap-6 px-4 py-5 sm:px-6 lg:grid-cols-[14rem_minmax(0,1fr)_12rem]">
    <nav aria-label="Documentation pages" class="lg:sticky lg:top-16 lg:self-start">
        <input type="search" bind:value={q} placeholder="Filter pages" class="{inputClass} mb-3" aria-label="Filter pages" />
        {#if pagesError}
            <p class="text-sm text-rose-300" role="alert">{pagesError}</p>
        {:else if !pages}
            <div class="space-y-2">{#each [1, 2, 3, 4, 5, 6] as _}<div class="wb-skeleton h-6"></div>{/each}</div>
        {:else}
            <div class="flex gap-4 overflow-x-auto lg:block">
                {#each grouped as section}
                    <div class="shrink-0 lg:mb-4">
                        <p class="mb-1 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{section.title}</p>
                        <ul>
                            {#each section.pages as p (p.slug)}
                                <li><a href={href("doc", { slug: p.slug })} aria-current={p.slug === slug ? "page" : undefined} class="block rounded px-2 py-1 text-sm {p.slug === slug ? 'bg-white/10 text-white' : 'text-zinc-400 hover:text-white'} {p.slug.startsWith('tools/') ? 'font-mono text-[13px]' : ''} {focus}">{p.title}</a></li>
                            {/each}
                        </ul>
                    </div>
                {/each}
            </div>
        {/if}
    </nav>

    <article class="min-w-0">
        {#if toolName && catalog.tools?.[toolName]}
            <div class="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-white/10 bg-white/[0.02] p-3">
                <p class="text-sm text-zinc-300">Try <code class="font-mono text-zinc-100">{toolName}</code> on {exampleBody(catalog.tools[toolName]) ? "its example" : "your file"} in the workbench.</p>
                <button type="button" onclick={tryTool} class="{primary} ml-auto">Try this tool</button>
            </div>
        {/if}
        {#if bodyError}
            <div class="rounded-lg border border-rose-400/30 bg-rose-400/[0.06] p-4" role="alert"><h1 class="text-sm font-semibold text-rose-200">Page not available</h1><p class="mt-1 text-sm text-rose-200/90">{bodyError}</p><a href={href("docs")} class="mt-2 inline-block text-sm {link}">All pages</a></div>
        {:else if body === null}
            <div class="space-y-3"><div class="wb-skeleton h-8 w-1/2"></div><div class="wb-skeleton h-4 w-full"></div><div class="wb-skeleton h-4 w-5/6"></div><div class="wb-skeleton h-32 w-full"></div></div>
        {:else}
            <Markdown source={body} compact={false} resolveLink={resolve} />
            <p class="mt-10 border-t border-white/10 pt-4 text-xs text-zinc-500">Source: <a href="{base()}/v1/docs/raw/{slug}.md" target="_blank" rel="noreferrer" class={link}>{slug}.md</a>{#if pages}{@const i = pages.findIndex((p) => p.slug === slug)}{#if pages[i + 1]} · Next: <a href={href("doc", { slug: pages[i + 1].slug })} class={link}>{pages[i + 1].title}</a>{/if}{/if}</p>
        {/if}
    </article>

    <aside class="hidden lg:sticky lg:top-16 lg:block lg:self-start" aria-label="On this page">
        {#if toc.length > 1}
            <p class="mb-1 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">On this page</p>
            <ul class="space-y-0.5 border-l border-white/10">
                {#each toc as h}<li><a href="#{h.id}" class="block border-l border-transparent px-3 py-0.5 text-xs text-zinc-400 hover:border-white/40 hover:text-white {focus}" onclick={(e) => { e.preventDefault(); document.getElementById(h.id)?.scrollIntoView({ behavior: "smooth" }); history.replaceState(null, "", `#${h.id}`); }}>{h.text}</a></li>{/each}
            </ul>
        {/if}
    </aside>
</div>
