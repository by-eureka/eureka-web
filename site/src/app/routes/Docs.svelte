<script>
    // Docs: the engine's markdown pages (/v1/docs) with a sidebar from
    // pages.json, a table of contents, and "Try this tool" on tool pages.
    import { tick } from "svelte";
    import { getJSON, base } from "../../lib/engine.js";
    import Markdown from "../components/Markdown.svelte";
    import { resolveDocLink, outline } from "../../lib/markdown.js";
    import { catalog, loadCatalog } from "../lib/stores.svelte.js";
    import { encodeShare, httpExampleBody } from "../lib/form.js";
    import { indexDocs, searchDocs } from "../lib/docSearch.js";
    import { href, navigate } from "../lib/router.js";
    import { focus, primary, input as inputClass, link } from "../lib/styles.js";

    import portalMarkdown from "../../../../docs/portal.md?raw";
    import portalSource from "../../../../docs/portal.md?url&no-inline";

    const portalGuide = { slug: "portal", title: outline(portalMarkdown)[0].text, markdown: portalMarkdown };
    let { route } = $props();
    let pages = $state(null);
    let pagesError = $state("");
    let body = $state(null); // markdown of the current page
    let bodyError = $state("");
    let q = $state("");
    let resultsList = $state();
    let searchIndex = $state.raw(null);
    let searchLoading = $state(false);
    let searchError = $state(false);
    const slug = $derived(route.params.slug ?? "index");
    const toolName = $derived(slug.startsWith("tools/") ? slug.slice(6) : null);
    const page = $derived(pages?.find((p) => p.slug === slug) ?? null);
    const toc = $derived(body ? outline(body).filter((h) => h.level === 2) : []);

    const readingOrder = ["index", "setup/quickstart", "portal", "setup/installation", "setup/docker", "environments/index", "guides/verify-a-proof", "setup/python-api", "setup/cli-reference", "setup/configuration", "tools/index"];
    function order(a, b) {
        const rank = (slug) => readingOrder.includes(slug) ? readingOrder.indexOf(slug) : readingOrder.length;
        return rank(a.slug) - rank(b.slug) || a.title.localeCompare(b.title, undefined, { numeric: true });
    }
    const versions = $derived((pages ?? []).filter((p) => p.slug.startsWith("environments/") && p.slug !== "environments/index"));
    const currentVersion = $derived(versions.find((p) => p.slug === slug));
    const groupsForNav = $derived.by(() => {
        const groups = new Map();
        for (const p of pages ?? []) {
            let group = "Get started";
            if (versions.includes(p)) group = "Matching environments";
            else if (p.slug === "changelog") group = "Releases";
            else if (p.slug.includes("troubleshooting")) group = "Troubleshooting";
            else if (p.slug.startsWith("tools/")) group = "Tool reference";
            else if (p.slug.startsWith("guides/") || ["setup/configuration","setup/python-api","setup/cli-reference"].includes(p.slug)) group = "Guides";
            if (!groups.has(group)) groups.set(group, []);
            groups.get(group).push(p);
        }
        return ["Get started", "Matching environments", "Guides", "Tool reference", "Troubleshooting", "Releases"]
            .filter((title) => groups.has(title)).map((title) => ({ title, pages: groups.get(title) }));
    });
    const navPages = $derived(groupsForNav.filter((g) => g.title !== "Matching environments").flatMap((g) => g.pages));
    const sections = $derived(groupsForNav.filter((g) => g.title !== "Matching environments"));
    const titleIndex = $derived(indexDocs(pages ?? []));
    const matches = $derived(searchDocs(searchIndex ?? titleIndex, q));
    const position = $derived(navPages.findIndex((p) => p.slug === slug));

    async function loadPages() {
        try {
            const result = await getJSON("/v1/docs/pages.json");
            pages = [portalGuide, ...(result.pages ?? [])].sort(order);
        } catch (e) {
            pagesError = e.message || String(e);
            pages = [portalGuide];
        }
    }
    async function loadSearch() {
        if (searchIndex || searchLoading) return;
        searchLoading = true;
        searchError = false;
        try {
            const result = await getJSON("/v1/docs/all.json");
            if (!Array.isArray(result?.pages)) throw new Error("Missing pages");
            searchIndex = indexDocs([portalGuide, ...result.pages]);
        } catch { searchError = true; }
        finally { searchLoading = false; }
    }
    function updateSearch(event) {
        q = event.currentTarget.value;
        if (q.trim() && !searchError) loadSearch();
    }
    function searchKey(event) {
        if (event.key === "Escape") q = "";
        if (!q.trim() || !matches.length) return;
        if (event.key === "ArrowDown" || event.key === "Enter") {
            event.preventDefault();
            const first = resultsList?.querySelector("a");
            if (event.key === "ArrowDown") first?.focus();
            else first?.click();
        }
    }
    async function loadBody(s, signal) {
        body = null; bodyError = "";
        try {
            let text = portalMarkdown;
            if (s !== portalGuide.slug) {
                const res = await fetch(`${base()}/v1/docs/raw/${s}.md`, { signal });
                if (!res.ok) throw new Error(res.status === 404 ? "There is no page with this address." : `HTTP ${res.status}`);
                text = await res.text();
            }
            if (signal.aborted) return;
            body = text;
            await tick();
            if (!signal.aborted && location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
        } catch (e) { if (signal.aborted) return; bodyError = e.message || String(e); }
    }
    $effect(() => { if (!pages && !pagesError) { loadPages(); loadCatalog(); } });
    $effect(() => {
        const controller = new AbortController();
        loadBody(slug, controller.signal);
        return () => controller.abort();
    });

    function resolve(target) {
        if (target.startsWith("/v1/")) return base() + target;
        const r = resolveDocLink(slug, target);
        if (!r) return null;
        if (r.startsWith("#")) return r;
        const [path, anchor] = r.split("#");
        return href("doc", { slug: path }) + (anchor ? `#${anchor}` : "");
    }
    const environmentId = $derived(currentVersion?.slug.slice("environments/".length));
    const proof = $derived(body?.match(/^```lean\n([\s\S]*?)\n```/m)?.[1]);
    function workbenchExample(tool, body) {
        // Sign-in restores the path and query, so keep the public example there.
        return href("workbench") + encodeShare(tool, body).replace(/^#/, "?");
    }
    const toolExample = $derived(httpExampleBody(catalog.tools?.[toolName]));
    const canRunExample = $derived(toolExample && catalog.environments?.some((e) => e.name === toolExample.environment));
</script>

<svelte:head><title>{page?.title ?? "Documentation"} · Eureka Engine</title></svelte:head>
<div class="mx-auto grid max-w-[90rem] gap-8 px-4 py-6 sm:px-7 lg:grid-cols-[14rem_minmax(0,1fr)_11rem] xl:gap-12">
    <nav aria-label="Documentation pages" class="min-w-0 space-y-4 lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:self-start lg:overflow-y-auto lg:pr-2">
        <label class="block text-xs font-semibold text-zinc-400" for="docs-version">Environment guide</label>
        <select id="docs-version" class={inputClass} value={currentVersion?.slug ?? ""} onchange={(e) => navigate(href("doc", { slug: e.currentTarget.value || "environments/index" }))}>
            <option value="">Choose an environment</option>
            {#each versions as version}<option value={version.slug}>{version.title}</option>{/each}
        </select>
        <input type="search" value={q} oninput={updateSearch} onkeydown={searchKey} placeholder="Search the docs" class={inputClass} aria-label="Search the docs" />
        {#if pagesError}
            <p class="text-sm text-rose-300" role="alert">Engine guides unavailable. {pagesError}</p>
        {/if}
        {#if !pages}
            <p class="text-sm text-zinc-400">Loading guides…</p>
        {:else if q.trim()}
            <div class="space-y-2">
                <p class="text-xs text-zinc-400" role="status">
                    {#if searchLoading}Searching page text…{:else if searchError}Page text unavailable. Showing title matches.{:else if matches.length}{matches.length} {matches.length === 1 ? "result" : "results"}{:else}No matching pages.{/if}
                </p>
                {#if searchError}<button type="button" class={link} onclick={loadSearch}>Retry search</button>{/if}
                <ul bind:this={resultsList} aria-label="Search results" class="max-h-80 overflow-y-auto lg:max-h-none">
                    {#each matches as m (m.slug)}
                        <li><a href={href("doc", { slug: m.slug }) + (m.anchor ? "#" + m.anchor : "")}
                            onclick={(e) => { if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) q = ""; }}
                            class="block rounded px-2 py-2 text-sm hover:bg-white/5 {focus}">
                            <span class="block font-medium text-zinc-200">{m.title}</span>
                            {#if m.heading}<span class="block text-xs text-sky-300">{m.heading}</span>{/if}
                            {#if m.snippet}<span class="mt-0.5 block break-words text-xs text-zinc-400">{m.snippet}</span>{/if}
                        </a></li>
                    {/each}
                </ul>
            </div>
        {:else}
            <div class="hidden lg:block">
                {#each sections as section}
                    <div class="mb-5">
                        <p class="mb-1 px-2 text-xs font-semibold text-zinc-300">{section.title}</p>
                        <ul>
                            {#each section.pages as p (p.slug)}
                                <li><a href={href("doc", { slug: p.slug })} aria-current={p.slug === slug ? "page" : undefined} class="block rounded px-2 py-1 text-sm {p.slug === slug ? 'bg-sky-400/10 text-sky-200' : 'text-zinc-400 hover:text-white'} {focus}">{p.title}</a></li>
                            {/each}
                        </ul>
                    </div>
                {/each}
            </div>
            <select aria-label="Browse documentation" class="{inputClass} lg:hidden" value={currentVersion ? "environments/index" : slug} onchange={(e) => navigate(href("doc", { slug: e.currentTarget.value }))}>
                {#each sections as section}<optgroup label={section.title}>{#each section.pages as p}<option value={p.slug}>{p.title}</option>{/each}</optgroup>{/each}
            </select>
        {/if}
    </nav>

    <article class="min-w-0">
        <div class="mb-5 flex flex-wrap items-center gap-2 text-xs text-zinc-400" aria-label="Breadcrumb">
            <a class={link} href={href("docs")}>Engine docs</a>
            {#if currentVersion}<span>/</span><a class={link} href={href("doc", { slug: "environments/index" })}>Environments</a>{/if}
            {#if page && slug !== "index"}<span>/</span><span>{page.title}</span>{/if}
        </div>
        {#if toolExample && catalog.environments}
            <div class="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-white/10 bg-white/[0.02] p-3">
                <p class="text-sm text-zinc-300">Example environment · <code class="font-mono text-zinc-100">{toolExample.environment}</code></p>
                {#if canRunExample}
                    <a href={workbenchExample(toolName, toolExample)} class="{primary} ml-auto">Try this tool</a>
                {:else}
                    <a href={href("doc", {slug:"environments/index"})} class="{link} ml-auto">Example worker unavailable · Find an environment</a>
                {/if}
            </div>
        {/if}
        {#if bodyError}
            <div class="rounded-lg border border-rose-400/30 bg-rose-400/[0.06] p-4" role="alert"><h1 class="text-sm font-semibold text-rose-200">Page not available</h1><p class="mt-1 text-sm text-rose-200/90">{bodyError}</p><a href={href("docs")} class="mt-2 inline-block text-sm {link}">All pages</a></div>
        {:else if body === null}
            <div class="space-y-3"><div class="wb-skeleton h-8 w-1/2"></div><div class="wb-skeleton h-4 w-full"></div><div class="wb-skeleton h-4 w-5/6"></div><div class="wb-skeleton h-32 w-full"></div></div>
        {:else}
            <Markdown source={body} compact={false} resolveLink={resolve} />
            {#if currentVersion && proof && catalog.environments?.some((e) => e.name === environmentId)}
                <a class="{primary} mt-6" href={workbenchExample("check", { environment: environmentId, content: proof })}>Open this proof in the workbench</a>
            {/if}
            <footer class="mt-10 space-y-4 border-t border-white/10 pt-5 text-sm">
                {#if position >= 0}
                    <nav aria-label="Adjacent pages" class="flex flex-wrap justify-between gap-4">
                        {#if position > 0}<a class={link} href={href("doc", { slug: navPages[position-1].slug })}>← {navPages[position-1].title}</a>{/if}
                        {#if navPages[position+1]}<a class="{link} ml-auto" href={href("doc", { slug: navPages[position+1].slug })}>{navPages[position+1].title} →</a>{/if}
                    </nav>
                {/if}
                <a class="text-xs text-zinc-400 underline" href={slug === portalGuide.slug ? portalSource : `${base()}/v1/docs/raw/${slug}.md`}>View Markdown</a>
            </footer>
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
