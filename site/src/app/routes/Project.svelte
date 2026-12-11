<script>
    // The project page: a formalization shared as structure. Progress header,
    // then tabs like a pull request's: Declarations (table + side panel with the
    // notes thread and claims), Graph, Blueprint, Activity (the change feed,
    // live), People (members, invitations), Snapshots. Serves
    // /app/projects/<id> for owners and members and /app/p/<id> read-only for
    // anyone when the project is public.
    import { getAbortSignal, untrack } from "svelte";
    import DepGraph from "../components/DepGraph.svelte";
    import Markdown from "../components/Markdown.svelte";
    import CodeBlock from "../components/CodeBlock.svelte";
    import EmptyState from "../components/EmptyState.svelte";
    import EnvName from "../components/EnvName.svelte";
    import Modal from "../components/Modal.svelte";
    import { auth, toast, prefs, catalog, loadCatalog, handoff, projectAnalysisEnvironment } from "../lib/stores.svelte.js";
    import { getProject, projectFiles, latestSnapshot, listSnapshots, getSnapshot, analyzeProject, updateProject, addSelectedFiles, createAttachedFile, createProjectFile, removeProjectFile } from "../data/projects.js";
    import { listFileNames, deleteFile } from "../data/files.js";
    import { listMembers, inviteMember, setMemberRole, removeMember, roleOf, listNotes, addNote, setNoteStatus, deleteNote, listEvents, subscribeProject, me, myEmail } from "../data/collab.js";
    import { dependents as dependentsOf, blueprintMarkdown, diffSnapshots } from "../lib/blueprint.js";
    import { href, navigate } from "../lib/router.js";
    import { ago, when, percent, plural, download, copyText } from "../lib/format.js";
    import { btn, primary, input as inputClass, select as selectClass, textarea as textareaClass, badge, card, th, td, small, focus, link, icon } from "../lib/styles.js";

    let { route } = $props();
    const publicView = $derived(route.name === "project_public");
    let project = $state(undefined); // undefined loading, null missing
    let files = $state([]);
    let snapshot = $state(undefined);
    let history = $state([]);
    let compare = $state(null);
    let members = $state([]);
    let notes = $state([]);
    let events = $state([]);
    let error = $state("");
    let view = $state("table"); // table | graph | blueprint | activity | people | history
    let filters = $state({ kind: "", status: "", file: "", q: "", claimed: "" });
    let selected = $state(null); // declaration name shown in the side panel
    let analyzing = $state(null);
    let changingVisibility = $state(false);
    let projectSignal;
    let comparisonRequest = 0;

    // -- roles ---------------------------------------------------------------------
    const role = $derived(publicView ? null : roleOf(project, members)); // owner | editor | viewer | null
    const isOwner = $derived(role === "owner");
    const canEdit = $derived(role === "owner" || role === "editor");
    const canNote = $derived(!!role && !publicView);

    // -- derived data ---------------------------------------------------------------
    const declarations = $derived(snapshot?.declarations ?? []);
    const summary = $derived(snapshot?.summary ?? null);
    const dependents = $derived(dependentsOf(declarations));
    const byName = $derived(new Map(declarations.map((d) => [d.name, d])));
    const kinds = $derived([...new Set(declarations.map((d) => d.kind))].sort());
    const openClaims = $derived(notes.filter((n) => n.kind === "claim" && n.status === "open" && n.decl_name));
    const claimsByDecl = $derived.by(() => { const m = new Map(); for (const c of openClaims) { if (!m.has(c.decl_name)) m.set(c.decl_name, []); m.get(c.decl_name).push(c); } return m; });
    const notesByDecl = $derived.by(() => { const m = new Map(); for (const n of notes) if (n.decl_name) m.set(n.decl_name, (m.get(n.decl_name) ?? 0) + 1); return m; });
    const projectNotes = $derived(notes.filter((n) => !n.decl_name));
    const visible = $derived(declarations.filter((d) =>
        (!filters.kind || d.kind === filters.kind) && (!filters.status || d.status === filters.status) && (!filters.file || d.file === filters.file)
        && (!filters.claimed || (filters.claimed === "claimed" ? claimsByDecl.has(d.name) : !claimsByDecl.has(d.name)))
        && (!filters.q || `${d.name} ${d.signature} ${d.docstring}`.toLowerCase().includes(filters.q.toLowerCase()))));
    const STATUS = { proved: { tone: "emerald", glyph: "✓", label: "proved" }, sorry: { tone: "amber", glyph: "⚠", label: "sorry" }, error: { tone: "rose", glyph: "✗", label: "error" } };
    const KIND_TONE = { note: "zinc", claim: "sky", question: "fuchsia", todo: "amber" };
    const current = $derived(selected ? byName.get(selected) ?? null : null);
    const currentNotes = $derived(selected ? notes.filter((n) => n.decl_name === selected) : []);
    const ownerEmail = $derived(events.find((e) => e.type === "created")?.actor_email ?? null);

    // Per-person breakdown: open claims, notes and declarations proved (from the feed).
    const people = $derived.by(() => {
        const map = new Map();
        const bump = (email, key) => { if (!email) return; if (!map.has(email)) map.set(email, { email, claims: 0, proved: 0, notes: 0 }); map.get(email)[key]++; };
        for (const c of openClaims) bump(c.author_email, "claims");
        for (const n of notes) bump(n.author_email, "notes");
        for (const e of events) if (e.type === "proved") bump(e.actor_email, "proved");
        return [...map.values()].sort((a, b) => b.proved - a.proved || b.claims - a.claims);
    });

    // -- loading --------------------------------------------------------------------
    // Everything is fetched at once and shown as each query returns (the snapshot
    // first of all); every query goes through RLS the same way for owners and members.
    async function load(id, signal) {
        projectSignal = signal;
        analyzing = null;
        changingVisibility = false; posting = false; inviting = false;
        project = undefined; snapshot = undefined; error = ""; compare = null; selected = null;
        files = []; history = []; members = []; notes = []; events = []; adding = null;
        const settle = async (promise, assign, fallback) => {
            try {
                const value = await promise;
                if (!signal.aborted) assign(value);
            } catch (e) {
                if (!signal.aborted && fallback !== undefined) {
                    assign(fallback);
                    if (fallback === null) error = e.message || String(e);
                }
            }
        };
        const projectReq = getProject(id);
        const rest = Promise.all([
            settle(latestSnapshot(id), v => snapshot = v ?? null, null),
            settle(projectFiles(id), v => files = v, []),
            settle(listSnapshots(id), v => history = v, []),
            settle(listMembers(id), v => members = v, []),
            settle(listNotes(id), v => notes = v, []),
            settle(listEvents(id), v => events = v, []),
        ]);
        try {
            const row = await projectReq;
            if (signal.aborted) return;
            project = row;
            if (!row) return;
        } catch (e) {
            if (!signal.aborted) { error = e.message || String(e); project = null; }
            return;
        }
        await rest;
        if (signal.aborted) return;
        const unsubscribe = subscribeProject(id, async (table, payload) => {
            if (signal.aborted) return;
            if (table === "engine_project_notes") await settle(listNotes(id), v => notes = v);
            else if (table === "engine_project_events") {
                const reads = [settle(listEvents(id), v => events = v)];
                const type = payload?.new?.type;
                if (type === "analyzed") reads.push(settle(latestSnapshot(id), v => snapshot = v ?? snapshot),
                    settle(listSnapshots(id), v => history = v));
                if (type === "member_added" || type === "member_removed") reads.push(settle(listMembers(id), v => members = v));
                if (["file_added", "file_removed", "file_saved"].includes(type)) reads.push(settle(projectFiles(id), v => files = v));
                await Promise.all(reads);
            } else await settle(listMembers(id), v => members = v);
        });
        signal.addEventListener("abort", unsubscribe, { once: true });
    }
    const reader = $derived(auth.session === undefined ? undefined : auth.session?.user?.id ?? null);
    $effect(() => {
        const id = route.params.id;
        view = new URLSearchParams(route.search).get("view") === "files" ? "files" : "table";
        if (reader === undefined) return;
        const signal = getAbortSignal();
        untrack(() => { load(id, signal); loadCatalog(); });
    });

    // -- actions --------------------------------------------------------------------
    async function analyze() {
        if (analyzing || !canEdit) return;
        if (!files.length) { toast("Add files to the project first (Projects → Edit).", { tone: "amber" }); return; }
        const signal = projectSignal;
        const target = project;
        const targetFiles = files;
        const id = target.id;
        analyzing = { step: "loading files", index: 0, total: targetFiles.length, file: "" };
        try {
            const env = await projectAnalysisEnvironment(target.environment);
            // Finish the requested snapshot for its project even if the reader moves on.
            const saved = await analyzeProject(target, targetFiles, env, progress => {
                if (!signal.aborted) analyzing = progress;
            });
            if (signal.aborted) return;
            snapshot = saved;
            const [updatedHistory, updatedEvents] = await Promise.all([listSnapshots(id), listEvents(id)]);
            if (signal.aborted) return;
            history = updatedHistory;
            events = updatedEvents;
            toast("Snapshot taken", { tone: "emerald" });
        } catch (e) { if (!signal.aborted) toast(`Analysis failed: ${e.message}`, { tone: "rose" }); }
        finally { if (!signal.aborted) analyzing = null; }
    }
    async function togglePublic() {
        if (changingVisibility) return;
        const signal = projectSignal;
        changingVisibility = true;
        try {
            const updated = await updateProject(project.id, { is_public: !project.is_public });
            if (signal.aborted) return;
            project = updated;
            toast(project.is_public ? "Public: anyone with the link can read the dashboard, notes and activity" : "Private again");
        } catch (e) { if (!signal.aborted) toast(e.message, { tone: "rose" }); }
        finally { if (!signal.aborted) changingVisibility = false; }
    }
    async function copyPublicLink() {
        const signal = projectSignal;
        const copied = await copyText(location.origin + href("project_public", { id: project.id }));
        if (!signal.aborted) toast(copied ? "Public link copied" : "Could not copy");
    }
    function exportJSON() { download(`${project.name.replace(/[^\w.-]+/g, "_")}-snapshot.json`, JSON.stringify({ project: { name: project.name, description: project.description }, snapshot, notes }, null, 2), "application/json"); }
    function exportMarkdown() { download(`${project.name.replace(/[^\w.-]+/g, "_")}-blueprint.md`, blueprintMarkdown(project, snapshot), "text/markdown"); }
    async function loadCompare(id) {
        const signal = projectSignal;
        const request = ++comparisonRequest;
        compare = null;
        try {
            const older = await getSnapshot(id);
            if (!signal.aborted && request === comparisonRequest) compare = older;
        } catch (e) {
            if (!signal.aborted && request === comparisonRequest) toast(e.message, { tone: "rose" });
        }
    }
    const diff = $derived(compare && snapshot ? diffSnapshots(compare, snapshot) : null);

    function reveal(name) { view = "table"; selected = name; queueMicrotask(() => document.getElementById(`decl-${name}`)?.scrollIntoView({ behavior: "smooth", block: "center" })); }
    function openInWorkbench(d) {
        const f = files.find((x) => x.id === d.file_id);
        if (!f) return;
        if (role) navigate(href("file", { id: f.id }) + (d.line ? `#L${d.line}` : ""));
        else { handoff.request = { tool: "check", body: { content: f.content, environment: summary?.environment ?? prefs.environment } }; navigate(href("workbench")); }
    }

    // Notes
    let composer = $state({ kind: "note", body: "" });
    let posting = $state(false);
    async function refreshNotes(id, signal) {
        if (signal.aborted) return;
        const [updatedNotes, updatedEvents] = await Promise.all([listNotes(id), listEvents(id)]);
        if (signal.aborted) return;
        notes = updatedNotes;
        events = updatedEvents;
    }
    async function post(declName, kind = composer.kind, body = composer.body) {
        if (!canNote || !body.trim() || posting) return;
        const signal = projectSignal;
        const id = project.id;
        posting = true;
        try {
            await addNote(id, { decl_name: declName, kind, body: body.trim() });
            if (signal.aborted) return;
            composer = { kind: "note", body: "" };
            await refreshNotes(id, signal);
        } catch (e) { if (!signal.aborted) toast(e.message, { tone: "rose" }); }
        finally { if (!signal.aborted) posting = false; }
    }
    function claim(declName) { post(declName, "claim", `Working on ${declName}.`); }
    async function toggleDone(note) {
        const signal = projectSignal;
        const id = project.id;
        try {
            await setNoteStatus(note, note.status === "open" ? "done" : "open");
            await refreshNotes(id, signal);
        } catch (e) { if (!signal.aborted) toast(e.message, { tone: "rose" }); }
    }
    async function remove(note) {
        if (!confirm("Delete this note?")) return;
        const signal = projectSignal;
        try {
            await deleteNote(note);
            if (!signal.aborted) notes = notes.filter((n) => n.id !== note.id);
        } catch (e) { if (!signal.aborted) toast(e.message, { tone: "rose" }); }
    }
    function mayEditNote(note) { return !!me() && (note.user_id === me().id || isOwner); }

    // People
    let invite = $state({ email: "", role: "editor" });
    let inviting = $state(false);
    async function refreshMembers(id, signal) {
        if (signal.aborted) return;
        const [updatedMembers, updatedEvents] = await Promise.all([listMembers(id), listEvents(id)]);
        if (signal.aborted) return;
        members = updatedMembers;
        events = updatedEvents;
    }
    async function sendInvite(event) {
        event.preventDefault();
        if (!invite.email.trim() || inviting) return;
        const signal = projectSignal;
        const id = project.id;
        inviting = true;
        try {
            await inviteMember(id, invite.email, invite.role);
            if (signal.aborted) return;
            invite = { email: "", role: "editor" };
            await refreshMembers(id, signal);
            if (!signal.aborted) toast("Invited. They see the project once they sign in with that email.", { tone: "emerald" });
        } catch (e) {
            if (!signal.aborted) toast(e.code === "23505" ? "Already a member." : e.message, { tone: "rose" });
        } finally { if (!signal.aborted) inviting = false; }
    }
    async function changeRole(member, select) {
        const signal = projectSignal;
        const id = project.id;
        const requested = select.value;
        select.value = member.role;
        select.disabled = true;
        try {
            await setMemberRole(id, member.email, requested);
            await refreshMembers(id, signal);
        } catch (e) {
            if (!signal.aborted) toast(e.message, { tone: "rose" });
        } finally {
            select.disabled = false;
        }
    }
    async function kick(m) {
        if (!confirm(`Remove ${m.email} from the project?`)) return;
        const signal = projectSignal;
        const id = project.id;
        try {
            await removeMember(id, m.email);
            await refreshMembers(id, signal);
        } catch (e) { if (!signal.aborted) toast(e.message, { tone: "rose" }); }
    }
    async function leave() {
        const mine = members.find((m) => m.user_id === me()?.id || m.email === myEmail());
        if (!mine || !confirm("Leave this project? You can be invited again.")) return;
        const signal = projectSignal;
        try {
            await removeMember(project.id, mine.email);
            if (signal.aborted) return;
            navigate(href("projects"));
            toast("You left the project.");
        } catch (e) { if (!signal.aborted) toast(e.message, { tone: "rose" }); }
    }

    // Files: add from my saved files, create a new one in the project, detach.
    let adding = $state(null); // null | {files, chosen: Set, q, newName, loading}
    async function showAddFile() {
        adding = { files: [], chosen: new Set(), q: "", newName: "", loading: true };
        const dialog = adding;
        try {
            const available = await listFileNames();
            if (adding === dialog) dialog.files = available.filter(f => !files.some(x => x.id === f.id));
        } catch (e) {
            if (adding === dialog) toast(e.message, { tone: "rose" });
        } finally {
            if (adding === dialog) dialog.loading = false;
        }
    }
    async function addChosen() {
        const dialog = adding, target = project;
        if (!dialog?.chosen.size || dialog.saving) return;
        const signal = projectSignal;
        dialog.saving = true;
        try {
            const selected = dialog.files.filter(f => dialog.chosen.has(f.id));
            await addSelectedFiles(target, selected);
            if (signal.aborted) return;
            const [updatedFiles, updatedEvents] = await Promise.all([projectFiles(target.id), listEvents(target.id)]);
            if (signal.aborted) return;
            files = updatedFiles; events = updatedEvents;
            toast(`Added ${selected.length} file${selected.length === 1 ? "" : "s"} to ${target.name}.`, { tone: "emerald" });
            if (adding === dialog) adding = null;
        } catch (e) { if (!signal.aborted) toast(e.message, { tone: "rose" }); }
        finally { dialog.saving = false; }
    }
    async function createInProject(event) {
        event?.preventDefault();
        const dialog = adding, target = project;
        const name = dialog?.newName.trim();
        if (!name || dialog.saving) return;
        const signal = projectSignal;
        dialog.saving = true;
        try {
            const env = target.environment && catalog.environments?.some((e) => e.name === target.environment) ? target.environment : prefs.environment;
            const header = catalog.environments?.find((e) => e.name === env)?.imports ?? "import Mathlib";
            const path = name.endsWith(".lean") ? name : `${name}.lean`;
            const content = `${header}\n\n`;
            const f = target.repo_ready ? await createProjectFile(target.id, path, content)
                : await createAttachedFile(target.id, { name: path, content, environment: env });
            if (!signal.aborted && adding === dialog) {
                adding = null;
                navigate(href("file", { id: f.id }) + `?project=${target.id}`);
            }
        } catch (e) { if (!signal.aborted && adding === dialog) toast(e.message, { tone: "rose" }); }
        finally { dialog.saving = false; }
    }
    async function detach(f) {
        const signal = projectSignal;
        const id = project.id;
        const detail = f.repo ? "Earlier versions remain in the project history." : "The file itself stays in its owner's files.";
        if (!confirm(`Remove ${f.name} from the project? ${detail}`)) return;
        try {
            if (f.repo) await deleteFile(f.id, f.repo.head);
            else await removeProjectFile(id, f.id, f.name);
            if (signal.aborted) return;
            const updatedEvents = await listEvents(id);
            if (!signal.aborted) { files = files.filter(x => x.id !== f.id); events = updatedEvents; }
        } catch (e) { if (!signal.aborted) toast(e.message, { tone: "rose" }); }
    }
    function statusOf(fileName) {
        const c = summary?.by_file?.[fileName];
        if (!c) return { tone: "zinc", label: "not analysed" };
        if (c.errors) return { tone: "rose", label: `${c.errors} error${c.errors === 1 ? "" : "s"}` };
        if (c.sorries) return { tone: "amber", label: `${c.sorries} sorry` };
        return { tone: "emerald", label: "ok" };
    }

    // Activity
    let eventFilter = $state("");
    const EVENT_TYPES = ["proved", "analyzed", "claim", "note", "status", "file_saved", "file_added", "file_removed", "member_added", "member_removed", "renamed", "created"];
    const visibleEvents = $derived(eventFilter ? events.filter((e) => e.type === eventFilter) : events);
    function describe(e) {
        const p = e.payload ?? {};
        switch (e.type) {
            case "proved": return { mono: p.name, text: "proved", tail: p.file ? ` in ${p.file}` : "" };
            case "analyzed": return { text: `analysed the project: ${p.proved ?? 0} proved · ${p.sorries ?? 0} sorry · ${p.errors ?? 0} errors of ${p.theorems ?? 0} theorems`, tail: p.environment ? ` on ${p.environment}` : "" };
            case "claim": return { text: "claimed", mono: p.decl_name ?? "the project" };
            case "note": return { text: p.kind === "question" ? "asked about" : p.kind === "todo" ? "added a todo on" : "noted on", mono: p.decl_name ?? "the project", tail: p.excerpt ? `: ${p.excerpt}` : "" };
            case "status": return { text: `marked a ${p.kind ?? "note"} ${p.status}`, mono: p.decl_name ?? undefined };
            case "file_saved": return { text: "saved", mono: p.name ?? "a file" };
            case "file_added": return { text: "added", mono: p.name ?? "a file" };
            case "file_removed": return { text: "removed", mono: p.name ?? "a file" };
            case "member_added": return { text: p.changed ? `changed ${p.email}'s role to ${p.role}` : `invited ${p.email} as ${p.role}` };
            case "member_removed": return { text: p.left ? "left the project" : `removed ${p.email}` };
            case "renamed": return { text: `renamed the project from “${p.from}” to “${p.to}”` };
            case "created": return { text: "created the project" };
            default: return { text: e.type };
        }
    }
    function who(email) { return email === myEmail() ? "you" : (email || "someone"); }
    function initials(email) { return (email || "?").slice(0, 2).toUpperCase(); }
</script>

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6 {current ? 'lg:pr-[32rem]' : ''}">
    {#if !publicView}<p class="text-xs text-zinc-500"><a href={href("projects")} class={link}>Projects</a> <span aria-hidden="true">/</span> {project?.name ?? "…"}</p>{/if}

    {#if project === undefined}
        <div class="mt-4 space-y-3"><div class="wb-skeleton h-10 w-1/3"></div><div class="wb-skeleton h-24"></div><div class="wb-skeleton h-64"></div></div>
    {:else if project === null}
        <div class="mt-8"><EmptyState title="This project is not available" body={error || (auth.session ? "It may be private, deleted, or you are not a member." : "It may be private. Sign in if it was shared with you.")} signIn={!auth.session}>{#if !publicView}<a href={href("projects")} class={btn}>All projects</a>{/if}</EmptyState></div>
    {:else}
        <!-- Header -->
        <div class="mt-2 flex flex-wrap items-start gap-3">
            <div class="min-w-0 flex-1">
                <h1 class="text-xl font-semibold text-white">{project.name}</h1>
                {#if project.description}<p class="mt-1 max-w-3xl text-sm leading-6 text-zinc-400">{project.description}</p>{/if}
                <p class="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                    {#if project.is_public}<span class={badge("sky")}>public</span>{:else}<span class={badge("zinc")}>private</span>{/if}
                    {#if role}<span class={badge(role === "owner" ? "fuchsia" : "zinc")}>{role === "owner" ? "you own this" : `you are ${role === "editor" ? "an editor" : "a viewer"}`}</span>{/if}
                    <span>{plural(files.length, "file")} · {plural(members.length + 1, "person", "people")}</span>
                    {#if summary}<span>· analysed {ago(summary.taken_at)} on <EnvName name={summary.environment} /></span>{/if}
                    {#if publicView}<span>· read-only view</span>{/if}
                </p>
            </div>
            <div class="flex flex-wrap items-center gap-2">
                {#if snapshot}
                    <button type="button" onclick={exportMarkdown} class={btn}>Blueprint .md</button>
                    <button type="button" onclick={exportJSON} class={btn}>Snapshot .json</button>
                {/if}
                {#if isOwner && !publicView}
                    <button type="button" onclick={togglePublic} disabled={changingVisibility} class={btn}>{project.is_public ? "Make private" : "Make public"}</button>
                    {#if project.is_public}<button type="button" onclick={copyPublicLink} class={btn}>Copy public link</button>{/if}
                {/if}
                {#if canEdit && !publicView}
                    <button type="button" onclick={analyze} disabled={!!analyzing} class={primary}>{analyzing ? "Analysing…" : snapshot ? "Analyze again" : "Analyze now"}</button>
                {/if}
            </div>
        </div>
        {#if analyzing}
            <div class="mt-3 rounded-lg border border-sky-400/25 bg-sky-400/[0.04] p-3 text-sm text-sky-300" role="status" aria-live="polite">
                <span class="inline-block size-2 animate-pulse rounded-full bg-sky-300" aria-hidden="true"></span> {analyzing.step}{analyzing.total ? ` · file ${analyzing.index + 1} of ${analyzing.total}: ${analyzing.file}` : ""}
                <div class="mt-2 h-1.5 overflow-hidden rounded-full bg-white/5"><div class="h-full bg-sky-400/70 transition-all" style="width:{analyzing.total ? percent(analyzing.index + (analyzing.step === 'check' ? 0.5 : 0), analyzing.total) : 5}%"></div></div>
            </div>
        {/if}
        {#if error}<p class="mt-3 rounded-md border border-rose-400/30 bg-rose-400/[0.06] p-3 text-sm text-rose-200" role="alert">{error}</p>{/if}

        <!-- Progress -->
        {#if summary}
            <section class="mt-4 grid gap-3 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" aria-label="Progress">
                <div class="{card} p-4">
                    <div class="flex items-baseline justify-between"><h2 class="text-sm font-semibold text-white">Theorems</h2><span class="font-mono text-sm text-zinc-300">{summary.proved} / {summary.theorems} proved</span></div>
                    <div class="mt-2 flex h-3 overflow-hidden rounded-full bg-white/5" role="img" aria-label="{summary.proved} proved, {summary.sorries} with sorry, {summary.errors} with errors">
                        <div class="bg-emerald-400/80" style="width:{percent(summary.proved, summary.theorems)}%"></div><div class="bg-amber-300/80" style="width:{percent(summary.sorries, summary.theorems)}%"></div><div class="bg-rose-400/80" style="width:{percent(summary.errors, summary.theorems)}%"></div>
                    </div>
                    <dl class="mt-3 grid grid-cols-5 gap-2 text-center text-xs">
                        <div><dt class="text-zinc-500">declarations</dt><dd class="font-mono text-base text-white">{summary.declarations}</dd></div>
                        <div><dt class="text-emerald-300">proved</dt><dd class="font-mono text-base text-white">{summary.proved}</dd></div>
                        <div><dt class="text-amber-300">sorry</dt><dd class="font-mono text-base text-white">{summary.sorries}</dd></div>
                        <div><dt class="text-rose-300">errors</dt><dd class="font-mono text-base text-white">{summary.errors}</dd></div>
                        <div><dt class="text-sky-300">claimed</dt><dd class="font-mono text-base text-white">{claimsByDecl.size}</dd></div>
                    </dl>
                    {#if summary.problems?.length}
                        <details class="mt-3 text-xs text-amber-300">
                            <summary class={focus}>{plural(summary.problems.length, "analysis problem")}</summary>
                            <ul class="mt-1.5 space-y-1">
                                {#each summary.problems as problem}
                                    <li><span class="font-mono">{problem.file}</span> ({problem.step}){#if problem.message} · {problem.message}{/if}</li>
                                {/each}
                            </ul>
                        </details>
                    {/if}
                </div>
                <div class="{card} p-4">
                    <h2 class="text-sm font-semibold text-white">People</h2>
                    {#if !people.length}
                        <p class="mt-2 text-sm text-zinc-500">No claims or notes yet. Click a declaration to claim it or leave a note.</p>
                    {:else}
                        <ul class="mt-2 space-y-1.5">
                            {#each people.slice(0, 6) as p (p.email)}
                                <li class="flex items-center gap-2 text-xs">
                                    <span class="inline-flex size-6 items-center justify-center rounded-full bg-white/10 font-mono text-[10px] text-zinc-200" aria-hidden="true">{initials(p.email)}</span>
                                    <span class="min-w-0 flex-1 truncate text-zinc-300">{who(p.email)}</span>
                                    <span class="font-mono text-emerald-300" title="declarations proved">✓ {p.proved}</span>
                                    <span class="font-mono text-sky-300" title="open claims">⚑ {p.claims}</span>
                                    <span class="font-mono text-zinc-500" title="notes">✎ {p.notes}</span>
                                </li>
                            {/each}
                        </ul>
                    {/if}
                </div>
            </section>
        {/if}

        <!-- Tabs -->
        <div class="mt-6 flex items-center gap-1 overflow-x-auto border-b border-white/10" role="tablist" aria-label="Views">
            {#each [["table", `Declarations${declarations.length ? ` · ${declarations.length}` : ""}`], ["files", `Files · ${files.length}`], ["graph", "Graph"], ["blueprint", "Blueprint"], ["activity", `Activity${events.length ? ` · ${events.length}` : ""}`], ["people", `People · ${members.length + 1}`], ["history", `Snapshots · ${history.length}`]] as [value, label]}
                <button type="button" role="tab" aria-selected={view === value} onclick={() => (view = value)} class="-mb-px h-9 shrink-0 border-b-2 px-3 text-sm font-medium transition {view === value ? 'border-white text-white' : 'border-transparent text-zinc-500 hover:text-white'} {focus}">{label}</button>
            {/each}
        </div>

        {#if view === "files"}
            <div class="mt-3" role="tabpanel">
                <div class="flex flex-wrap items-center gap-2">
                    <p class="text-xs text-zinc-500">The files analysed together. Open them side by side in the workbench; editors can change and save them.</p>
                    <span class="ml-auto flex items-center gap-2">
                        {#if role}<a href="{href('workbench')}?project={project.id}" class={btn}>Open all in workbench</a>{/if}
                        {#if canEdit && !publicView}<button type="button" onclick={showAddFile} class={primary}>Add file</button>{/if}
                    </span>
                </div>
                {#if !files.length}
                    <div class="mt-3"><EmptyState compact title="No files yet" body="Add saved files, or create a new one here: it gets the environment's default header and opens in the workbench.">{#if canEdit && !publicView}<button type="button" onclick={showAddFile} class={primary}>Add file</button>{/if}</EmptyState></div>
                {:else}
                    <ul class="mt-3 divide-y divide-white/5 rounded-lg border border-white/10">
                        {#each files as f (f.id)}
                            {@const st = statusOf(f.name)}
                            <li class="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
                                <span class="size-2 shrink-0 rounded-full {st.tone === 'rose' ? 'bg-rose-400' : st.tone === 'amber' ? 'bg-amber-300' : st.tone === 'emerald' ? 'bg-emerald-400' : 'bg-zinc-600'}" title={st.label} aria-label={st.label}></span>
                                <a href="{href('file', { id: f.id })}?project={project.id}" class="font-mono text-zinc-100 hover:text-white {focus}">{f.name}</a>
                                <span class="text-xs text-zinc-500">{st.label}{#if summary?.by_file?.[f.name]} · {summary.by_file[f.name].declarations} decls{/if}</span>
                                <span class="ml-auto text-xs text-zinc-500">updated {ago(f.updated_at)}</span>
                                {#if canEdit && !publicView}<button type="button" onclick={() => detach(f)} class="{small} hover:text-rose-300">Remove from project</button>{/if}
                            </li>
                        {/each}
                    </ul>
                {/if}
            </div>

        {:else if view === "table"}
            {#if !snapshot}
                <div class="mt-6"><EmptyState title="Not analysed yet" body={canEdit ? "Analyze runs extract_decls and check on every file and stores the result as a snapshot: the declarations, their status, docstrings and dependencies." : "The owner has not taken a snapshot yet."}>{#if canEdit && !publicView}<button type="button" onclick={analyze} disabled={!!analyzing} class={primary}>Analyze now</button>{/if}</EmptyState></div>
                {#if files.length}<ul class="mt-4 divide-y divide-white/5 rounded-lg border border-white/10">{#each files as f (f.id)}<li class="flex items-center gap-3 px-3 py-2 text-sm"><span class="font-mono text-zinc-200">{f.name}</span><span class="ml-auto text-xs text-zinc-500">updated {ago(f.updated_at)}</span>{#if role}<a href={href("file", { id: f.id })} class="text-xs text-zinc-500 hover:text-white">open</a>{/if}</li>{/each}</ul>{/if}
            {:else}
                <div class="mt-3 flex flex-wrap items-center gap-2" role="tabpanel">
                    {#if canEdit && !publicView}<button type="button" onclick={showAddFile} class={btn}>Add file</button>{/if}
                    {#if role}<a href="{href('workbench')}?project={project.id}" class={btn} title="All project files as tabs">Open in workbench</a>{/if}
                    <input type="search" bind:value={filters.q} placeholder="Search names, statements, docstrings" class="{inputClass} w-64" aria-label="Search declarations" />
                    <select bind:value={filters.kind} class="{selectClass} w-auto font-mono text-xs" aria-label="Kind"><option value="">all kinds</option>{#each kinds as k}<option value={k}>{k}</option>{/each}</select>
                    <select bind:value={filters.status} class="{selectClass} w-auto text-xs" aria-label="Status"><option value="">any status</option><option value="proved">✓ proved</option><option value="sorry">⚠ sorry</option><option value="error">✗ error</option></select>
                    <select bind:value={filters.file} class="{selectClass} w-auto font-mono text-xs" aria-label="File"><option value="">all files</option>{#each Object.keys(summary.by_file ?? {}) as f}<option value={f}>{f}</option>{/each}</select>
                    <select bind:value={filters.claimed} class="{selectClass} w-auto text-xs" aria-label="Claims"><option value="">claimed or not</option><option value="claimed">⚑ claimed</option><option value="free">unclaimed</option></select>
                    <span class="ml-auto text-xs text-zinc-500">{visible.length} of {declarations.length}</span>
                </div>
                <div class="mt-3 overflow-x-auto rounded-lg border border-white/10">
                    <table class="w-full min-w-[56rem] text-sm">
                        <thead class="bg-white/[0.03]"><tr><th class={th}>Name</th><th class={th}>Kind</th><th class={th}>Status</th><th class={th}>Claimed by</th><th class="{th} text-right">Notes</th><th class={th}>File : line</th><th class="{th} text-right">Deps</th><th class="{th} text-right">Used by</th></tr></thead>
                        <tbody class="divide-y divide-white/5">
                            {#each visible as d (d.file + "::" + d.name)}
                                {@const s = STATUS[d.status] ?? STATUS.proved}
                                {@const deps = [...new Set([...(d.local_value_dependencies ?? []), ...(d.local_type_dependencies ?? [])])]}
                                {@const claims = claimsByDecl.get(d.name) ?? []}
                                <tr id="decl-{d.name}" class="cursor-pointer hover:bg-white/[0.04] {selected === d.name ? 'bg-white/[0.05]' : ''}" onclick={() => (selected = d.name)}>
                                    <td class="{td} py-1.5 font-mono text-zinc-100"><button type="button" class="text-left {focus}" onclick={() => (selected = d.name)} aria-expanded={selected === d.name}>{d.name}</button>{#if d.docstring}<span class="ml-1.5 text-[10px] text-zinc-500" title="has a docstring">doc</span>{/if}</td>
                                    <td class="{td} py-1.5"><span class="{badge('fuchsia')} font-mono">{d.kind}</span></td>
                                    <td class="{td} py-1.5"><span class={badge(s.tone)}><span aria-hidden="true">{s.glyph}</span> {s.label}</span></td>
                                    <td class="{td} py-1.5 text-xs">{#if claims.length}<span class="inline-flex items-center gap-1 text-sky-300" title={claims.map((c) => c.author_email).join(", ")}>⚑ {claims.map((c) => who(c.author_email)).join(", ")}</span>{:else}<span class="text-zinc-600">—</span>{/if}</td>
                                    <td class="{td} py-1.5 text-right font-mono text-xs {notesByDecl.get(d.name) ? 'text-zinc-200' : 'text-zinc-600'}">{notesByDecl.get(d.name) ?? 0}</td>
                                    <td class="{td} py-1.5 font-mono text-xs text-zinc-400">{d.file}{#if d.line}:{d.line}{/if}</td>
                                    <td class="{td} py-1.5 text-right font-mono text-xs">{deps.length}</td>
                                    <td class="{td} py-1.5 text-right font-mono text-xs">{dependents.get(d.name)?.length ?? 0}</td>
                                </tr>
                            {/each}
                            {#if !visible.length}<tr><td colspan="8" class="{td} py-6 text-center text-zinc-500">No declaration matches.</td></tr>{/if}
                        </tbody>
                    </table>
                </div>
            {/if}

        {:else if view === "graph"}
            <div class="mt-3 rounded-lg border border-white/10" role="tabpanel"><DepGraph {declarations} {selected} onselect={(n) => reveal(n)} /></div>

        {:else if view === "blueprint"}
            <div class="mt-3 max-w-4xl" role="tabpanel">
                <p class="text-xs text-zinc-500">File order; docstring, formal statement, status and who is on it, for every declaration. This is what to send a collaborator.</p>
                {#each Object.keys(summary?.by_file ?? {}) as fileName (fileName)}
                    <h2 class="mt-6 border-b border-white/10 pb-1 font-mono text-sm font-semibold text-white">{fileName}</h2>
                    {#each declarations.filter((d) => d.file === fileName) as d (d.name)}
                        {@const s = STATUS[d.status] ?? STATUS.proved}
                        <article class="mt-4 grid gap-x-4 gap-y-1 sm:grid-cols-[6rem_minmax(0,1fr)]">
                            <div class="pt-0.5"><span class={badge(s.tone)}><span aria-hidden="true">{s.glyph}</span> {s.label}</span><p class="mt-1 font-mono text-[11px] text-zinc-500">{d.kind}{#if d.line} · l. {d.line}{/if}</p>{#if claimsByDecl.has(d.name)}<p class="mt-1 text-[11px] text-sky-300">⚑ {claimsByDecl.get(d.name).map((c) => who(c.author_email)).join(", ")}</p>{/if}</div>
                            <div class="min-w-0">
                                <h3 class="font-mono text-sm font-semibold text-zinc-100"><button type="button" onclick={() => reveal(d.name)} class="hover:text-white {focus}">{d.name}</button></h3>
                                {#if d.docstring}<div class="mt-1"><Markdown source={d.docstring} compact class="[&_p]:text-zinc-300" /></div>{/if}
                                <pre class="wb-scroll mt-1.5 overflow-x-auto rounded-md bg-zinc-950/80 px-3 py-2 font-mono text-xs leading-5 text-zinc-200 ring-1 ring-white/5">{d.signature || d.declaration.split("\n")[0]}</pre>
                            </div>
                        </article>
                    {/each}
                {/each}
                {#if !declarations.length}<p class="mt-4 text-sm text-zinc-500">Nothing analysed yet.</p>{/if}
            </div>

        {:else if view === "activity"}
            <div class="mt-3" role="tabpanel">
                <div class="flex flex-wrap items-center gap-1">
                    <button type="button" onclick={() => (eventFilter = "")} class="h-6 rounded px-2 text-xs {eventFilter === '' ? 'bg-white/10 text-white' : 'text-zinc-500 hover:text-white'} {focus}">all</button>
                    {#each EVENT_TYPES.filter((t) => events.some((e) => e.type === t)) as t}
                        <button type="button" onclick={() => (eventFilter = t)} class="h-6 rounded px-2 text-xs {eventFilter === t ? 'bg-white/10 text-white' : 'text-zinc-500 hover:text-white'} {focus}">{t.replace("_", " ")}</button>
                    {/each}
                    <span class="ml-auto text-xs text-zinc-500">live</span>
                </div>
                {#if !visibleEvents.length}
                    <div class="mt-3"><EmptyState compact title="No activity yet" body="Analyses, saves, claims, notes and membership changes show up here as they happen; declarations that get proved are the headline." /></div>
                {:else}
                    <ol class="mt-3 divide-y divide-white/5 rounded-lg border border-white/10">
                        {#each visibleEvents as e (e.id)}
                            {@const d = describe(e)}
                            <li class="flex items-start gap-3 px-3 py-2 text-sm {e.type === 'proved' ? 'bg-emerald-400/[0.03]' : ''}">
                                <span class="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-white/10 font-mono text-[10px] text-zinc-200" aria-hidden="true">{initials(e.actor_email)}</span>
                                <p class="min-w-0 flex-1 leading-6 text-zinc-300">
                                    {#if e.type === "proved"}
                                        <button type="button" onclick={() => byName.has(d.mono) && reveal(d.mono)} class="font-mono font-semibold text-emerald-300 {byName.has(d.mono) ? 'hover:underline' : ''}">{d.mono}</button> proved by <span class="text-zinc-100">{who(e.actor_email)}</span>{d.tail}
                                    {:else}
                                        <span class="text-zinc-100">{who(e.actor_email)}</span> {d.text}{#if d.mono} <button type="button" onclick={() => byName.has(d.mono) && reveal(d.mono)} class="font-mono text-zinc-100 {byName.has(d.mono) ? 'hover:underline' : ''}">{d.mono}</button>{/if}{d.tail ?? ""}
                                    {/if}
                                </p>
                                <span class="shrink-0 text-xs text-zinc-500" title={when(e.created_at)}>{ago(e.created_at)}</span>
                            </li>
                        {/each}
                    </ol>
                {/if}
            </div>

        {:else if view === "people"}
            <div class="mt-3 grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" role="tabpanel">
                <div class="rounded-lg border border-white/10">
                    <table class="w-full text-sm">
                        <thead class="bg-white/[0.03]"><tr><th class={th}>Person</th><th class={th}>Role</th><th class={th}>Since</th><th class={th}></th></tr></thead>
                        <tbody class="divide-y divide-white/5">
                            <tr>
                                <td class="{td} py-2"><span class="inline-flex items-center gap-2"><span class="inline-flex size-6 items-center justify-center rounded-full bg-fuchsia-400/20 font-mono text-[10px] text-fuchsia-400" aria-hidden="true">{initials(ownerEmail)}</span>{ownerEmail ? who(ownerEmail) : (isOwner ? "you" : "the owner")}</span></td>
                                <td class="{td} py-2"><span class={badge("fuchsia")}>owner</span></td>
                                <td class="{td} py-2 text-xs text-zinc-500">{ago(project.created_at)}</td><td></td>
                            </tr>
                            {#each members as m (m.email)}
                                <tr>
                                    <td class="{td} py-2"><span class="inline-flex items-center gap-2"><span class="inline-flex size-6 items-center justify-center rounded-full bg-white/10 font-mono text-[10px] text-zinc-200" aria-hidden="true">{initials(m.email)}</span>{who(m.email)}{#if !m.user_id}<span class={badge("amber")} title="Has not signed in with this email yet">pending</span>{/if}</span></td>
                                    <td class="{td} py-2">
                                        {#if isOwner && !publicView}<select value={m.role} onchange={(e) => changeRole(m, e.currentTarget)} class="{selectClass} w-auto text-xs" aria-label="Role of {m.email}"><option value="editor">editor</option><option value="viewer">viewer</option></select>
                                        {:else}<span class={badge(m.role === "editor" ? "sky" : "zinc")}>{m.role}</span>{/if}
                                    </td>
                                    <td class="{td} py-2 text-xs text-zinc-500" title={when(m.created_at)}>{ago(m.created_at)}</td>
                                    <td class="{td} py-2 text-right">{#if isOwner && !publicView}<button type="button" onclick={() => kick(m)} class="{small} hover:text-rose-300">Remove</button>{:else if !publicView && (m.user_id === me()?.id || m.email === myEmail())}<button type="button" onclick={leave} class="{small} hover:text-rose-300">Leave</button>{/if}</td>
                                </tr>
                            {/each}
                            {#if !members.length}<tr><td colspan="4" class="{td} py-4 text-center text-xs text-zinc-500">No collaborators yet.</td></tr>{/if}
                        </tbody>
                    </table>
                </div>
                <div class="{card} p-4">
                    {#if isOwner && !publicView}
                        <h3 class="text-sm font-semibold text-white">Invite a collaborator</h3>
                        <p class="mt-1 text-xs leading-5 text-zinc-500">By email. <strong class="font-medium text-zinc-300">Editors</strong> change files, run analyses and write notes; <strong class="font-medium text-zinc-300">viewers</strong> read and write notes. The invitation binds to their account the first time they sign in with that address.</p>
                        <form onsubmit={sendInvite} class="mt-3 flex flex-wrap gap-2">
                            <input type="email" bind:value={invite.email} required placeholder="colleague@university.edu" class="{inputClass} min-w-48 flex-1" aria-label="Email address" />
                            <select bind:value={invite.role} class="{selectClass} w-auto text-xs" aria-label="Role"><option value="editor">editor</option><option value="viewer">viewer</option></select>
                            <button type="submit" disabled={inviting} class={primary}>{inviting ? "Inviting…" : "Invite"}</button>
                        </form>
                    {:else}
                        <h3 class="text-sm font-semibold text-white">Roles</h3>
                        <p class="mt-1 text-xs leading-5 text-zinc-500">The owner invites people by email. Editors change files, run analyses and write notes; viewers read and write notes. {#if role === "viewer"}You are a viewer here.{:else if role === "editor"}You are an editor here: open a file from the Declarations tab and save it; versions are kept under your account.{/if}</p>
                    {/if}
                    {#if projectNotes.length || canNote}
                        <h3 class="mt-5 text-sm font-semibold text-white">Project notes</h3>
                        <ul class="mt-2 space-y-2">
                            {#each projectNotes as n (n.id)}
                                <li class="rounded-md border border-white/10 p-2.5 text-sm">
                                    <p class="flex flex-wrap items-center gap-2 text-xs text-zinc-500"><span class={badge(KIND_TONE[n.kind] ?? "zinc")}>{n.kind}</span><span>{who(n.author_email)}</span><span>· {ago(n.created_at)}</span>{#if n.status === "done"}<span class={badge("emerald")}>done</span>{/if}
                                        {#if mayEditNote(n) && !publicView}<span class="ml-auto flex gap-1"><button type="button" onclick={() => toggleDone(n)} class={small}>{n.status === "open" ? "Mark done" : "Reopen"}</button><button type="button" onclick={() => remove(n)} class="{small} hover:text-rose-300">Delete</button></span>{/if}</p>
                                    <p class="mt-1 whitespace-pre-wrap text-zinc-200">{n.body}</p>
                                </li>
                            {/each}
                        </ul>
                        {#if canNote}
                            <form onsubmit={(e) => { e.preventDefault(); post(null); }} class="mt-2 space-y-2">
                                <textarea bind:value={composer.body} rows="2" placeholder="A note for everyone on the project…" class="{textareaClass} font-sans" aria-label="Project note"></textarea>
                                <div class="flex items-center gap-2"><select bind:value={composer.kind} class="{selectClass} w-auto text-xs" aria-label="Kind"><option value="note">note</option><option value="question">question</option><option value="todo">todo</option></select><button type="submit" disabled={posting || !composer.body.trim()} class={btn}>Post</button></div>
                            </form>
                        {/if}
                    {/if}
                </div>
            </div>

        {:else}
            <div class="mt-3 grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]" role="tabpanel">
                <div class="rounded-lg border border-white/10">
                    <table class="w-full text-sm">
                        <thead class="bg-white/[0.03]"><tr><th class={th}>Taken</th><th class="{th} text-right">Proved</th><th class="{th} text-right">Sorry</th><th class="{th} text-right">Err</th><th class={th}></th></tr></thead>
                        <tbody class="divide-y divide-white/5">
                            {#each history as h, i (h.id)}
                                <tr class={h.id === snapshot?.id ? "bg-white/[0.04]" : ""}>
                                    <td class="{td} py-1.5 text-xs" title={when(h.created_at)}>{ago(h.created_at)}{#if i === 0}<span class="ml-1 text-zinc-500">latest</span>{/if}</td>
                                    <td class="{td} py-1.5 text-right font-mono text-xs text-emerald-300">{h.summary?.proved ?? 0}/{h.summary?.theorems ?? 0}</td>
                                    <td class="{td} py-1.5 text-right font-mono text-xs text-amber-300">{h.summary?.sorries ?? 0}</td>
                                    <td class="{td} py-1.5 text-right font-mono text-xs text-rose-300">{h.summary?.errors ?? 0}</td>
                                    <td class="{td} py-1.5 text-right">{#if h.id !== snapshot?.id}<button type="button" onclick={() => loadCompare(h.id)} class="{small} {compare?.id === h.id ? 'text-white' : ''}">compare</button>{/if}</td>
                                </tr>
                            {/each}
                            {#if !history.length}<tr><td colspan="5" class="{td} py-4 text-center text-xs text-zinc-500">No snapshots yet.</td></tr>{/if}
                        </tbody>
                    </table>
                </div>
                <div class="{card} p-4">
                    {#if !compare}<p class="text-sm text-zinc-500">Pick an older snapshot to see what changed since: declarations proved, broken, added or removed.</p>
                    {:else if diff}
                        <h3 class="text-sm font-semibold text-white">Since {when(compare.created_at)}</h3>
                        <dl class="mt-3 space-y-3 text-sm">
                            {#each [["Newly proved", diff.proved, "emerald"], ["Newly broken", diff.broken, "rose"], ["Back to sorry", diff.sorried, "amber"], ["Added", diff.added, "sky"], ["Removed", diff.removed, "zinc"]] as [label, list, tone]}
                                <div><dt class="text-xs text-zinc-500">{label} <span class="font-mono">{list.length}</span></dt><dd class="mt-1 flex flex-wrap gap-1">{#each list as d}<button type="button" onclick={() => reveal(d.name)} class="{badge(tone)} font-mono {focus}">{d.name}</button>{:else}<span class="text-xs text-zinc-600">none</span>{/each}</dd></div>
                            {/each}
                        </dl>
                    {/if}
                </div>
            </div>
        {/if}
    {/if}
</div>

{#if adding}
    <Modal title="Add a file to {project?.name}" onclose={() => (adding = null)}>
        <form onsubmit={createInProject} class="rounded-md border border-white/10 p-3">
            <label for="new-project-file" class="block text-sm font-medium text-zinc-200">New file in this project</label>
            <p class="mt-0.5 text-xs text-zinc-500">{project.repo_ready ? "Saved to the project repository" : "Saved to your files and attached here"} with the environment's default header, then opened in the workbench.</p>
            <div class="mt-2 flex gap-2"><input id="new-project-file" type="text" bind:value={adding.newName} placeholder="Basic/Defs.lean" class="{inputClass} font-mono" /><button type="submit" disabled={adding.saving || !adding.newName.trim()} class={primary}>Create</button></div>
        </form>
        <div class="mt-4">
            <div class="flex items-center justify-between"><p class="text-sm font-medium text-zinc-200">From your saved files</p><input type="search" bind:value={adding.q} placeholder="Filter" class="{inputClass} w-40" aria-label="Filter files" /></div>
            {#if adding.loading}
                <div class="mt-2 space-y-2">{#each [1, 2, 3] as _}<div class="wb-skeleton h-8"></div>{/each}</div>
            {:else}
                {@const list = adding.files.filter((f) => f.name.toLowerCase().includes(adding.q.toLowerCase()))}
                {#if !list.length}<p class="mt-2 text-xs text-zinc-500">{adding.files.length ? "No file matches." : "All your saved files are already in this project."}</p>
                {:else}
                    <ul class="mt-2 max-h-64 divide-y divide-white/5 overflow-auto rounded-md border border-white/10">
                        {#each list as f (f.id)}
                            <li><label class="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm hover:bg-white/[0.04]"><input type="checkbox" class="size-4 rounded border-white/20 bg-white/5 accent-sky-400" checked={adding.chosen.has(f.id)} onchange={() => { const s = new Set(adding.chosen); s.has(f.id) ? s.delete(f.id) : s.add(f.id); adding.chosen = s; }} /><span class="min-w-0 flex-1 truncate font-mono text-xs text-zinc-200">{f.name}</span><span class="text-xs text-zinc-500">{ago(f.updated_at)}</span></label></li>
                        {/each}
                    </ul>
                {/if}
                <div class="mt-3 flex justify-end gap-2"><button type="button" onclick={() => (adding = null)} class={btn}>Cancel</button><button type="button" onclick={addChosen} disabled={adding.saving || !adding.chosen.size} class={primary}>Add {adding.chosen.size || ""} file{adding.chosen.size === 1 ? "" : "s"}</button></div>
            {/if}
        </div>
    </Modal>
{/if}

<!-- Declaration side panel -->
{#if current}
    {@const s = STATUS[current.status] ?? STATUS.proved}
    {@const deps = [...new Set([...(current.local_value_dependencies ?? []), ...(current.local_type_dependencies ?? [])])]}
    {@const claims = claimsByDecl.get(current.name) ?? []}
    <aside class="wb-scroll fixed inset-x-0 bottom-0 z-40 max-h-[85vh] overflow-y-auto border-t border-white/10 bg-ink shadow-2xl shadow-black/50 lg:inset-x-auto lg:top-12 lg:right-0 lg:bottom-0 lg:max-h-none lg:w-[30rem] lg:border-t-0 lg:border-l" aria-label="Declaration {current.name}">
        <header class="sticky top-0 z-10 flex items-start gap-2 border-b border-white/10 bg-ink/95 px-4 py-2.5 backdrop-blur">
            <div class="min-w-0 flex-1">
                <h2 class="truncate font-mono text-base font-semibold text-white">{current.name}</h2>
                <p class="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-zinc-500"><span class="{badge('fuchsia')} font-mono">{current.kind}</span><span class={badge(s.tone)}><span aria-hidden="true">{s.glyph}</span> {s.label}</span><span class="font-mono">{current.file}{#if current.line}:{current.line}{/if}</span></p>
            </div>
            <button type="button" onclick={() => (selected = null)} class={icon} aria-label="Close panel"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" class="size-4" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15"/></svg></button>
        </header>
        <div class="space-y-4 p-4">
            <div class="flex flex-wrap gap-2">
                {#if files.find((f) => f.id === current.file_id)}<button type="button" onclick={() => openInWorkbench(current)} class={btn}>Open in workbench</button>{/if}
                {#if canNote && !claims.some((c) => c.author_email === myEmail())}<button type="button" onclick={() => claim(current.name)} disabled={posting} class={primary}>⚑ Claim this</button>{/if}
            </div>
            {#if claims.length}
                <p class="rounded-md border border-sky-400/25 bg-sky-400/[0.05] px-3 py-2 text-sm text-sky-200">⚑ Claimed by {claims.map((c) => who(c.author_email)).join(", ")}{claims.length === 1 ? ` · ${ago(claims[0].created_at)}` : ""}</p>
            {/if}
            {#if current.docstring}<Markdown source={current.docstring} compact class="rounded-md border border-emerald-400/20 bg-emerald-400/[0.04] p-3 [&_p]:text-zinc-200" />{/if}
            <div><p class="text-[11px] tracking-wide text-zinc-500 uppercase">Signature</p><pre class="wb-scroll mt-1 overflow-x-auto font-mono text-xs leading-5 text-zinc-100">{current.signature}</pre></div>
            {#if current.type}<div><p class="text-[11px] tracking-wide text-zinc-500 uppercase">Type</p><pre class="wb-scroll mt-1 overflow-x-auto font-mono text-xs leading-5 text-zinc-300">{current.type}</pre></div>{/if}
            {#if current.messages?.length}
                <ul class="space-y-1">{#each current.messages as m}<li class="rounded-md border px-2.5 py-1.5 font-mono text-xs whitespace-pre-wrap {m.severity === 'error' ? 'border-rose-400/30 bg-rose-400/[0.06] text-rose-200' : 'border-amber-300/30 bg-amber-300/[0.06] text-amber-200'}">{m.text}</li>{/each}</ul>
            {/if}
            <details><summary class="cursor-pointer text-xs text-zinc-400 hover:text-white {focus}">Source</summary><div class="mt-2"><CodeBlock code={current.declaration} label="source" /></div></details>
            <div class="grid gap-3 text-sm sm:grid-cols-2">
                <div><p class="text-[11px] tracking-wide text-zinc-500 uppercase">Depends on ({deps.length})</p><p class="mt-1 flex flex-wrap gap-1">{#each deps as n}{#if byName.has(n)}<button type="button" onclick={() => reveal(n)} class="{badge(STATUS[byName.get(n).status]?.tone ?? 'zinc')} font-mono {focus}">{n}</button>{:else}<span class="{badge('zinc')} font-mono">{n}</span>{/if}{:else}<span class="text-xs text-zinc-500">nothing local</span>{/each}</p></div>
                <div><p class="text-[11px] tracking-wide text-zinc-500 uppercase">Used by ({dependents.get(current.name)?.length ?? 0})</p><p class="mt-1 flex flex-wrap gap-1">{#each dependents.get(current.name) ?? [] as n}<button type="button" onclick={() => reveal(n)} class="{badge(STATUS[byName.get(n)?.status]?.tone ?? 'zinc')} font-mono {focus}">{n}</button>{:else}<span class="text-xs text-zinc-500">nothing yet</span>{/each}</p></div>
            </div>

            <!-- Notes thread -->
            <section aria-label="Notes" class="border-t border-white/10 pt-3">
                <h3 class="text-sm font-semibold text-white">Notes <span class="text-xs font-normal text-zinc-500">{currentNotes.length}</span></h3>
                {#if !currentNotes.length}<p class="mt-1 text-xs text-zinc-500">{canNote ? "Nothing yet. Claim it, ask a question or leave a todo." : "No notes."}</p>{/if}
                <ul class="mt-2 space-y-2">
                    {#each currentNotes as n (n.id)}
                        <li class="rounded-md border border-white/10 p-2.5 text-sm {n.status === 'done' ? 'opacity-70' : ''}">
                            <p class="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                                <span class="inline-flex size-5 items-center justify-center rounded-full bg-white/10 font-mono text-[9px] text-zinc-200" aria-hidden="true">{initials(n.author_email)}</span>
                                <span class="text-zinc-300">{who(n.author_email)}</span><span class={badge(KIND_TONE[n.kind] ?? "zinc")}>{n.kind}</span>{#if n.status === "done"}<span class={badge("emerald")}>done</span>{/if}<span title={when(n.created_at)}>{ago(n.created_at)}</span>
                                {#if mayEditNote(n) && !publicView}<span class="ml-auto flex gap-1"><button type="button" onclick={() => toggleDone(n)} class={small}>{n.status === "open" ? (n.kind === "claim" ? "Release" : "Mark done") : "Reopen"}</button><button type="button" onclick={() => remove(n)} class="{small} hover:text-rose-300" aria-label="Delete note">×</button></span>{/if}
                            </p>
                            <p class="mt-1 whitespace-pre-wrap text-zinc-200">{n.body}</p>
                        </li>
                    {/each}
                </ul>
                {#if canNote}
                    <form onsubmit={(e) => { e.preventDefault(); post(current.name); }} class="mt-3 space-y-2">
                        <textarea bind:value={composer.body} rows="3" placeholder="A note, a question for the others, or a todo…" class="{textareaClass} font-sans" aria-label="New note"></textarea>
                        <div class="flex items-center gap-2">
                            <select bind:value={composer.kind} class="{selectClass} w-auto text-xs" aria-label="Kind"><option value="note">note</option><option value="question">question</option><option value="todo">todo</option><option value="claim">claim</option></select>
                            <button type="submit" disabled={posting || !composer.body.trim()} class={btn}>{posting ? "Posting…" : "Post"}</button>
                        </div>
                    </form>
                {:else if !auth.session && !publicView}
                    <p class="mt-3 text-xs text-zinc-500">Sign in to leave notes.</p>
                {/if}
            </section>
        </div>
    </aside>
{/if}
