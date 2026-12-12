<script>
    // Projects: named sets of saved files analysed into snapshots. Create,
    // rename, delete, choose files, analyse; a row opens the dashboard.
    import EmptyState from "../components/EmptyState.svelte";
    import EnvName from "../components/EnvName.svelte";
    import Modal from "../components/Modal.svelte";
    import { auth, toast, prefs, catalog, loadCatalog, projectAnalysisEnvironment } from "../lib/stores.svelte.js";
    import { onMount, untrack } from "svelte";
    import { db } from "../../lib/supabase.js";
    import { startRepository, listProjects, createProject, updateProject, deleteProject, latestSummaries, fileCounts, projectFiles, analyzeProject } from "../data/projects.js";
    import { listFileNames } from "../data/files.js";
    import { myMemberships } from "../data/collab.js";
    import { href, navigate } from "../lib/router.js";
    import { ago, when, percent, plural } from "../lib/format.js";
    import { btn, primary, danger, input as inputClass, textarea as textareaClass, select as selectClass, checkbox, badge, th, td, small, focus } from "../lib/styles.js";

    let projects = $state(null);
    let memberships = $state(new Map()); // project id -> my role, for projects shared with me
    let summaries = $state(new Map());
    let counts = $state(new Map()); // project id -> number of files
    const mine = $derived((projects ?? []).filter((p) => p.user_id === auth.session?.user?.id));
    const shared = $derived((projects ?? []).filter((p) => p.user_id !== auth.session?.user?.id && memberships.has(p.id)));
    let error = $state("");
    let editing = $state(null); // {id?, name, description, environment, fileIds}
    let allFiles = $state([]);
    let analyzing = $state(null); // {id, progress}
    let saving = $state(false);
    let formError = $state("");
    let loadVersion = 0, editorVersion = 0, analysisVersion = 0;
    const account = $derived(auth.session?.user?.id);

    async function load() {
        const version = ++loadVersion, user = account;
        try {
            const [all, roles] = await Promise.all([listProjects(), myMemberships()]);
            if (version !== loadVersion) return;
            const visible = all.filter(p => p.user_id === user || roles.has(p.id));
            const ids = visible.map(p => p.id);
            const [s, c] = await Promise.all([latestSummaries(ids), fileCounts(ids)]);
            if (version !== loadVersion) return;
            memberships = roles; summaries = s; counts = c; projects = visible;
            error = "";
        } catch (e) {
            if (version === loadVersion) error = e.message || String(e);
        }
    }
    $effect(() => {
        const user = account;
        projects = null; error = ""; editing = null; saving = false; analyzing = null;
        if (user) untrack(() => { load(); loadCatalog(); });
        return () => { loadVersion++; editorVersion++; analysisVersion++; };
    });
    // Collaborators' changes (files attached, analyses, invitations) have no realtime
    // channel for files and snapshots, so the list refreshes when the tab comes back
    // into view, every 30 s while visible, and when my memberships change.
    onMount(() => {
        const onVisible = () => { if (document.visibilityState === "visible" && auth.session) load(); };
        document.addEventListener("visibilitychange", onVisible);
        window.addEventListener("focus", onVisible);
        const poll = setInterval(() => { if (document.visibilityState === "visible" && auth.session && !analyzing) load(); }, 30000);
        const channel = db.channel("my-memberships").on("postgres_changes", { event: "*", schema: "public", table: "engine_project_members" }, () => { if (auth.session) load(); }).subscribe();
        return () => { document.removeEventListener("visibilitychange", onVisible); window.removeEventListener("focus", onVisible); clearInterval(poll); db.removeChannel(channel); };
    });

    async function openEditor(p = null) {
        const version = ++editorVersion;
        formError = "";
        if (p) {
            editing = { id: p.id, previousName: p.name, name: p.name, description: p.description, environment: p.environment ?? prefs.environment };
            return;
        }
        try {
            const files = await listFileNames();
            if (version !== editorVersion) return;
            allFiles = files;
        } catch (e) {
            if (version !== editorVersion) return;
            allFiles = [];
            toast(e.message, { tone: "rose" });
        }
        editing = { requestId: crypto.randomUUID(), name: "", description: "", environment: prefs.environment, fileIds: [] };
    }
    function closeEditor() {
        if (saving) return;
        editorVersion++;
        editing = null;
    }
    function resumeSetup(project) {
        editorVersion++;
        formError = "";
        editing = { project };
    }
    async function submit(event) {
        event.preventDefault();
        const draft = editing;
        if (!draft || saving || (!draft.project && !draft.name.trim())) return;
        saving = true; formError = "";
        const version = editorVersion;
        try {
            if (!draft.project) {
                const details = { name: draft.name.trim(), description: draft.description, environment: draft.environment };
                if (draft.id) await updateProject(draft.id, details, { previousName: draft.previousName });
                else draft.project = await createProject(details, { id: draft.requestId, fileIds: [...draft.fileIds], init: false });
            }
            if (version !== editorVersion) return;
            if (draft.project) await startRepository(draft.project);
            if (version !== editorVersion) return;
            editing = null;
            if (draft.project) toast("Project ready. Open it in the workbench.", { tone: "emerald", timeout: 6000,
                action: { label: "Open", run: () => navigate(href("workbench") + "?project=" + draft.project.id) } });
            else toast("Saved", { tone: "emerald", timeout: 1500 });
            void load();
        } catch (e) {
            if (version === editorVersion) {
                formError = e.message || String(e);
                if (draft.project) void load();
            }
        } finally {
            if (version === editorVersion) saving = false;
        }
    }
    async function remove(p) {
        if (!confirm(`Delete project “${p.name}”? Its snapshots are deleted too; the files stay.`)) return;
        try { await deleteProject(p.id); await load(); } catch (e) { toast(e.message, { tone: "rose" }); }
    }
    async function analyze(p) {
        if (analyzing) return;
        const version = ++analysisVersion;
        const progress = value => { if (version === analysisVersion) analyzing = { id: p.id, progress: value }; };
        progress({ index: 0, total: 0, file: "", step: "loading files" });
        try {
            const files = await projectFiles(p.id);
            if (version !== analysisVersion) return;
            if (!files.length) { toast("Add files to the project first.", { tone: "amber" }); return; }
            const env = await projectAnalysisEnvironment(p.environment);
            if (version !== analysisVersion) return;
            await analyzeProject(p, files, env, progress);
            if (version !== analysisVersion) return;
            toast("Snapshot taken", { tone: "emerald" });
            void load();
        } catch (e) {
            if (version === analysisVersion) toast(`Analysis failed: ${e.message}`, { tone: "rose" });
        } finally {
            if (version === analysisVersion) analyzing = null;
        }
    }
    function moveFile(i, d) {
        const ids = [...editing.fileIds];
        const j = i + d;
        if (j < 0 || j >= ids.length) return;
        [ids[i], ids[j]] = [ids[j], ids[i]];
        editing.fileIds = ids;
    }
</script>

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6">
    <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
            <h1 class="text-lg font-semibold text-white">Projects</h1>
            <p class="mt-0.5 max-w-3xl text-sm leading-6 text-zinc-500">A project is a set of your saved files analysed together: every declaration with its status (proved, sorry, error), docstring, statement and dependencies, as a table, a dependency graph and a blueprint you can share read-only by link. The structure of the work, not a markdown file about it.</p>
        </div>
        {#if auth.session}<span class="flex items-center gap-2"><button type="button" onclick={() => load()} class={btn} title="Reload the list">Refresh</button><button type="button" onclick={() => openEditor()} class={primary}>New project</button></span>{/if}
    </div>

    {#if auth.session === undefined}
        <div class="mt-5 space-y-1.5">{#each [1, 2, 3] as _}<div class="wb-skeleton h-12"></div>{/each}</div>
    {:else if !auth.session}
        <div class="mt-8"><EmptyState title="Projects belong to an account" body="Sign in, save a few files, then group them into a project and press Analyze to get the blueprint." signIn /></div>
    {:else if error}
        <p class="mt-4 rounded-md border border-rose-400/30 bg-rose-400/[0.06] p-3 text-sm text-rose-200" role="alert">{error}</p>
    {:else if projects === null}
        <div class="mt-5 space-y-1.5">{#each [1, 2, 3] as _}<div class="wb-skeleton h-12"></div>{/each}</div>
    {:else if !projects.length}
        <div class="mt-6"><EmptyState title="No projects yet" body="Create one, pick the files that belong together, and analyse. Each analysis is a snapshot, so progress between them is visible."><button type="button" onclick={() => openEditor()} class={primary}>New project</button><a href={href("files")} class={btn}>Your files</a></EmptyState></div>
    {:else}
        {#snippet table(list, owned)}
        <div class="mt-3 overflow-x-auto rounded-lg border border-white/10">
            <table class="w-full min-w-[52rem] text-sm">
                <thead class="bg-white/[0.03]"><tr><th class={th}>Project</th><th class="{th} text-right">Files</th><th class="{th} w-64">Progress</th><th class={th}>Last snapshot</th><th class={th}>{owned ? "Sharing" : "Your role"}</th><th class={th}><span class="sr-only">Actions</span></th></tr></thead>
                <tbody class="divide-y divide-white/5">
                    {#each list as p (p.id)}
                        {@const snapshot = summaries.get(p.id)}
                        {@const s = snapshot?.summary}
                        {@const busy = analyzing?.id === p.id}
                        {@const myRole = owned ? "owner" : memberships.get(p.id)}
                        <tr class="cursor-pointer hover:bg-white/[0.04]" onclick={(e) => { if (!e.target.closest("button, a")) navigate(href("project", { id: p.id })); }}>
                            <td class="{td} py-2"><a href={href("project", { id: p.id })} class="font-medium text-zinc-100 hover:text-white {focus}">{p.name}</a>{#if p.description}<p class="mt-0.5 line-clamp-1 text-xs text-zinc-500">{p.description}</p>{/if}{#if p.environment}<p class="mt-0.5 text-xs text-zinc-500"><EnvName name={p.environment} /></p>{/if}</td>
                            <td class="{td} py-2 text-right font-mono text-xs">{counts.get(p.id) ?? p.engine_project_files?.length ?? 0}</td>
                            <td class="{td} py-2">
                                {#if s}
                                    <div class="flex items-center gap-2 text-xs">
                                        <div class="h-2 flex-1 overflow-hidden rounded-full bg-white/5" role="img" aria-label="{s.proved} of {s.theorems} theorems proved">
                                            <div class="flex h-full"><div class="bg-emerald-400/80" style="width:{percent(s.proved, s.theorems)}%"></div><div class="bg-amber-300/80" style="width:{percent(s.sorries, s.theorems)}%"></div><div class="bg-rose-400/80" style="width:{percent(s.errors, s.theorems)}%"></div></div>
                                        </div>
                                        <span class="font-mono text-zinc-400">{s.proved}/{s.theorems}</span>
                                    </div>
                                {:else if busy}
                                    <span class="text-xs text-sky-300">{analyzing.progress.step}{analyzing.progress.total ? ` · ${analyzing.progress.index + 1}/${analyzing.progress.total} ${analyzing.progress.file}` : ""}</span>
                                {:else}<span class="text-xs text-zinc-500">not analysed</span>{/if}
                            </td>
                            <td class="{td} py-2 text-xs text-zinc-400" title={snapshot?.created_at ? when(snapshot.created_at) : ""}>{snapshot?.created_at ? ago(snapshot.created_at) : "—"}</td>
                            <td class="{td} py-2">{#if !owned}<span class={badge(myRole === "editor" ? "sky" : "zinc")}>{myRole}</span>{:else if p.is_public}<a href={href("project_public", { id: p.id })} class={badge("sky")}>public</a>{:else}<span class={badge("zinc")}>private</span>{/if}</td>
                            <td class="{td} py-2 text-right whitespace-nowrap">
                                {#if myRole === "owner" || myRole === "editor"}<button type="button" onclick={() => analyze(p)} disabled={!!analyzing} class={small}>{busy ? "Analysing…" : "Analyze now"}</button>{/if}
                                {#if owned}<a href={href("project", { id: p.id }) + "?view=files"} class={small} title="Add files to the project">+ file</a>
                                {#if !p.repo_ready}<button type="button" onclick={() => resumeSetup(p)} class={small}>Set up Git</button>{/if}
                                <button type="button" onclick={() => openEditor(p)} class={small}>Edit</button>
                                <button type="button" onclick={() => remove(p)} class="{small} hover:text-rose-300">Delete</button>{/if}
                            </td>
                        </tr>
                    {/each}
                </tbody>
            </table>
        </div>
        {/snippet}
        <h2 class="mt-5 text-sm font-semibold text-white">Your projects <span class="text-xs font-normal text-zinc-500">{mine.length}</span></h2>
        {#if mine.length}{@render table(mine, true)}{:else}<p class="mt-2 text-sm text-zinc-500">You own no projects yet.</p>{/if}
        {#if shared.length}
            <h2 class="mt-8 text-sm font-semibold text-white">Shared with you <span class="text-xs font-normal text-zinc-500">{shared.length}</span></h2>
            {@render table(shared, false)}
        {/if}
    {/if}
</div>

{#if editing}
    <Modal title={editing.project ? "Set up Git" : editing.id ? "Edit project" : "New project"} onclose={closeEditor}>
        <form onsubmit={submit} class="space-y-4">
            {#if editing.project}
                <p class="text-sm text-zinc-300">Finish Git setup for {editing.project.name}. The project and its selected files are saved.</p>
            {:else}
                <fieldset disabled={saving} class="space-y-4">
                    <div><label for="p-name" class="block text-sm text-zinc-300">Name</label><input id="p-name" type="text" bind:value={editing.name} class="mt-1 {inputClass}" maxlength="200" required /></div>
                    <div><label for="p-desc" class="block text-sm text-zinc-300">Description <span class="text-zinc-500">(optional)</span></label><textarea id="p-desc" bind:value={editing.description} rows="2" class="mt-1 {textareaClass} font-sans"></textarea></div>
                    <div><label for="p-env" class="block text-sm text-zinc-300">Environment for analysis</label><select id="p-env" bind:value={editing.environment} class="mt-1 {selectClass} font-mono text-xs">{#each catalog.environments ?? [] as e}<option value={e.name}>{e.name}</option>{/each}</select></div>
                    {#if !editing.id}
                        <p class="rounded-md bg-white/[0.03] p-2 text-xs leading-5 text-zinc-400">Selected files become the first Git version of this project. The project is private to you and the people you invite unless you make it public.</p>
                        <fieldset>
                            <legend class="text-sm text-zinc-300">Start from saved files <span class="text-zinc-500">({plural(editing.fileIds.length, "chosen file")}, in order)</span></legend>
                            {#if !allFiles.length}
                                <p class="mt-1 text-xs text-zinc-500">No saved files yet. Save some from the workbench first.</p>
                            {:else}
                                <ul class="mt-1 max-h-48 divide-y divide-white/5 overflow-auto rounded-md border border-white/10">
                                    {#each [...editing.fileIds.map((id) => allFiles.find((f) => f.id === id)).filter(Boolean), ...allFiles.filter((f) => !editing.fileIds.includes(f.id))] as f (f.id)}
                                        {@const i = editing.fileIds.indexOf(f.id)}
                                        <li class="flex items-center gap-2 px-2 py-1 text-sm">
                                            <input type="checkbox" id="pick-{f.id}" class={checkbox} checked={i >= 0} onchange={() => (editing.fileIds = i >= 0 ? editing.fileIds.filter((x) => x !== f.id) : [...editing.fileIds, f.id])} aria-label="Include {f.name}" />
                                            <label for="pick-{f.id}" class="min-w-0 flex-1 cursor-pointer truncate font-mono text-xs text-zinc-200">{f.name}</label>
                                            {#if i >= 0}
                                                <button type="button" onclick={() => moveFile(i, -1)} class={small} aria-label="Move up">↑</button>
                                                <button type="button" onclick={() => moveFile(i, 1)} class={small} aria-label="Move down">↓</button>
                                            {/if}
                                        </li>
                                    {/each}
                                </ul>
                            {/if}
                        </fieldset>
                    {/if}
                </fieldset>
            {/if}
            {#if formError}<p role="alert" class="text-sm text-rose-300">{formError}</p>{/if}
            <div class="flex justify-end gap-2"><button type="button" onclick={closeEditor} class={btn} disabled={saving}>Cancel</button><button type="submit" class={primary} disabled={saving || (!editing.project && !editing.name.trim())}>{editing.project ? (formError ? "Retry Git setup" : "Set up Git") : editing.id ? "Save" : "Create"}</button></div>
        </form>
    </Modal>
{/if}
