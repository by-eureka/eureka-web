<script>
    // The workbench's Explorer (VS Code-style): OPEN EDITORS, PROJECTS (each
    // expandable into its file tree, with status dots from the latest snapshot),
    // and FILES (my files in no project). Single click opens a preview tab,
    // double click pins it; "…" (or right-click) on a row opens its actions.
    // Loads its own data (data/explorer.js) and tells the parent through
    // callbacks; the parent owns the tabs.
    import { onDestroy, untrack } from "svelte";
    import Menu from "./Menu.svelte";
    import { loadExplorer, fileStatus, toTree, fuzzy } from "../data/explorer.js";
    import { href } from "../lib/router.js";
    import { auth, environmentInfo, catalog } from "../lib/stores.svelte.js";
    import { describeEnvironment } from "../lib/environment.js";
    import { focus, small, menuItem, badge, input as inputClass, icon } from "../lib/styles.js";
    import { rememberReturn, signInHref } from "../lib/auth.js";

    let {
        tabs = [], activeKey = null, isDirty = () => false, expandProject = null,
        onopen, onactivate, onclose, onnewfile, onnewproject, onanalyze, onaddtoproject, onrename, ondelete, onfork, oncopylink, onloaded,
    } = $props();

    let data = $state({ projects: [], files: [] });
    let loading = $state(false);
    let error = $state("");
    let q = $state("");
    const STORE = "wb.explorer";
    function stored() { try { return JSON.parse(localStorage.getItem(STORE) || "{}") ?? {}; } catch { return {}; } }
    let sections = $state({ open: true, projects: true, files: true, ...(stored().sections ?? {}) });
    let expanded = $state(new Set(stored().expanded ?? []));
    let folders = $state(new Set(stored().folders ?? [])); // collapsed folders, "project:path"
    function persist() { try { localStorage.setItem(STORE, JSON.stringify({ sections, expanded: [...expanded], folders: [...folders] })); } catch { /* storage unavailable */ } }

    let request = 0;
    let loadedFor = null;
    onDestroy(() => { request++; });
    export async function refresh() {
        const mine = ++request;
        const user = auth.session?.user?.id;
        if (!user) return;
        const current = () => mine === request && auth.session?.user?.id === user;
        loading = true;
        try {
            const next = await loadExplorer();
            if (current()) { data = next; error = ""; onloaded?.(next); }
        } catch (e) {
            if (current()) error = e.message || String(e);
        } finally {
            if (current()) loading = false;
        }
    }
    $effect(() => {
        const id = auth.session?.user?.id ?? null;
        if (id === loadedFor) return;
        const previous = loadedFor;
        loadedFor = id;
        untrack(() => {
            request++;
            data = { projects: [], files: [] }; error = ""; loading = false;
            if (previous) onloaded?.(data);
            if (id) refresh();
        });
    });
    $effect(() => {
        const id = expandProject;
        if (id) untrack(() => {
            if (!expanded.has(id)) { expanded = new Set([...expanded, id]); persist(); }
        });
    });

    function toggleProject(id) { const s = new Set(expanded); s.has(id) ? s.delete(id) : s.add(id); expanded = s; persist(); }
    function toggleFolder(key) { const s = new Set(folders); s.has(key) ? s.delete(key) : s.add(key); folders = s; persist(); }
    function toggleSection(name) { sections[name] = !sections[name]; persist(); }
    function collapseAll() { expanded = new Set(); folders = new Set(); sections = { open: true, projects: true, files: true }; persist(); }

    const filtering = $derived(q.trim().length > 0);
    // With a filter, trees flatten to matching paths; without, a tree per project.
    function visibleFiles(files) { return filtering ? files.filter((f) => fuzzy(f.name, q) > 0).sort((a, b) => fuzzy(b.name, q) - fuzzy(a.name, q)) : files; }
    const projectsShown = $derived(data.projects.filter((p) => !filtering || fuzzy(p.name, q) > 0 || p.files.some((f) => fuzzy(f.name, q) > 0)));
    const looseShown = $derived(visibleFiles(data.files));
    const openTab = (f) => tabs.find((t) => t.file?.id === f.id);
    const dot = { emerald: "bg-emerald-400", amber: "bg-amber-300", rose: "bg-rose-400", zinc: "bg-zinc-600" };

    function contextMenu(event) {
        // Right-click opens the row's "…" menu.
        const row = event.currentTarget;
        const more = row.querySelector("[data-more]");
        if (more) { event.preventDefault(); more.click(); }
    }
</script>

{#snippet fileRow(f, project, depth)}
    {@const st = project ? fileStatus(project.summary, f.name) : null}
    {@const open = openTab(f)}
    {@const active = open?.key === activeKey}
    <li role="treeitem" aria-selected={active} aria-label={f.name} data-file-id={f.id} data-project-id={project?.id ?? ""} class="group relative" oncontextmenu={contextMenu}>
        <button type="button" onclick={(event) => onopen?.(f, { preview: event.detail < 2, project })}
            class="flex h-7 w-full items-center gap-1.5 pr-7 text-left text-[13px] hover:bg-white/[0.06] {active ? 'bg-white/10 text-white' : open ? 'text-zinc-100' : 'text-zinc-400'} {focus}" style="padding-left: {10 + depth * 12}px" title="{f.name}{st ? ` · ${st.label}` : ''}">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" class="size-3.5 shrink-0 text-zinc-500" aria-hidden="true"><path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/></svg>
            <span class="min-w-0 flex-1 truncate font-mono {open?.preview ? 'italic' : ''}">{filtering ? f.name : f.name.split("/").pop()}</span>
            {#if open && isDirty(open)}<span class="size-1.5 shrink-0 rounded-full bg-amber-300" aria-label="unsaved"></span>{/if}
            {#if st}<span class="size-1.5 shrink-0 rounded-full {dot[st.tone]}" aria-hidden="true"></span>{/if}
        </button>
        <span class="absolute top-0.5 right-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
            <Menu label="File actions" align="right" width="w-56">
                {#snippet trigger({ open: isOpen })}
                    <button type="button" data-more class="inline-flex size-6 items-center justify-center rounded text-zinc-400 hover:bg-white/10 hover:text-white {focus}" aria-label="Actions for {f.name}" aria-expanded={isOpen}>…</button>
                {/snippet}
                {#snippet children()}
                    <button type="button" role="menuitem" class={menuItem} onclick={() => onopen?.(f, { preview: false, project })}>Open</button>
                    {#if f.user_id === auth.session?.user?.id}
                        <button type="button" role="menuitem" class={menuItem} onclick={() => onrename?.(f)}>Rename…</button>
                        <button type="button" role="menuitem" class={menuItem} onclick={() => ondelete?.(f)}>Delete…</button>
                    {/if}
                    <button type="button" role="menuitem" class={menuItem} onclick={() => onfork?.(f)}>Fork (copy to my files)</button>
                    <button type="button" role="menuitem" class={menuItem} onclick={() => oncopylink?.(f)}>Copy link</button>
                    {#if data.projects.some((p) => (p.role === "owner" || p.role === "editor") && p.id !== project?.id)}
                        <div class="my-1 border-t border-white/10"></div>
                        <p class="px-2 pt-1 pb-0.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Add to project</p>
                        {#each data.projects.filter((p) => (p.role === "owner" || p.role === "editor") && p.id !== project?.id) as p (p.id)}
                            <button type="button" role="menuitem" class="{menuItem} truncate" onclick={() => onaddtoproject?.(f, p)}>{p.name}</button>
                        {/each}
                    {/if}
                {/snippet}
            </Menu>
        </span>
    </li>
{/snippet}

{#snippet treeNodes(nodes, project, depth)}
    {#each nodes as node (node.file ? "f:" + node.file.id : "d:" + node.path)}
        {#if node.file}
            {@render fileRow(node.file, project, depth)}
        {:else}
            {@const key = `${project?.id ?? "files"}:${node.path}`}
            {@const closed = folders.has(key)}
            <li role="treeitem" aria-expanded={!closed} aria-selected="false" aria-label={node.path}>
                <button type="button" onclick={() => toggleFolder(key)} class="flex h-7 w-full items-center gap-1 text-left text-[13px] text-zinc-300 hover:bg-white/[0.06] {focus}" style="padding-left: {10 + depth * 12}px">
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" class="size-3 shrink-0 text-zinc-500 transition-transform {closed ? '' : 'rotate-90'}" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" class="size-3.5 shrink-0 text-sky-300/80" aria-hidden="true"><path d="M2 4.5h4l1.5 1.5H14v7H2z"/></svg>
                    <span class="truncate font-mono">{node.name}</span>
                </button>
                {#if !closed}<ul role="group">{@render treeNodes(node.children, project, depth + 1)}</ul>{/if}
            </li>
        {/if}
    {/each}
{/snippet}

<nav aria-label="Explorer" class="flex min-h-0 flex-col bg-white/[0.015] text-[13px]">
    <div class="flex h-8 items-center gap-0.5 border-b border-white/5 px-2">
        <span class="mr-auto text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">Explorer</span>
        {#if auth.session}
            <button type="button" onclick={() => onnewfile?.(null)} class="{icon} size-6" aria-label="New file" title="New file"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" class="size-3.5" aria-hidden="true"><path d="M4 2.5h5l3 3v8H4z"/><path d="M8 7v4M6 9h4"/></svg></button>
            <button type="button" onclick={() => onnewproject?.()} class="{icon} size-6" aria-label="New project" title="New project"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" class="size-3.5" aria-hidden="true"><path d="M2 4.5h4l1.5 1.5H14v7H2z"/><path d="M8 7.5v4M6 9.5h4"/></svg></button>
            <button type="button" onclick={refresh} class="{icon} size-6" aria-label="Refresh" title="Refresh" disabled={loading}><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" class="size-3.5 {loading ? 'animate-spin' : ''}" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 3v2.5h-2.5"/></svg></button>
            <button type="button" onclick={collapseAll} class="{icon} size-6" aria-label="Collapse all" title="Collapse all"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" class="size-3.5" aria-hidden="true"><path d="M3 5h10M3 8h10M3 11h10"/></svg></button>
        {/if}
    </div>

    {#if !auth.session}
        <div class="p-3 text-xs leading-5 text-zinc-500">
            <p>Sign in to keep files and projects; they show up here, VS Code-style, with the tabs you have open.</p>
            <a href={signInHref} onclick={rememberReturn} class="mt-2 inline-block text-sky-300 underline">Sign in</a>
        </div>
    {:else}
        <div class="px-2 py-1.5"><input type="search" bind:value={q} placeholder="Filter files and projects" class="{inputClass} h-7 text-xs" aria-label="Filter the explorer" /></div>
        {#if error}<p class="px-3 py-1 text-xs text-rose-300" role="alert">{error}</p>{/if}
        <div class="wb-scroll min-h-0 flex-1 overflow-y-auto pb-3">
            <!-- OPEN EDITORS -->
            <section aria-label="Open editors">
                <button type="button" onclick={() => toggleSection("open")} aria-expanded={sections.open} class="flex h-6 w-full items-center gap-1 px-1.5 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase hover:text-white {focus}">
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" class="size-3 transition-transform {sections.open ? 'rotate-90' : ''}" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>Open editors <span class="font-mono text-zinc-600 normal-case">{tabs.length}</span>
                </button>
                {#if sections.open}
                    <ul role="list">
                        {#each tabs as t (t.key)}
                            <li class="group relative">
                                <button type="button" onclick={() => onactivate?.(t.key)} class="flex h-7 w-full items-center gap-1.5 pr-7 pl-5 text-left hover:bg-white/[0.06] {t.key === activeKey ? 'bg-white/10 text-white' : 'text-zinc-300'} {focus}" title={t.name}>
                                    {#if isDirty(t)}<span class="size-1.5 shrink-0 rounded-full bg-amber-300" aria-label="unsaved"></span>{:else}<span class="size-1.5 shrink-0" aria-hidden="true"></span>{/if}
                                    <span class="min-w-0 flex-1 truncate font-mono {t.preview ? 'italic' : ''}">{t.name.split("/").pop()}</span>
                                    {#if t.name.includes("/")}<span class="truncate text-[11px] text-zinc-600">{t.name.slice(0, t.name.lastIndexOf("/"))}</span>{/if}
                                </button>
                                <button type="button" onclick={() => onclose?.(t.key)} class="absolute top-1 right-1.5 inline-flex size-5 items-center justify-center rounded text-zinc-500 opacity-0 group-hover:opacity-100 hover:bg-white/10 hover:text-white focus:opacity-100 {focus}" aria-label="Close {t.name}">×</button>
                            </li>
                        {/each}
                        {#if !tabs.length}<li class="px-5 py-1 text-xs text-zinc-600">Nothing open.</li>{/if}
                    </ul>
                {/if}
            </section>

            <!-- PROJECTS -->
            <section aria-label="Projects" class="mt-1">
                <button type="button" onclick={() => toggleSection("projects")} aria-expanded={sections.projects} class="flex h-6 w-full items-center gap-1 px-1.5 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase hover:text-white {focus}">
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" class="size-3 transition-transform {sections.projects ? 'rotate-90' : ''}" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>Projects <span class="font-mono text-zinc-600 normal-case">{data.projects.length}</span>
                </button>
                {#if sections.projects}
                    <ul role="tree" aria-label="Projects">
                        {#each projectsShown as p (p.id)}
                            {@const isOpen = filtering || expanded.has(p.id)}
                            <li role="treeitem" aria-expanded={isOpen} aria-selected="false" aria-label={p.name} data-project-id={p.id} class="group/project relative">
                                <button type="button" onclick={() => toggleProject(p.id)} class="flex h-7 w-full items-center gap-1 pr-7 pl-2.5 text-left text-zinc-200 hover:bg-white/[0.06] {focus}" title="{p.name} · {p.role}{p.environment ? ` · ${p.environment}${(void catalog.environments, environmentInfo(p.environment)) ? ' (' + describeEnvironment(environmentInfo(p.environment)) + ')' : ''}` : ''}">
                                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" class="size-3 shrink-0 text-zinc-500 transition-transform {isOpen ? 'rotate-90' : ''}" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" class="size-3.5 shrink-0 text-fuchsia-400/80" aria-hidden="true"><path d="M2 4.5h4l1.5 1.5H14v7H2z"/></svg>
                                    <span class="min-w-0 flex-1 truncate font-medium">{p.name}</span>
                                    {#if p.role !== "owner"}<span class={badge(p.role === "editor" ? "sky" : "zinc")}>{p.role}</span>{/if}
                                    {#if p.summary}<span class="font-mono text-[10px] text-zinc-500" title="theorems proved">{p.summary.proved}/{p.summary.theorems}</span>{/if}
                                </button>
                                <span class="absolute top-0.5 right-1 opacity-0 group-hover/project:opacity-100 focus-within:opacity-100">
                                    <Menu label="Project actions" align="right" width="w-56">
                                        {#snippet trigger({ open: menuOpen })}
                                            <button type="button" data-more class="inline-flex size-6 items-center justify-center rounded text-zinc-400 hover:bg-white/10 hover:text-white {focus}" aria-label="Actions for project {p.name}" aria-expanded={menuOpen}>…</button>
                                        {/snippet}
                                        {#snippet children()}
                                            <button type="button" role="menuitem" class={menuItem} onclick={() => p.files.forEach((f, i) => onopen?.(f, { preview: false, project: p, activate: i === 0 }))} disabled={!p.files.length}>Open all files</button>
                                            {#if p.role === "owner" || p.role === "editor"}
                                                <button type="button" role="menuitem" class={menuItem} onclick={() => onnewfile?.(p)}>New file in project…</button>
                                                <button type="button" role="menuitem" class={menuItem} onclick={() => onanalyze?.(p)} disabled={!p.files.length}>Analyze</button>
                                            {/if}
                                            <a href={href("project", { id: p.id })} role="menuitem" class={menuItem}>Project page</a>
                                        {/snippet}
                                    </Menu>
                                </span>
                                {#if isOpen}
                                    <ul role="group">
                                        {#if filtering}
                                            {#each visibleFiles(p.files) as f (f.id)}{@render fileRow(f, p, 1)}{/each}
                                        {:else}
                                            {@render treeNodes(toTree(p.files), p, 1)}
                                        {/if}
                                        {#if !p.files.length}<li class="py-1 pl-7 text-xs text-zinc-600">No files yet.</li>{/if}
                                    </ul>
                                {/if}
                            </li>
                        {/each}
                        {#if !data.projects.length && !loading}<li class="px-3 py-1 text-xs text-zinc-600">No projects. <a href={href("projects")} class="text-sky-300 underline">Create one</a> to analyse files together and share them.</li>{/if}
                    </ul>
                {/if}
            </section>

            <!-- FILES -->
            <section aria-label="Files" class="mt-1">
                <button type="button" onclick={() => toggleSection("files")} aria-expanded={sections.files} class="flex h-6 w-full items-center gap-1 px-1.5 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase hover:text-white {focus}">
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" class="size-3 transition-transform {sections.files ? 'rotate-90' : ''}" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>Files <span class="font-mono text-zinc-600 normal-case">{data.files.length}</span>
                </button>
                {#if sections.files}
                    <ul role="tree" aria-label="Files">
                        {#if filtering}
                            {#each looseShown as f (f.id)}{@render fileRow(f, null, 0)}{/each}
                        {:else}
                            {@render treeNodes(toTree(data.files), null, 0)}
                        {/if}
                        {#if !data.files.length && !loading}<li class="px-3 py-1 text-xs text-zinc-600">{data.projects.length ? "Every saved file is in a project." : "No saved files yet; Ctrl+S saves the editor."}</li>{/if}
                    </ul>
                {/if}
            </section>
            {#if loading}<p class="px-3 py-2 text-xs text-zinc-600" role="status">Loading…</p>{/if}
        </div>
    {/if}
</nav>
