<script>
    // The workbench: an Explorer (projects, files, open editors) on the left for
    // signed-in users, a Lean editor in the middle with tabs (one EditorState per
    // tab, swapped into the single editor view), goals and results on the right, a
    // run bar on top. Also serves /app/files/<id>; ?project=<id> pre-expands that
    // project and opens its first file. Requests go to the engine; the
    // gateway records them for signed-in users, and this browser tab keeps its
    // own last 50 results (stores.sessionRuns).
    import { onMount, untrack } from "svelte";
    import LeanEditor from "../editor/LeanEditor.svelte";
    import GoalPanel from "../components/GoalPanel.svelte";
    import Problems from "../components/Problems.svelte";
    import ToolPanel from "../components/ToolPanel.svelte";
    import SymbolPalette from "../components/SymbolPalette.svelte";
    import Results from "../components/Results.svelte";
    import Snippets from "../components/Snippets.svelte";
    import Menu from "../components/Menu.svelte";
    import Modal from "../components/Modal.svelte";
    import CodeBlock from "../components/CodeBlock.svelte";
    import Explorer from "../components/Explorer.svelte";
    import { auth, prefs, savePrefs, catalog, loadCatalog, toast, sessionRuns, rememberRun, takeHandoff, handoff } from "../lib/stores.svelte.js";
    import { runTool, EngineError, fatal } from "../../lib/engine.js";
    import { groupTools, defaultValues, toBody, fromBody, encodeShare, decodeShare, exampleBody } from "../lib/form.js";
    import { flatten, lineOffset, toEditor } from "../lib/messages.js";
    import { href, navigate } from "../lib/router.js";
    import { getFile, createFile, saveFile, deleteFile, listFileNames, listVersions, forkFile, loadDraft, saveDraft, loadDrafts, saveDrafts } from "../data/files.js";
    import { getProject, projectFiles, latestSnapshot, addProjectFiles, analyzeProject } from "../data/projects.js";
    import { fuzzy, fileStatus as statusOf } from "../data/explorer.js";
    import { optionLabel, describeEnvironment } from "../lib/environment.js";
    import { EXAMPLES, DEFAULT_CONTENT } from "../lib/examples.js";
    import { ms, when, ago, byteLength, bytes, declaredNames, download, copyText, outcome } from "../lib/format.js";
    import { focus, btn, primary, ghost, icon, small, select as selectClass, input as inputClass, menuItem, badge, kbd } from "../lib/styles.js";
    import { rememberReturn, signInHref } from "../lib/auth.js";
    import { fileProjects, myMemberships, listMembers, roleOf, logEvent } from "../data/collab.js";

    let { route } = $props();

    // -- the active document ----------------------------------------------------------
    let text = $state("");
    let editor = $state.raw(null); // the createEditor handle (not proxied: it holds the CodeMirror view)
    let file = $state(null); // {id, user_id, name, environment, is_public, content} when a saved file is open
    let fileName = $state("Untitled.lean");
    let loadingFile = $state(false);
    const owned = $derived(!file || (auth.session && file.user_id === auth.session.user.id));
    // Projects this file belongs to, with my role in each ("shared via project …").
    let shared = $state([]); // [{id, name, user_id, role}]
    const editorRole = $derived(shared.some((p) => p.role === "owner" || p.role === "editor") || currentProject?.role === "owner" || currentProject?.role === "editor");
    const readOnly = $derived(!!file && !owned && !editorRole);
    let pendingLine = $state(null); // from a #L<n> hash: jump once the editor is ready
    const dirty = $derived(file ? text !== file.content : text.trim() !== "" && text !== DEFAULT_CONTENT);
    let cursor = $state({ line: 1, col: 1, selection: 0 });
    let abbreviation = $state(null);
    const names = $derived(declaredNames(text));

    // -- tabs -------------------------------------------------------------------------
    // Every open document is a tab: {key, file, name, text, state, scroll, diag}. The
    // active tab's values live in `text`/`file`/`fileName`/`diag` above and are stashed
    // back into the tab when another one is activated.
    let tabs = $state([]); // tab metadata is reactive; the EditorState inside is a class instance and stays raw
    let activeKey = $state(null);
    let untitledSeq = 0;
    const activeTab = $derived(tabs.find((t) => t.key === activeKey) ?? null);
    const showTabs = $derived(tabs.length > 1 || !!(activeTab?.file && currentProject));
    const tabDirty = (t) => (t.key === activeKey ? dirty : t.file ? t.text !== t.file.content : t.text.trim() !== "");

    function stash() {
        const t = tabs.find((x) => x.key === activeKey);
        if (!t) return;
        t.text = text; t.file = file; t.name = fileName; t.diag = diag;
        if (editor) { t.state = editor.getState(); t.scroll = editor.getScroll(); }
    }
    function activate(key) {
        if (key === activeKey) return;
        stash();
        const t = tabs.find((x) => x.key === key);
        if (!t) return;
        activeKey = key;
        file = t.file; fileName = t.name; text = t.text;
        diag = t.diag ?? { problems: [], states: null, offset: 0, text: null };
        multi = null;
        if (editor) {
            editor.swap(t.state ?? editor.createState(t.text), t.scroll ?? 0);
            editor.setDiagnostics(diag.problems.filter((p) => p.line != null));
        }
        // The project this file belongs to becomes the current one (check all, save into…).
        if (t.file) { const owner = projectOf(t.file.id); if (owner) currentProject = owner; }
        if (t.file) history.replaceState(null, "", href("file", { id: t.file.id }) + (currentProject ? `?project=${currentProject.id}` : "") + location.hash);
        else if (currentProject) history.replaceState(null, "", href("workbench") + `?project=${currentProject.id}`);
    }
    // Open a saved file as a tab. A preview tab (single click in the Explorer, shown
    // in italics) is replaced by the next preview; editing or a double click pins
    // it. Unsaved text from an earlier session (per-file drafts) comes back.
    function openTab(f, { line = null, draft = true, preview = false, project = null, activate: focusIt = true } = {}) {
        if (project) currentProject = project;
        const existing = tabs.find((t) => t.file?.id === f.id);
        if (existing) {
            existing.file = { ...existing.file, ...f, content: existing.file.content ?? f.content };
            if (!preview) existing.preview = false;
            if (focusIt) activate(existing.key);
        } else {
            let content = f.content;
            if (draft) {
                const d = loadDrafts()[f.id];
                if (d && typeof d.text === "string" && d.text !== f.content) { content = d.text; toast(`Restored unsaved changes to ${f.name}`, { timeout: 2500 }); }
            }
            const previewTab = preview ? tabs.find((t) => t.preview && !tabDirty(t)) : null;
            if (previewTab) {
                if (previewTab.key === activeKey) stash();
                Object.assign(previewTab, { key: f.id, file: f, name: f.name, text: content, state: null, scroll: 0, diag: null, preview: true });
                tabs = [...tabs];
                if (focusIt) { activeKey = null; activate(f.id); }
            } else {
                tabs = [...tabs, { key: f.id, file: f, name: f.name, text: content, state: null, scroll: 0, diag: null, preview }];
                if (focusIt) activate(f.id);
            }
        }
        if (line) pendingLine = line;
    }
    function pinTab(key) { const t = tabs.find((x) => x.key === key); if (t?.preview) { t.preview = false; } }
    // Editing a preview tab pins it.
    $effect(() => { void text; const t = activeTab; if (t?.preview && t.file && text !== t.file.content) untrack(() => pinTab(t.key)); });
    function newTab(content = "", name = "Untitled.lean") {
        const key = `untitled-${++untitledSeq}`;
        tabs = [...tabs, { key, file: null, name, text: content, state: null, scroll: 0, diag: null, preview: false }];
        activate(key);
    }
    function closeTab(key) {
        const t = tabs.find((x) => x.key === key);
        if (!t) return;
        const isActive = key === activeKey;
        if (isActive) stash();
        if (tabDirty(t) && !t.file && !confirm(`Close ${t.name}? Its unsaved text has nowhere to go.`)) return;
        if (tabDirty(t) && t.file) rememberDraft(t); // the draft survives the tab
        const index = tabs.indexOf(t);
        tabs = tabs.filter((x) => x.key !== key);
        if (isActive) {
            const next = tabs[Math.min(index, tabs.length - 1)];
            if (next) { activeKey = null; activate(next.key); }
            else { activeKey = null; file = null; fileName = "Untitled.lean"; setText(""); if (auth.session) newTab(); }
        }
    }
    function cycleTab(step) {
        if (tabs.length < 2) return;
        const i = tabs.findIndex((t) => t.key === activeKey);
        activate(tabs[(i + step + tabs.length) % tabs.length].key);
    }

    // -- explorer and the current project ----------------------------------------------
    let explorer = $state.raw(null); // the Explorer component (refresh())
    let explorerData = $state({ projects: [], files: [] });
    let currentProject = $state(null); // {id, name, role, environment, files, summary} of the active file (or ?project=)
    let pendingProject = $state(null); // ?project=<id>: expand it and open its first file once the explorer loads
    // Open by default for signed-in users (they have files and projects to show); anonymous
    // visitors start collapsed and can open it to read the note.
    const explorerOpen = $derived(prefs.explorer === true || (!!auth.session && prefs.explorer !== false));
    function toggleExplorer() { prefs.explorer = !explorerOpen; savePrefs(); }
    function projectOf(fileId) { return explorerData.projects.find((p) => p.files.some((f) => f.id === fileId)) ?? null; }
    const allFiles = $derived([...explorerData.projects.flatMap((p) => p.files.map((f) => ({ f, project: p }))), ...explorerData.files.map((f) => ({ f, project: null }))]);
    function onExplorerLoaded(data) {
        explorerData = data;
        // Refresh the current project's role/summary from the explorer's view of it.
        if (currentProject) { const p = data.projects.find((x) => x.id === currentProject.id); if (p) currentProject = { ...currentProject, ...p, files: p.files }; }
        if (pendingProject) {
            const p = data.projects.find((x) => x.id === pendingProject);
            pendingProject = null;
            if (p) { currentProject = p; if (!route.params.id && !tabs.some((t) => t.file) && p.files.length) openSavedFile(p.files[0], { project: p }); }
        }
    }
    // Explorer rows carry no content: fetch the file, then open the tab.
    async function openSavedFile(f, options = {}) {
        if (f.content != null) { openTab(f, options); return; }
        try { const full = await getFile(f.id); if (full) openTab(full, options); } catch (error) { toast(error.message, { tone: "rose" }); }
    }
    async function loadProjectFromQuery(id) {
        // A direct ?project= link: current project, before the explorer has loaded.
        try {
            const [p, files, snap, members] = await Promise.all([getProject(id), projectFiles(id), latestSnapshot(id).catch(() => null), listMembers(id).catch(() => [])]);
            if (!p) return null;
            currentProject = { id: p.id, name: p.name, user_id: p.user_id, environment: p.environment, role: roleOf(p, members), files, summary: snap?.summary ?? null };
            if (p.environment && environments.some((e) => e.name === p.environment)) prefs.environment = p.environment;
            return currentProject;
        } catch (error) { toast(error.message || String(error), { tone: "rose" }); return null; }
    }
    async function analyzeFromExplorer(p) {
        try {
            const files = await projectFiles(p.id);
            if (!files.length) { toast("The project has no files.", { tone: "amber" }); return; }
            const env = p.environment && environments.some((e) => e.name === p.environment) ? p.environment : prefs.environment;
            toast(`Analysing ${p.name}…`, { timeout: 2500 });
            await analyzeProject({ id: p.id }, files, env, () => {});
            toast(`${p.name} analysed`, { tone: "emerald" });
            explorer?.refresh();
        } catch (error) { toast(`Analysis failed: ${error.message}`, { tone: "rose" }); }
    }
    async function addToProject(f, p) {
        try { await addProjectFiles(p.id, [f.id], new Map([[f.id, f.name]])); toast(`Added to ${p.name}`, { tone: "emerald", timeout: 1500 }); explorer?.refresh(); }
        catch (error) { toast(error.message, { tone: "rose" }); }
    }
    async function deleteFromExplorer(f) {
        if (!confirm(`Delete “${f.name}”? Its versions go with it.`)) return;
        try {
            await deleteFile(f.id);
            const t = tabs.find((x) => x.file?.id === f.id);
            if (t) { t.file = null; tabs = tabs.filter((x) => x.key !== t.key); if (t.key === activeKey) { activeKey = null; const next = tabs[0]; if (next) activate(next.key); else { file = null; fileName = "Untitled.lean"; setText(""); newTab(); } } }
            forgetDraft(f.id);
            toast("Deleted", { tone: "emerald", timeout: 1500 });
            explorer?.refresh();
        } catch (error) { toast(error.message, { tone: "rose" }); }
    }
    async function forkFromExplorer(f) {
        try { const full = await getFile(f.id); const copy = await forkFile(full); explorer?.refresh(); openTab(copy); toast("Forked to your files", { tone: "emerald" }); }
        catch (error) { toast(error.message, { tone: "rose" }); }
    }
    let quickOpen = $state(null); // null | {q, index}
    const quickMatches = $derived.by(() => {
        if (!quickOpen) return [];
        return allFiles.map((x) => ({ ...x, s: fuzzy(x.f.name, quickOpen.q) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s || a.f.name.localeCompare(b.f.name)).slice(0, 20);
    });
    function quickKeydown(event) {
        if (event.key === "Escape") { event.preventDefault(); quickOpen = null; }
        else if (event.key === "ArrowDown") { event.preventDefault(); quickOpen.index = Math.min(quickMatches.length - 1, quickOpen.index + 1); }
        else if (event.key === "ArrowUp") { event.preventDefault(); quickOpen.index = Math.max(0, quickOpen.index - 1); }
        else if (event.key === "Enter") { event.preventDefault(); const m = quickMatches[quickOpen.index]; if (m) { quickOpen = null; openSavedFile(m.f, { project: m.project }); } }
    }

    // -- tools -----------------------------------------------------------------------
    const tools = $derived(catalog.tools);
    const environments = $derived(catalog.environments ?? []);
    const groups = $derived(tools ? groupTools(tools) : []);
    let toolValues = $state({}); // tool name -> form values
    let panelTool = $state(null); // the tool whose arguments panel is open
    let attempted = $state(false);
    const HIDDEN = new Set(["content", "environment"]);
    function needsPanel(name) {
        const spec = tools?.[name];
        return !!spec && (spec.inputs ?? []).some((i) => i.required && !HIDDEN.has(i.name));
    }
    function valuesFor(name) {
        return toolValues[name] ?? (tools?.[name] ? defaultValues(tools[name]) : {});
    }
    function ensureValues(name) {
        if (!toolValues[name] && tools?.[name]) toolValues[name] = defaultValues(tools[name]);
    }
    // Request body for a tool: the form values plus the editor's text as content
    // (or the first merge document). Returns {body, problems}.
    function requestFor(name, content = text) {
        const spec = tools?.[name];
        if (!spec) return { body: {}, problems: ["Unknown tool."] };
        const { body, problems } = toBody(spec, valuesFor(name), prefs.environment);
        if (name === "merge") body.documents = [content, ...(body.documents ?? []).filter((d) => d.trim())];
        else body.content = content;
        const filtered = problems.filter((p) => !p.startsWith("content ") && !p.startsWith("documents "));
        if (!content.trim()) filtered.unshift("The editor is empty.");
        if (!prefs.environment) filtered.unshift("Choose an environment.");
        return { body, problems: filtered };
    }
    const panelProblems = $derived(panelTool && attempted ? requestFor(panelTool).problems : []);

    // -- running ----------------------------------------------------------------------
    let run = $state({ state: "idle", tool: "", result: null, error: null, body: null }); // idle | running | done | failed
    let controller = null;
    let elapsed = $state(0);
    let timer;
    const running = $derived(run.state === "running");

    // Diagnostics from the last run that had Lean messages, in editor coordinates.
    let diag = $state({ problems: [], states: null, offset: 0, text: null });
    const stale = $derived(diag.text != null && diag.text !== text);
    // "Check all project files": problems across files, shown instead of the active tab's.
    let multi = $state(null); // null | {problems: [...with file/fileId], at}

    async function execute(name, { fromPanel = false } = {}) {
        if (!tools?.[name] || running) return;
        ensureValues(name);
        attempted = true;
        const { body, problems } = requestFor(name);
        if (problems.length) {
            if (needsPanel(name) || fromPanel) { panelTool = name; } else toast(problems[0], { tone: "amber" });
            return;
        }
        attempted = false;
        if (route.name === "workbench" && !currentProject && !file) history.replaceState(null, "", location.pathname + location.search + encodeShare(name, body));
        controller = new AbortController();
        const mine = controller;
        const started = Date.now();
        elapsed = 0;
        clearInterval(timer);
        timer = setInterval(() => (elapsed = Math.round((Date.now() - started) / 1000)), 1000);
        run = { state: "running", tool: name, result: null, error: null, body };
        rightTab = "result";
        const textAtRun = text;
        const tabAtRun = activeKey;
        try {
            const result = await runTool(name, body, { signal: mine.signal });
            if (mine !== controller) return;
            run = { state: "done", tool: name, result, error: null, body };
            rememberRun({ tool: name, body, result, error: null, startedAt: started, durationMs: Date.now() - started });
            if (tabAtRun === activeKey) { multi = null; applyDiagnostics(result, textAtRun); }
        } catch (error) {
            if (mine !== controller || error?.kind === "aborted") return;
            const err = error instanceof EngineError ? error : new EngineError("network", String(error?.message || error));
            run = { state: "failed", tool: name, result: null, error: err, body };
            rememberRun({ tool: name, body, result: null, error: err, startedAt: started, durationMs: Date.now() - started });
            toast(err.message, { tone: "rose" });
        } finally {
            if (mine === controller) { clearInterval(timer); controller = null; }
        }
    }

    function cancel() {
        controller?.abort();
        controller = null;
        clearInterval(timer);
        if (running) run = { state: "idle", tool: "", result: null, error: null, body: null };
        checkingAll = null;
    }

    // Messages and proof states of a result, in editor coordinates for `textAtRun`.
    function diagnosticsOf(result, textAtRun, previousStates = null) {
        const offset = lineOffset(textAtRun, result.content);
        const lineCount = textAtRun.split("\n").length;
        const problems = [...flatten(result.lean_messages, "lean"), ...flatten(result.tool_messages, "tool")]
            .map((m) => toEditor(m, offset, lineCount))
            .filter((m) => !(m.line == null && m.severity === "info" && /default header was substituted/.test(m.text)));
        const states = Array.isArray(result.proof_states) ? result.proof_states.map((s) => ({ ...s, line: s.line - offset })).filter((s) => s.line >= 1 && s.line <= lineCount) : previousStates;
        return { problems, states, offset, text: textAtRun };
    }
    // Map the result's messages and proof states onto the editor.
    function applyDiagnostics(result, textAtRun) {
        if (!result || typeof result !== "object" || result.user_error || result.internal_error || result.error) return;
        diag = diagnosticsOf(result, textAtRun, diag.states && diag.text === textAtRun ? diag.states : null);
        editor?.setDiagnostics(diag.problems.filter((p) => p.line != null));
    }

    // Check every project file in turn; the Problems panel then groups by file.
    let checkingAll = $state(null); // null | {index, total, name}
    async function checkAll() {
        if (!currentProject || running || checkingAll || !tools?.check) return;
        stash();
        const problems = [];
        const summary = [];
        checkingAll = { index: 0, total: 0, name: "loading files" };
        try {
            const list = await projectFiles(currentProject.id);
            for (let i = 0; i < list.length; i++) {
                const f = list[i];
                checkingAll = { index: i, total: list.length, name: f.name };
                const content = tabs.find((t) => t.file?.id === f.id)?.text ?? f.content;
                const { body, problems: issues } = requestFor("check", content);
                if (issues.length) { summary.push({ file: f, note: issues[0] }); continue; }
                const started = Date.now();
                const result = await runTool("check", body);
                rememberRun({ tool: "check", body, result, error: null, startedAt: started, durationMs: Date.now() - started });
                const bad = fatal(result);
                if (bad) { problems.push({ line: null, col: null, severity: "error", text: bad.message, source: "tool", file: f.name, fileId: f.id }); continue; }
                const d = diagnosticsOf(result, content);
                for (const p of d.problems) problems.push({ ...p, file: f.name, fileId: f.id });
                const tab = tabs.find((t) => t.file?.id === f.id);
                if (tab && tab.text === content) tab.diag = d;
                if (tab?.key === activeKey) { diag = d; editor?.setDiagnostics(d.problems.filter((p) => p.line != null)); }
                summary.push({ file: f, okay: result.okay, errors: d.problems.filter((p) => p.severity === "error").length });
            }
            multi = { problems, at: Date.now() };
            prefs.problemsOpen = true;
            const failing = summary.filter((s) => s.okay === false).length;
            toast(failing ? `${failing} of ${summary.length} files have errors` : `All ${summary.length} files check`, { tone: failing ? "amber" : "emerald" });
        } catch (error) {
            toast(error.message || String(error), { tone: "rose" });
        } finally { checkingAll = null; }
    }

    // A #L<n> link: move to that line once the editor exists.
    $effect(() => {
        if (editor && pendingLine) { const line = pendingLine; pendingLine = null; queueMicrotask(() => editor?.goTo(line, 0)); }
    });

    // Goal line highlight follows the cursor when goals are shown.
    $effect(() => {
        if (!editor) return;
        if (!diag.states || !prefs.goalsOpen) { editor.setGoalLine(null); return; }
        const s = diag.states.find((x) => x.line === cursor.line) ?? null;
        editor.setGoalLine(s ? s.line : null);
    });

    function selectTool(name) {
        ensureValues(name);
        if (needsPanel(name)) { panelTool = name; attempted = false; } else execute(name);
    }
    function openPanel(name) { ensureValues(name); panelTool = name; attempted = false; }

    function loadToolExample(name) {
        const spec = tools?.[name];
        const example = exampleBody(spec);
        if (!example) return;
        toolValues[name] = fromBody(spec, example);
        const content = name === "merge" ? example.documents?.[0] : example.content;
        if (typeof content === "string") setText(content);
        if (name === "merge" && Array.isArray(example.documents)) toolValues[name].documents = example.documents.slice(1);
        if (environments.some((e) => e.name === example.environment)) prefs.environment = example.environment;
    }

    // Load a request (share link, hand-off from Runs/Docs): tool + body.
    function loadRequest(name, body) {
        if (!tools?.[name]) return false;
        const spec = tools[name];
        toolValues[name] = fromBody(spec, body);
        const content = name === "merge" ? body.documents?.[0] : body.content;
        if (typeof content === "string") { if (file) newTab(content); else setText(content); }
        if (name === "merge" && Array.isArray(body.documents)) toolValues[name].documents = body.documents.slice(1);
        if (body.environment && environments.some((e) => e.name === body.environment)) prefs.environment = body.environment;
        if (needsPanel(name) || Object.keys(body).some((k) => !HIDDEN.has(k) && k !== "content" && k !== "documents")) panelTool = name;
        return true;
    }

    // -- the text and files -----------------------------------------------------------
    function setText(value) {
        text = value;
        diag = { problems: [], states: null, offset: 0, text: null };
        multi = null;
        editor?.setDiagnostics([]);
    }

    function newFile(content = "") {
        if (auth.session || tabs.length > 1 || file) { newTab(content); return; }
        if (dirty && !confirm("Discard the unsaved changes in the editor?")) return;
        file = null;
        fileName = "Untitled.lean";
        setText(content);
        if (route.name !== "workbench") navigate(href("workbench"), { replace: true });
    }

    async function openFile(id, { projectHint = null } = {}) {
        loadingFile = true;
        try {
            const f = await getFile(id);
            if (!f) { toast("That file does not exist or is private.", { tone: "rose" }); navigate(href("workbench"), { replace: true }); return; }
            const m = /^#L(\d+)/.exec(location.hash);
            const line = m ? Number(m[1]) : null;
            shared = [];
            let roles = [];
            if (auth.session) {
                try {
                    const [projects, memberships] = await Promise.all([fileProjects(id), myMemberships()]);
                    roles = projects.map((p) => ({ ...p, role: p.user_id === auth.session.user.id ? "owner" : memberships.get(p.id) ?? null }));
                    shared = roles;
                } catch { /* not shared with me */ }
            }
            // A file inside one of my projects makes that the current project (the Explorer expands it).
            const pid = projectHint ?? roles.find((p) => p.role)?.id ?? null;
            if (pid && currentProject?.id !== pid) { const known = explorerData.projects.find((p) => p.id === pid); if (known) currentProject = known; else await loadProjectFromQuery(pid); }
            if (auth.session) openTab(f, { line, project: currentProject?.files.some((x) => x.id === f.id) ? currentProject : null });
            else {
                // Anonymous: the single document.
                const key = f.id;
                tabs = [{ key, file: f, name: f.name, text: f.content, state: null, scroll: 0, diag: null, preview: false }];
                activeKey = null;
                activate(key);
                if (line) pendingLine = line;
            }
            if (f.environment && !currentProject && environments.some((e) => e.name === f.environment)) prefs.environment = f.environment;
        } catch (error) {
            toast(error.message || String(error), { tone: "rose" });
        } finally {
            loadingFile = false;
        }
    }

    let saving = $state(false);
    let saveAs = $state(null); // {name, mode: "save" | "copy" | "rename" | "project"}
    async function save() {
        if (!auth.session) { toast("Sign in to save files.", { tone: "amber", action: { label: "Sign in", run: () => { rememberReturn(); navigate(signInHref); } } }); return; }
        if (readOnly) { saveAs = { name: `${fileName.replace(/\.lean$/, "")} (fork).lean`, mode: "copy" }; return; }
        if (!file) { saveAs = { name: suggestName(), mode: currentProject?.role && currentProject.role !== "viewer" ? "project" : "save" }; return; }
        saving = true;
        try {
            const changed = text !== file.content;
            file = await saveFile(file.id, { content: text, environment: prefs.environment }, file.content);
            const t = tabs.find((x) => x.key === activeKey);
            if (t) { t.file = file; t.text = text; }
            forgetDraft(file.id);
            pinTab(activeKey);
            toast("Saved", { tone: "emerald", timeout: 1500 });
            if (changed) notifyProjects(file);
            if (changed) explorer?.refresh();
        } catch (error) {
            toast(`Could not save: ${error.message}`, { tone: "rose" });
        } finally { saving = false; }
    }
    // Save a tab that is not active (Save all).
    async function saveTab(t) {
        if (t.key === activeKey) return save();
        if (!t.file || !auth.session) return;
        const changed = t.text !== t.file.content;
        t.file = await saveFile(t.file.id, { content: t.text, environment: prefs.environment }, t.file.content);
        forgetDraft(t.file.id);
        if (changed) notifyProjects(t.file);
    }
    async function saveAll() {
        const open = tabs.filter((t) => t.file && tabDirty(t));
        if (!open.length) { toast("Nothing to save.", { timeout: 1200 }); return; }
        saving = true;
        try { for (const t of open) await saveTab(t); toast(`Saved ${open.length} file${open.length === 1 ? "" : "s"}`, { tone: "emerald", timeout: 1500 }); }
        catch (error) { toast(`Could not save: ${error.message}`, { tone: "rose" }); }
        finally { saving = false; }
    }
    // The change feed of every project this file belongs to (where I may write).
    function notifyProjects(f) {
        const ids = new Set(shared.filter((x) => x.role).map((x) => x.id));
        const owner = projectOf(f.id);
        if (owner?.role) ids.add(owner.id);
        if (currentProject?.role && currentProject.files?.some((x) => x.id === f.id)) ids.add(currentProject.id);
        for (const id of ids) logEvent(id, "file_saved", { file_id: f.id, name: f.name });
    }
    function suggestName() {
        const first = names[0]?.name;
        return first ? `${first.replace(/[^\w.]+/g, "_")}.lean` : "Untitled.lean";
    }
    async function confirmSaveAs(event) {
        event?.preventDefault();
        const name = saveAs.name.trim();
        if (!name) return;
        saving = true;
        try {
            if (saveAs.mode === "rename" && file) {
                file = await saveFile(file.id, { name }, file.content);
                fileName = name;
                const t = tabs.find((x) => x.key === activeKey); if (t) { t.file = file; t.name = name; }
                toast("Renamed", { tone: "emerald", timeout: 1500 });
                explorer?.refresh();
            } else if (saveAs.mode === "renameFile" && saveAs.file) {
                const updated = await saveFile(saveAs.file.id, { name }, undefined);
                const t = tabs.find((x) => x.file?.id === updated.id); if (t) { t.file = { ...t.file, name }; t.name = name; if (t.key === activeKey) { fileName = name; file = { ...file, name }; } }
                toast("Renamed", { tone: "emerald", timeout: 1500 });
                explorer?.refresh();
            } else if (saveAs.mode === "newInProject" && saveAs.project) {
                const p = saveAs.project;
                const env = p.environment && environments.some((e) => e.name === p.environment) ? p.environment : prefs.environment;
                const header = environments.find((e) => e.name === env)?.imports ?? "import Mathlib";
                const created = await createFile({ name: name.endsWith(".lean") ? name : `${name}.lean`, content: `${header}\n\n`, environment: env });
                await addProjectFiles(p.id, [created.id], new Map([[created.id, created.name]]));
                currentProject = p;
                openTab(created, { draft: false, project: p });
                toast(`File created in ${p.name}`, { tone: "emerald", timeout: 1500 });
                explorer?.refresh();
            } else {
                const created = await createFile({ name, content: text, environment: prefs.environment });
                if (saveAs.mode === "project" && currentProject) {
                    await addProjectFiles(currentProject.id, [created.id], new Map([[created.id, created.name]]));
                }
                explorer?.refresh();
                file = created;
                fileName = created.name;
                const t = tabs.find((x) => x.key === activeKey);
                if (t) { t.file = created; t.name = created.name; t.key = created.id; activeKey = created.id; tabs = [...tabs]; }
                toast(saveAs.mode === "copy" ? "Copied to your files" : "Saved", { tone: "emerald", timeout: 1500 });
                history.replaceState(null, "", href("file", { id: created.id }) + (saveAs.mode === "project" && currentProject ? `?project=${currentProject.id}` : ""));
            }
            saveAs = null;
        } catch (error) {
            toast(`Could not save: ${error.message}`, { tone: "rose" });
        } finally { saving = false; }
    }
    async function togglePublic() {
        if (!file || !owned) return;
        try {
            file = await saveFile(file.id, { is_public: !file.is_public }, file.content);
            toast(file.is_public ? "Anyone with the link can read this file." : "The file is private again.", { tone: "emerald" });
        } catch (error) { toast(error.message, { tone: "rose" }); }
    }
    async function fork() {
        if (!auth.session) { toast("Sign in to keep a copy.", { tone: "amber" }); return; }
        try {
            const copy = await forkFile({ ...file, content: text });
            navigate(href("file", { id: copy.id }));
            toast("Forked to your files", { tone: "emerald" });
        } catch (error) { toast(error.message, { tone: "rose" }); }
    }
    async function copyShare() {
        const url = location.origin + href("workbench") + encodeShare(run.tool || panelTool || "check", requestFor(run.tool || panelTool || "check").body);
        toast((await copyText(url)) ? "Share link copied" : "Could not copy; the address bar has the link");
    }
    async function copyFileLink() {
        if (!file) return;
        toast((await copyText(location.origin + href("file", { id: file.id }))) ? "File link copied" : "Could not copy");
    }

    // Open dialog
    let opening = $state(null); // null | {files, q, loading}
    async function showOpen() {
        if (!auth.session) { toast("Sign in to open saved files.", { tone: "amber" }); return; }
        opening = { files: [], q: "", loading: true };
        try { opening.files = await listFileNames(); } catch (error) { toast(error.message, { tone: "rose" }); }
        opening.loading = false;
    }
    // Versions drawer
    let versions = $state(null); // null | {list, selected, loading}
    async function showVersions() {
        if (!file) return;
        versions = { list: [], selected: null, loading: true };
        try { versions.list = await listVersions(file.id); } catch (error) { toast(error.message, { tone: "rose" }); }
        versions.loading = false;
    }
    function restoreVersion(v) {
        setText(v.content);
        versions = null;
        toast("Version restored into the editor; save to keep it.");
    }

    function downloadLean() { download(fileName.endsWith(".lean") ? fileName : `${fileName}.lean`, text, "text/plain"); }

    // -- panes ------------------------------------------------------------------------
    let rightTab = $state("result"); // result | history | snippets
    let historySelected = $state(null);
    function showHistory(entry) {
        historySelected = entry.id;
        run = entry.error ? { state: "failed", tool: entry.tool, result: null, error: entry.error, body: entry.body } : { state: "done", tool: entry.tool, result: entry.result, error: null, body: entry.body };
        rightTab = "result";
    }

    // Jump to a line, in another project file when `fileId` is given.
    function jump(line, col = 0, fileId = null) {
        if (fileId && fileId !== file?.id) {
            const f = currentProject?.files?.find((x) => x.id === fileId) ?? allFiles.find((x) => x.f.id === fileId)?.f;
            if (f) { openSavedFile(f, { line, project: projectOf(fileId) }); return; }
        }
        editor?.goTo(line, col);
    }
    // Hand the file to Eureka's prover (/app/prove).
    function prove() {
        if (!text.trim()) { toast("The editor is empty.", { tone: "amber" }); return; }
        handoff.request = { tool: "prove", body: { content: text } };
        navigate(href("prove"));
    }
    function insertSymbol(symbol) { editor?.insert(symbol); }

    // -- shortcuts --------------------------------------------------------------------------
    function keydown(event) {
        const mod = event.ctrlKey || event.metaKey;
        // Tabs and quick-open work from anywhere, the editor included.
        if (auth.session && mod && (event.key === "p" || event.key === "P") && !event.shiftKey) { event.preventDefault(); quickOpen = { q: "", index: 0 }; return; }
        if (mod && (event.key === "b" || event.key === "B") && !event.shiftKey && !event.altKey) { event.preventDefault(); toggleExplorer(); return; }
        if (showTabs) {
            if (mod && event.key === "Tab") { event.preventDefault(); cycleTab(event.shiftKey ? -1 : 1); return; }
            if (event.altKey && (event.key === "ArrowRight" || event.key === "ArrowLeft")) { event.preventDefault(); cycleTab(event.key === "ArrowRight" ? 1 : -1); return; }
            if (event.altKey && /^[1-9]$/.test(event.key)) { const t = tabs[Number(event.key) - 1]; if (t) { event.preventDefault(); activate(t.key); } return; }
            if (mod && (event.key === "w" || event.key === "W") && activeTab && !event.shiftKey) { event.preventDefault(); closeTab(activeTab.key); return; }
        }
        if (event.target.closest?.(".cm-editor")) return; // the editor has its own bindings for the rest
        if (mod && event.key === "Enter") { event.preventDefault(); if (event.shiftKey) execute("extract_proof_states"); else execute("check"); }
        else if (mod && (event.key === "s" || event.key === "S")) { event.preventDefault(); if (event.shiftKey) saveAll(); else save(); }
    }

    // -- drafts -------------------------------------------------------------------------------
    // Single-file flow: the one draft as before. Project mode: unsaved text per file id.
    let draftTimer;
    function rememberDraft(t) {
        if (!t.file) return;
        const drafts = loadDrafts();
        if (tabDirty(t)) drafts[t.file.id] = { text: t.key === activeKey ? text : t.text, savedAt: Date.now() };
        else delete drafts[t.file.id];
        saveDrafts(drafts);
    }
    function forgetDraft(fileId) { const drafts = loadDrafts(); if (drafts[fileId]) { delete drafts[fileId]; saveDrafts(drafts); } }
    $effect(() => {
        const snapshot = { text, fileId: file?.id ?? null, name: fileName, environment: prefs.environment, tool: panelTool };
        const signedIn = !!auth.session;
        clearTimeout(draftTimer);
        draftTimer = setTimeout(() => {
            const t = tabs.find((x) => x.key === activeKey);
            if (signedIn && t?.file) rememberDraft(t);
            else saveDraft(snapshot);
        }, 600);
    });
    $effect(() => { void prefs.fontSize; void prefs.wrap; void prefs.palette; void prefs.goalsOpen; void prefs.problemsOpen; void prefs.environment; void prefs.explorer; savePrefs(); });

    // -- loading ----------------------------------------------------------------------------
    let initialised = false;
    function queryProject() { return new URLSearchParams(location.search).get("project"); }
    async function initialise() {
        await loadCatalog();
        if (!tools) return;
        initialised = true;
        const id = route.params.id;
        const pid = queryProject();
        if (pid && auth.session) { pendingProject = pid; await loadProjectFromQuery(pid); }
        if (id) { await openFile(id, { projectHint: currentProject?.id ?? null }); return; }
        if (currentProject) {
            // The project's first file, or an empty tab.
            pendingProject = null;
            if (currentProject.files.length) openTab(currentProject.files[0], { project: currentProject }); else newTab();
            return;
        }
        newTab("");
        const pending = tools[handoff.request?.tool] ? takeHandoff() : null;
        if (pending && loadRequest(pending.tool, pending.body)) { if (pending.autorun) execute(pending.tool); return; }
        const sharedReq = decodeShare(location.hash) ?? decodeShare(location.search.replace(/^\?/, "#"));
        if (sharedReq?.tool && tools[sharedReq.tool]) { const { tool: name, ...body } = sharedReq; if (loadRequest(name, body)) return; }
        const draft = loadDraft();
        if (draft && typeof draft.text === "string" && draft.text.trim()) {
            if (draft.fileId && auth.session) { await openFile(draft.fileId); if (file && draft.text !== file.content) setText(draft.text); return; }
            setText(draft.text);
            fileName = draft.name || "Untitled.lean";
            return;
        }
        setText(DEFAULT_CONTENT);
    }
    // The session must be known before deciding which project a file opens in.
    let started = false;
    $effect(() => {
        if (auth.session === undefined || started) return;
        started = true;
        untrack(() => initialise());
    });
    onMount(() => {
        window.addEventListener("keydown", keydown);
        const unload = () => { const t = tabs.find((x) => x.key === activeKey); if (auth.session && t?.file) rememberDraft(t); };
        window.addEventListener("beforeunload", unload);
        return () => { window.removeEventListener("keydown", keydown); window.removeEventListener("beforeunload", unload); cancel(); clearTimeout(draftTimer); };
    });
    // Route changes while mounted: a different file, or back to the plain workbench.
    $effect(() => {
        const id = route.params.id;
        untrack(() => {
            if (!initialised) return;
            if (id && id !== file?.id) {
                const open = tabs.find((t) => t.file?.id === id);
                if (open) { activate(open.key); const m = /^#L(\d+)/.exec(location.hash); if (m) pendingLine = Number(m[1]); }
                else openFile(id, { projectHint: queryProject() ?? null });
            }
        });
    });
    // Hand-offs arriving while mounted (Runs → "Open in workbench").
    $effect(() => {
        const pending = handoff.request;
        untrack(() => { if (pending && tools?.[pending.tool] && initialised) { takeHandoff(); if (loadRequest(pending.tool, pending.body) && pending.autorun) execute(pending.tool); } });
    });
</script>

<div class="flex min-h-[calc(100vh-3rem)] flex-col lg:h-[calc(100vh-3rem)]">
    <!-- Run bar -->
    <div class="flex flex-wrap items-center gap-2 border-b border-white/10 px-3 py-1.5 xl:flex-nowrap">
        <button type="button" onclick={toggleExplorer} class={icon} aria-pressed={explorerOpen} aria-label="Toggle Explorer" aria-keyshortcuts="Control+B" title="Explorer (Ctrl+B)">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" class="size-4" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="2"/><path d="M8 4v12"/></svg>
        </button>
        <Menu label="File">
            {#snippet trigger({ open })}
                <button type="button" class={btn} aria-expanded={open}>File <span aria-hidden="true" class="text-zinc-500">▾</span></button>
            {/snippet}
            {#snippet children({ close })}
                <button type="button" role="menuitem" class={menuItem} onclick={() => newFile()}>New</button>
                {#if currentProject && editorRole}<button type="button" role="menuitem" class={menuItem} onclick={() => (saveAs = { name: "", mode: "newInProject", project: currentProject })}>New file in {currentProject.name}…</button>{/if}
                <button type="button" role="menuitem" class={menuItem} onclick={showOpen}>Open…</button>
                <button type="button" role="menuitem" class={menuItem} onclick={save} disabled={saving}>Save <span class="ml-auto {kbd}">⌘S</span></button>
                {#if showTabs}<button type="button" role="menuitem" class={menuItem} onclick={saveAll} disabled={saving}>Save all <span class="ml-auto {kbd}">⌘⇧S</span></button>{/if}
                <button type="button" role="menuitem" class={menuItem} onclick={() => (saveAs = { name: `${fileName.replace(/\.lean$/, "")} copy.lean`, mode: "copy" })} disabled={!auth.session}>Save a copy…</button>
                <button type="button" role="menuitem" class={menuItem} onclick={() => (saveAs = { name: fileName, mode: "rename" })} disabled={!file || !owned}>Rename…</button>
                <div class="my-1 border-t border-white/10"></div>
                <button type="button" role="menuitem" class={menuItem} onclick={togglePublic} disabled={!file || !owned}>{file?.is_public ? "Make private" : "Make public"}</button>
                <button type="button" role="menuitem" class={menuItem} onclick={copyFileLink} disabled={!file}>Copy file link</button>
                <button type="button" role="menuitem" class={menuItem} onclick={showVersions} disabled={!file || !owned}>Version history…</button>
                <button type="button" role="menuitem" class={menuItem} onclick={downloadLean}>Download .lean</button>
                <div class="my-1 border-t border-white/10"></div>
                <p class="px-2 pt-1 pb-0.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Examples</p>
                {#each EXAMPLES as ex}
                    <button type="button" role="menuitem" class={menuItem} onclick={() => { newFile(ex.content); fileName = ex.name; if (ex.formal_statement && tools?.[ex.tool]) { toolValues[ex.tool] = { ...defaultValues(tools[ex.tool]), formal_statement: ex.formal_statement }; panelTool = ex.tool; } }}>{ex.title}</button>
                {/each}
            {/snippet}
        </Menu>

        <div class="flex min-w-0 shrink items-center gap-1.5 text-sm">
            {#if currentProject && !showTabs}<a href={href("project", { id: currentProject.id })} class="truncate text-xs text-zinc-500 hover:text-white">{currentProject.name}</a><span class="text-zinc-700" aria-hidden="true">/</span>{/if}
            <span class="truncate font-mono text-zinc-200" title={fileName}>{fileName}</span>
            {#if dirty && !readOnly}<span class="size-1.5 shrink-0 rounded-full bg-amber-300" title="Unsaved changes" aria-label="Unsaved changes"></span>{/if}
            {#if file?.is_public}<span class={badge("sky")}>public</span>{/if}
            {#if readOnly}<span class={badge("amber")}>read-only</span>{/if}
            {#if loadingFile}<span class="text-xs text-zinc-500">loading…</span>{/if}
        </div>

        <div class="ml-auto flex shrink-0 flex-wrap items-center gap-2 xl:flex-nowrap">
            <label class="sr-only" for="wb-env">Environment</label>
            <select id="wb-env" bind:value={prefs.environment} class="{selectClass} w-auto max-w-56 font-mono text-xs" title={describeEnvironment(environments.find((e) => e.name === prefs.environment)) || "Lean environment"}>
                {#if !environments.length}<option value="">{catalog.error ? "engine unreachable" : "loading…"}</option>{/if}
                {#each environments as env}<option value={env.name} title={describeEnvironment(env)}>{optionLabel(env)}</option>{/each}
            </select>
            {#if running || checkingAll}
                <button type="button" onclick={cancel} class={btn}>Cancel <span class="text-xs text-zinc-500">{checkingAll ? `${checkingAll.index + 1}/${checkingAll.total}` : `${elapsed} s`}</span></button>
            {:else}
                <button type="button" onclick={() => execute("check")} disabled={!tools} class={primary} title="Run check (Ctrl/Cmd+Enter)">Check</button>
            {/if}
            <Menu label="Tools" width="w-72" align="right">
                {#snippet trigger({ open })}
                    <button type="button" class={btn} aria-expanded={open} disabled={!tools}>Tools <span aria-hidden="true" class="text-zinc-500">▾</span></button>
                {/snippet}
                {#snippet children({ close })}
                    {#if currentProject}
                        <button type="button" role="menuitem" class={menuItem} onclick={checkAll} disabled={!!checkingAll || running}>Check all files of {currentProject.name}</button>
                        <div class="my-1 border-t border-white/10"></div>
                    {/if}
                    {#each groups as group}
                        <p class="px-2 pt-1.5 pb-0.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{group.title}</p>
                        {#each group.tools as name}
                            <div class="flex items-center">
                                <button type="button" role="menuitem" class="{menuItem} font-mono" onclick={() => selectTool(name)} title={tools[name].description}>
                                    {name}
                                    {#if needsPanel(name)}<span class="ml-auto text-[10px] text-zinc-500">needs arguments</span>{/if}
                                    {#if tools[name].deprecated}<span class="ml-auto text-[10px] text-amber-300">old</span>{/if}
                                </button>
                                <button type="button" role="menuitem" onclick={() => openPanel(name)} class="{icon} size-7" aria-label="Options for {name}" title="Options for {name}">
                                    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" class="size-3.5" aria-hidden="true"><path d="M4 6h12M4 10h12M4 14h12"/><circle cx="7" cy="6" r="1.5" fill="currentColor"/><circle cx="13" cy="10" r="1.5" fill="currentColor"/><circle cx="8" cy="14" r="1.5" fill="currentColor"/></svg>
                                </button>
                            </div>
                        {/each}
                    {/each}
                {/snippet}
            </Menu>
            <button type="button" onclick={() => execute("extract_proof_states")} disabled={!tools || running} class={btn} title="Refresh goals (Ctrl/Cmd+Shift+Enter)">Goals</button>
            <button type="button" onclick={prove} class={btn} title="Hand this file to Eureka's AI prover"><span class="eureka animate-flow font-semibold">Prove</span><span class="hidden 2xl:inline"> with Eureka</span></button>
            <button type="button" onclick={copyShare} class={icon} title="Copy a share link to this request" aria-label="Copy share link">
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" class="size-4" aria-hidden="true"><path d="M8.5 11.5l3-3M7 13a3 3 0 0 1 0-4.2l1.8-1.8M13 7a3 3 0 0 1 0 4.2l-1.8 1.8"/><path d="M5.5 14.5a3.5 3.5 0 0 1 0-5l1-1M14.5 5.5a3.5 3.5 0 0 1 0 5l-1 1"/></svg>
            </button>
        </div>
    </div>

    {#if catalog.error}
        <div class="m-3 rounded-lg border border-rose-400/30 bg-rose-400/[0.06] p-3 text-sm text-rose-200" role="alert">
            The engine isn't reachable: {catalog.error}. <button type="button" class="underline" onclick={() => loadCatalog(true)}>Retry</button>
        </div>
    {/if}
    {#if file && !owned && (shared.length || currentProject)}
        <div class="flex flex-wrap items-center gap-3 border-b px-3 py-1.5 text-sm {editorRole ? 'border-sky-400/20 bg-sky-400/[0.05] text-sky-200' : 'border-amber-300/20 bg-amber-300/[0.05] text-amber-200'}">
            Shared via project {#each (shared.length ? shared : [currentProject]) as p, i}<a href={href("project", { id: p.id })} class="font-medium underline">{p.name}</a>{i < (shared.length ? shared : [currentProject]).length - 1 ? ", " : ""}{/each}
            {#if editorRole}· you can edit and save it; versions are kept under your account.{:else}· read-only for you (viewer); fork it to edit.{/if}
            {#if !editorRole}<button type="button" onclick={fork} class="{btn} h-7 text-xs">Fork to my files</button>{/if}
        </div>
    {:else if readOnly}
        <div class="flex flex-wrap items-center gap-3 border-b border-amber-300/20 bg-amber-300/[0.05] px-3 py-1.5 text-sm text-amber-200">
            This is someone else's public file. You can run tools on it; to edit it, fork it.
            <button type="button" onclick={fork} class="{btn} h-7 text-xs">Fork to my files</button>
        </div>
    {/if}

    <!-- Explorer, editor and panes -->
    <div class="grid min-h-0 flex-1 grid-cols-1 {explorerOpen ? 'lg:grid-cols-[16rem_minmax(0,3fr)_minmax(0,2fr)]' : 'lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]'}">
        {#if explorerOpen}
            <div class="flex min-h-0 max-h-72 flex-col border-b border-white/10 lg:max-h-none lg:border-r lg:border-b-0">
                <Explorer bind:this={explorer} {tabs} {activeKey} isDirty={tabDirty} expandProject={pendingProject ?? currentProject?.id ?? null}
                    onopen={(f, o) => openSavedFile(f, o)} onactivate={activate} onclose={closeTab}
                    onnewfile={(p) => (p ? (saveAs = { name: "", mode: "newInProject", project: p }) : newTab())} onnewproject={() => navigate(href("projects"))}
                    onanalyze={analyzeFromExplorer} onaddtoproject={addToProject}
                    onrename={(f) => (saveAs = { name: f.name, mode: "renameFile", file: f })} ondelete={deleteFromExplorer} onfork={forkFromExplorer}
                    oncopylink={async (f) => toast((await copyText(location.origin + href("file", { id: f.id }))) ? "Link copied" : "Could not copy", { timeout: 1500 })}
                    onloaded={onExplorerLoaded} />
            </div>
        {/if}

        <!-- Editor -->
        <section class="flex min-h-[60vh] flex-col border-b border-white/10 lg:min-h-0 lg:border-r lg:border-b-0" aria-label="Editor">
            {#if showTabs}
                <div class="flex items-stretch overflow-x-auto border-b border-white/10 bg-white/[0.02]" role="tablist" aria-label="Open files">
                    {#each tabs as t (t.key)}
                        {@const isActive = t.key === activeKey}
                        <div role="tab" aria-selected={isActive} aria-label={t.name} data-tab-key={t.key} data-file-id={t.file?.id ?? ""} class="group flex shrink-0 items-stretch border-r border-white/5 {isActive ? 'bg-ink text-white' : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'}">
                            <button type="button" onclick={() => activate(t.key)} ondblclick={() => pinTab(t.key)} onauxclick={(e) => { if (e.button === 1) { e.preventDefault(); closeTab(t.key); } }} class="flex items-center gap-1.5 pl-3 pr-1 font-mono text-xs {focus}" title="{t.name}{t.preview ? ' (preview: double-click to keep open)' : ''}">
                                {#if tabDirty(t)}<span class="size-1.5 rounded-full bg-amber-300" aria-label="unsaved"></span>{/if}
                                <span class="max-w-40 truncate {t.preview ? 'italic' : ''}">{t.name.split("/").pop()}</span>
                            </button>
                            <button type="button" onclick={() => closeTab(t.key)} class="mr-1 inline-flex w-5 items-center justify-center self-center rounded text-zinc-500 hover:bg-white/10 hover:text-white {isActive ? '' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'} {focus}" aria-label="Close {t.name}">×</button>
                        </div>
                    {/each}
                    <button type="button" onclick={() => newFile()} class="inline-flex w-8 shrink-0 items-center justify-center text-zinc-500 hover:text-white {focus}" aria-label="New tab" title="New tab">+</button>
                </div>
            {/if}
            <div class="min-h-0 flex-1">
                <LeanEditor bind:value={text} bind:editor {readOnly} placeholder="-- Type Lean here. \alpha gives α, \to gives →. Ctrl+Enter checks the file."
                    minHeight="24rem"
                    onrun={() => execute("check")} onrungoals={() => execute("extract_proof_states")} onsave={save}
                    oncursor={(c) => (cursor = c)} onabbreviation={(a) => (abbreviation = a)} />
            </div>
            {#if prefs.palette}<SymbolPalette oninsert={insertSymbol} onclose={() => (prefs.palette = false)} />{/if}
            <Problems problems={multi ? multi.problems : diag.problems} onjump={jump} stale={multi ? false : stale} bind:open={prefs.problemsOpen} />
            <!-- Status bar -->
            <div class="flex h-7 items-center gap-3 border-t border-white/10 px-3 font-mono text-[11px] text-zinc-500">
                <span>Ln {cursor.line}, Col {cursor.col}{#if cursor.selection} ({cursor.selection} selected){/if}</span>
                <span aria-live="polite" class="min-w-16 text-sky-300">{abbreviation != null ? `\\${abbreviation}` : ""}</span>
                <span class="hidden sm:inline">{text.split("\n").length} lines · {bytes(byteLength(text))}</span>
                {#if names.length}<span class="hidden md:inline">{names.length} declaration{names.length === 1 ? "" : "s"}</span>{/if}
                {#if checkingAll}<span class="text-sky-300">checking {checkingAll.name}…</span>{/if}
                <span class="ml-auto flex items-center gap-1">
                    <button type="button" onclick={() => (prefs.fontSize = Math.max(10, prefs.fontSize - 1))} class={small} aria-label="Smaller text">A−</button>
                    <span>{prefs.fontSize}px</span>
                    <button type="button" onclick={() => (prefs.fontSize = Math.min(22, prefs.fontSize + 1))} class={small} aria-label="Larger text">A+</button>
                    <button type="button" onclick={() => (prefs.wrap = !prefs.wrap)} aria-pressed={prefs.wrap} class="{small} {prefs.wrap ? 'text-zinc-200' : ''}">wrap</button>
                    <button type="button" onclick={() => (prefs.palette = !prefs.palette)} aria-pressed={prefs.palette} class="{small} {prefs.palette ? 'text-zinc-200' : ''}">Ω symbols</button>
                    <button type="button" onclick={() => editor?.search()} class={small} title="Search (Ctrl/Cmd+F)">find</button>
                </span>
            </div>
        </section>

        <!-- Right: arguments, goals, results -->
        <aside class="wb-scroll flex min-h-0 flex-col gap-2 overflow-y-auto p-2" aria-label="Goals and results">
            {#if panelTool && tools?.[panelTool]}
                <div class="max-h-[60vh] shrink-0">
                    <ToolPanel name={panelTool} tool={tools[panelTool]} bind:values={toolValues[panelTool]} {running} problems={panelProblems}
                        onrun={() => execute(panelTool, { fromPanel: true })} oncancel={cancel} onclose={() => (panelTool = null)}
                        onexample={() => loadToolExample(panelTool)} hasExample={!!exampleBody(tools[panelTool])} />
                </div>
            {/if}
            {#if prefs.goalsOpen}
                <div class="max-h-72 shrink-0">
                    <GoalPanel states={diag.states} line={cursor.line} {stale} running={running && run.tool === "extract_proof_states"}
                        onrefresh={() => execute("extract_proof_states")} onclose={() => (prefs.goalsOpen = false)} />
                </div>
            {:else}
                <button type="button" onclick={() => (prefs.goalsOpen = true)} class="{ghost} self-start text-xs">Show goals panel</button>
            {/if}
            <div class="flex items-center gap-1 border-b border-white/10 px-1" role="tablist" aria-label="Right pane">
                {#each [["result", "Result"], ["history", `History${sessionRuns.list.length ? ` · ${sessionRuns.list.length}` : ""}`], ["snippets", "cURL / Python / CLI"]] as [value, label]}
                    <button type="button" role="tab" aria-selected={rightTab === value} onclick={() => (rightTab = value)}
                        class="-mb-px h-8 border-b-2 px-2 text-xs font-medium transition {rightTab === value ? 'border-white text-white' : 'border-transparent text-zinc-500 hover:text-white'} {focus}">{label}</button>
                {/each}
                {#if run.tool && rightTab === "result"}<span class="ml-auto font-mono text-[11px] text-zinc-500">{run.tool}</span>{/if}
            </div>
            <div class="min-h-0 flex-1" role="tabpanel">
                {#if rightTab === "result"}
                    <Results phase={run.state} result={run.result} error={run.error} {elapsed} tool={run.tool} offset={diag.text === text ? diag.offset : lineOffset(text, run.result?.content)}
                        onjump={jump} onreplace={(c) => { if (!readOnly) setText(c); else toast("Fork the file to edit it.", { tone: "amber" }); }} onopen={(c) => newFile(c)} />
                {:else if rightTab === "history"}
                    {#if !sessionRuns.list.length}
                        <p class="p-4 text-center text-sm text-zinc-500">Runs from this tab appear here (the last 50). {#if auth.session}The full history is on the <a href={href("runs")} class="text-sky-300 underline">Runs</a> page.{:else}Sign in to keep a history across sessions.{/if}</p>
                    {:else}
                        <ul class="divide-y divide-white/5">
                            {#each sessionRuns.list as entry (entry.id)}
                                {@const o = entry.error ? { label: entry.error.kind === "busy" ? "busy" : "failed", tone: "rose", glyph: "✗" } : outcome({ status: entry.result?.user_error ? "user_error" : entry.result?.internal_error ? "internal_error" : entry.result?.error ? "error" : "ok", error_type: entry.result?.error_type, okay: entry.result?.okay })}
                                <li>
                                    <button type="button" onclick={() => showHistory(entry)} class="flex w-full items-center gap-2 px-2 py-1.5 text-left text-sm hover:bg-white/[0.04] {historySelected === entry.id ? 'bg-white/[0.05]' : ''}">
                                        <span class={badge(o.tone)}>{o.glyph} {o.label}</span>
                                        <span class="font-mono text-xs text-zinc-200">{entry.tool}</span>
                                        <span class="truncate text-xs text-zinc-500">{entry.environment}</span>
                                        <span class="ml-auto shrink-0 text-xs text-zinc-500">{ms(entry.durationMs)} · {ago(new Date(entry.startedAt).toISOString())}</span>
                                    </button>
                                </li>
                            {/each}
                        </ul>
                        {#if historySelected}
                            {@const entry = sessionRuns.list.find((e) => e.id === historySelected)}
                            {#if entry}<div class="px-2 pt-2"><button type="button" onclick={() => loadRequest(entry.tool, entry.body)} class={small}>Load this request into the editor</button></div>{/if}
                        {/if}
                    {/if}
                {:else}
                    <Snippets tool={panelTool || run.tool || "check"} body={requestFor(panelTool || run.tool || "check").body} />
                {/if}
            </div>
        </aside>
    </div>
</div>

{#if saveAs}
    <Modal title={saveAs.mode === "rename" || saveAs.mode === "renameFile" ? "Rename file" : saveAs.mode === "copy" ? "Save a copy" : saveAs.mode === "newInProject" ? `New file in ${saveAs.project?.name ?? "the project"}` : saveAs.mode === "project" ? `Save into ${currentProject?.name ?? "the project"}` : "Save file"} onclose={() => (saveAs = null)}>
        <form onsubmit={confirmSaveAs} class="space-y-3">
            <label for="save-name" class="block text-sm text-zinc-300">Name</label>
            <input id="save-name" type="text" bind:value={saveAs.name} class="{inputClass} font-mono" maxlength="200" required autocomplete="off" placeholder={saveAs.mode === "newInProject" ? "Basic/Defs.lean" : ""} />
            <p class="text-xs text-zinc-500">{saveAs.mode === "newInProject" ? "Created in your files with the environment's default header and attached to the project. Use / in the name to group files." : saveAs.mode === "project" ? "Saved in your files and attached to the project." : "Saved files live in your account; you can make them public later from the File menu."}</p>
            <div class="flex justify-end gap-2">
                <button type="button" onclick={() => (saveAs = null)} class={btn}>Cancel</button>
                <button type="submit" disabled={saving || !saveAs.name.trim()} class={primary}>{saving ? "Saving…" : saveAs.mode === "rename" || saveAs.mode === "renameFile" ? "Rename" : saveAs.mode === "newInProject" ? "Create" : "Save"}</button>
            </div>
        </form>
    </Modal>
{/if}

{#if quickOpen && auth.session}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div class="fixed inset-0 z-50 flex items-start justify-center bg-black/60 p-4 pt-[12vh]" role="presentation" onkeydown={quickKeydown} onclick={(e) => { if (e.target === e.currentTarget) quickOpen = null; }}>
        <div role="dialog" aria-modal="true" aria-label="Open a project file" tabindex="-1" class="w-full max-w-lg overflow-hidden rounded-lg border border-white/10 bg-ink shadow-2xl shadow-black/50 outline-none">
            <div class="flex items-center gap-2 border-b border-white/10 px-3">
                <!-- svelte-ignore a11y_autofocus -->
                <input bind:value={quickOpen.q} oninput={() => (quickOpen.index = 0)} type="text" placeholder="Open a file from your projects and files…" class="h-10 w-full bg-transparent font-mono text-sm text-white placeholder:text-zinc-600 focus:outline-none" autocomplete="off" spellcheck="false" autofocus />
                <span class={kbd}>esc</span>
            </div>
            <ul class="wb-scroll max-h-[50vh] overflow-y-auto p-1" role="listbox">
                {#if !quickMatches.length}<li class="px-3 py-4 text-center text-sm text-zinc-500">No file matches.</li>{/if}
                {#each quickMatches as m, i (m.f.id)}
                    {@const st = m.project ? statusOf(m.project.summary, m.f.name) : null}
                    <li role="option" aria-selected={i === quickOpen.index}>
                        <button type="button" onclick={() => { quickOpen = null; openSavedFile(m.f, { project: m.project }); }} onmousemove={() => (quickOpen.index = i)} class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left font-mono text-sm {i === quickOpen.index ? 'bg-white/10 text-white' : 'text-zinc-300'}">
                            {#if st}<span class="size-1.5 rounded-full {st.tone === 'rose' ? 'bg-rose-400' : st.tone === 'amber' ? 'bg-amber-300' : st.tone === 'emerald' ? 'bg-emerald-400' : 'bg-zinc-600'}" aria-hidden="true"></span>{/if}
                            <span class="min-w-0 flex-1 truncate">{m.f.name}</span>
                            {#if m.project}<span class="truncate text-[10px] text-zinc-500">{m.project.name}</span>{/if}
                            {#if tabs.some((t) => t.file?.id === m.f.id)}<span class="text-[10px] text-zinc-500">open</span>{/if}
                        </button>
                    </li>
                {/each}
            </ul>
        </div>
    </div>
{/if}

{#if opening}
    <Modal title="Open a file" onclose={() => (opening = null)}>
        <input type="search" bind:value={opening.q} placeholder="Search by name" class={inputClass} aria-label="Search files" />
        {#if opening.loading}
            <div class="mt-3 space-y-2">{#each [1, 2, 3] as _}<div class="wb-skeleton h-8"></div>{/each}</div>
        {:else}
            {@const list = opening.files.filter((f) => f.name.toLowerCase().includes(opening.q.toLowerCase()))}
            {#if !list.length}
                <p class="mt-3 text-sm text-zinc-500">{opening.files.length ? "No file matches." : "No saved files yet. Save the editor's text with Ctrl/Cmd+S."}</p>
            {:else}
                <ul class="mt-3 max-h-80 divide-y divide-white/5 overflow-auto rounded-md border border-white/10">
                    {#each list as f (f.id)}
                        <li>
                            <button type="button" onclick={() => { opening = null; navigate(href("file", { id: f.id })); }} class="flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-white/[0.05] {focus}">
                                <span class="min-w-0 flex-1 truncate font-mono text-zinc-100">{f.name}</span>
                                {#if f.is_public}<span class={badge("sky")}>public</span>{/if}
                                <span class="shrink-0 text-xs text-zinc-500">{f.environment ?? ""} · {ago(f.updated_at)}</span>
                            </button>
                        </li>
                    {/each}
                </ul>
            {/if}
        {/if}
        <p class="mt-3 text-xs text-zinc-500">All files, with search and sharing: <a href={href("files")} class="text-sky-300 underline" onclick={() => (opening = null)}>Files</a>.</p>
    </Modal>
{/if}

{#if versions}
    <Modal title="Version history · {fileName}" onclose={() => (versions = null)} wide>
        {#if versions.loading}
            <div class="space-y-2">{#each [1, 2, 3] as _}<div class="wb-skeleton h-8"></div>{/each}</div>
        {:else if !versions.list.length}
            <p class="text-sm text-zinc-500">No versions yet. A version is kept each time a save changes the content.</p>
        {:else}
            <div class="grid gap-3 sm:grid-cols-[14rem_minmax(0,1fr)]">
                <ul class="max-h-96 divide-y divide-white/5 overflow-auto rounded-md border border-white/10">
                    {#each versions.list as v, i (v.id)}
                        <li>
                            <button type="button" onclick={() => (versions.selected = v)} class="flex w-full flex-col items-start px-3 py-2 text-left text-sm hover:bg-white/[0.05] {versions.selected?.id === v.id ? 'bg-white/[0.06]' : ''} {focus}">
                                <span class="text-zinc-200">{when(v.created_at)}</span>
                                <span class="text-xs text-zinc-500">{bytes(byteLength(v.content))}{i === 0 ? " · latest" : ""}</span>
                            </button>
                        </li>
                    {/each}
                </ul>
                <div>
                    {#if versions.selected}
                        <CodeBlock code={versions.selected.content} label={when(versions.selected.created_at)} tall>
                            {#snippet actions()}<button type="button" onclick={() => restoreVersion(versions.selected)} class={small}>Restore into editor</button>{/snippet}
                        </CodeBlock>
                    {:else}
                        <p class="text-sm text-zinc-500">Pick a version to read it. Restoring puts it in the editor; nothing is saved until you save.</p>
                    {/if}
                </div>
            </div>
        {/if}
    </Modal>
{/if}
