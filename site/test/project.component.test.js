import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import { fromStore, writable } from "svelte/store";
import Project from "../src/app/routes/Project.svelte";
import { auth, catalog, prefs, toasts } from "../src/app/lib/stores.svelte.js";
import { getProject, projectFiles, latestSnapshot, listSnapshots, getSnapshot, analyzeProject, updateProject, addSelectedFiles, createProjectFile, createAttachedFile, removeProjectFile } from "../src/app/data/projects.js";
import { listFileNames, deleteFile } from "../src/app/data/files.js";
import { addNote, deleteNote, inviteMember, setMemberRole, setNoteStatus, listEvents, listMembers, listNotes, subscribeProject } from "../src/app/data/collab.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));
vi.mock(import("../src/app/data/projects.js"), async original => ({ ...await original(),
    getProject: vi.fn(), projectFiles: vi.fn(), latestSnapshot: vi.fn(), listSnapshots: vi.fn(), getSnapshot: vi.fn(), analyzeProject: vi.fn(), updateProject: vi.fn(), addSelectedFiles: vi.fn(),
    createProjectFile: vi.fn(), createAttachedFile: vi.fn(), removeProjectFile: vi.fn() }));
vi.mock(import("../src/app/data/collab.js"), async original => ({ ...await original(), listEvents: vi.fn(), listMembers: vi.fn(),
    listNotes: vi.fn(), subscribeProject: vi.fn(), addNote: vi.fn(), deleteNote: vi.fn(), inviteMember: vi.fn(), setMemberRole: vi.fn(),
    setNoteStatus: vi.fn() }));
vi.mock(import("../src/app/data/files.js"), async original => ({ ...await original(), listFileNames: vi.fn(), deleteFile: vi.fn() }));

const owner = { id: "owner", email: "owner@example.test" };
const repo = id => ({ id, name: id, user_id: owner.id, environment: "lean-core" });
const files = [{ id: "main", name: "Main.lean", content: "theorem demo : True := by sorry" }];
const decl = { name: "demo", kind: "theorem", file: "Main.lean", file_id: "main", line: 1, signature: "theorem demo : True",
    declaration: files[0].content, docstring: "An unfinished proof.", status: "sorry" };
const snapshot = { id: "snapshot", declarations: [decl], summary: { environment: "lean-core", declarations: 1, theorems: 1,
    proved: 0, sorries: 1, errors: 0, by_file: { "Main.lean": { declarations: 1, sorries: 1 } } } };
const tab = name => page.getByRole("tab", { name });
const button = name => page.getByRole("button", { name, exact: true });
let component;

function show(name = "project") {
    const route = writable({ name, params: { id: "Algebra" } });
    const state = fromStore(route);
    component = mount(Project, { target: document.body, props: { get route() { return state.current; } } });
    return id => route.set({ name, params: { id } });
}
beforeEach(() => {
    vi.resetAllMocks();
    auth.session = { user: owner }; catalog.tools = {}; toasts.list = [];
    prefs.environment = "lean-core"; catalog.environments = [{ name: "lean-core" }]; catalog.full = catalog.environments;
    getProject.mockImplementation(async id => repo(id)); projectFiles.mockResolvedValue(files);
    latestSnapshot.mockResolvedValue(snapshot); listSnapshots.mockResolvedValue([snapshot]);
    listEvents.mockResolvedValue([]); listMembers.mockResolvedValue([]); listNotes.mockResolvedValue([]);
    subscribeProject.mockReturnValue(vi.fn());
});
afterEach(async () => {
    if (component) await unmount(component);
    component = null; document.body.replaceChildren(); vi.restoreAllMocks();
});

test("an old project cannot replace a new project's data or subscribe after navigation", async () => {
    const pending = Promise.withResolvers();
    getProject.mockReturnValueOnce(pending.promise);
    const go = show(); await tick(); go("Geometry");
    await expect.element(page.getByRole("heading", { name: "Geometry", exact: true })).toBeVisible();
    pending.resolve(repo("Algebra")); await tick();
    await expect.element(page.getByRole("heading", { name: "Geometry", exact: true })).toBeVisible();
    expect(subscribeProject.mock.calls.map(([id]) => id)).toEqual(["Geometry"]);
});

test("an unmounted project cannot open a delayed subscription", async () => {
    const pending = Promise.withResolvers();
    listNotes.mockReturnValue(pending.promise);
    show(); await tick();
    await unmount(component); component = null;
    pending.resolve([]); await new Promise(resolve => setTimeout(resolve, 0));
    expect(subscribeProject).not.toHaveBeenCalled();
});

test("a completed visibility change does not replace the dashboard opened while saving", async () => {
    const pending = Promise.withResolvers();
    updateProject.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ...repo("Geometry"), is_public: true });
    const go = show();
    await button("Make public").click();
    expect(updateProject).toHaveBeenLastCalledWith("Algebra", { is_public: true });
    go("Geometry");
    await expect.element(page.getByRole("heading", { name: "Geometry", exact: true })).toBeVisible();
    pending.resolve({ ...repo("Algebra"), is_public: true });
    await tick();
    await expect.element(page.getByRole("heading", { name: "Geometry", exact: true })).toBeVisible();
    await button("Make public").click();
    expect(updateProject).toHaveBeenLastCalledWith("Geometry", { is_public: true });
    await expect.element(button("Make private")).toBeVisible();
    updateProject.mockRejectedValueOnce(new Error("Could not update visibility")).mockResolvedValueOnce(repo("Geometry"));
    await button("Make private").click();
    await expect.element(button("Make private")).toBeEnabled();
    await expect.poll(() => toasts.list.at(-1)?.message).toBe("Could not update visibility");
    await button("Make private").click();
    await expect.element(button("Make public")).toBeVisible();
});

test("a note posted to the previous project cannot clear the current note draft", async () => {
    const pending = Promise.withResolvers();
    addNote.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(undefined);
    const go = show();
    await tab(/^People/).click();
    const draft = page.getByRole("textbox", { name: "Project note" });
    await draft.fill("An Algebra note");
    await button("Post").click();
    expect(addNote).toHaveBeenLastCalledWith("Algebra", { decl_name: null, kind: "note", body: "An Algebra note" });
    go("Geometry");
    await expect.element(page.getByRole("heading", { name: "Geometry", exact: true })).toBeVisible();
    await tab(/^People/).click();
    await draft.fill("A Geometry note");
    await expect.element(button("Post")).toBeEnabled();
    pending.resolve();
    await tick();
    await expect.element(draft).toHaveValue("A Geometry note");
    await button("Post").click();
    expect(addNote).toHaveBeenLastCalledWith("Geometry", { decl_name: null, kind: "note", body: "A Geometry note" });
});

test("a saved role refresh cannot replace membership on a later visit to the same project", async () => {
    const viewer = { email: "reader@example.test", role: "viewer", user_id: "reader" };
    const editor = { ...viewer, role: "editor" };
    const pending = Promise.withResolvers();
    listMembers.mockResolvedValueOnce([viewer]).mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce([]).mockResolvedValueOnce([editor]);
    setMemberRole.mockResolvedValue(undefined);
    const go = show();
    await tab(/^People/).click();
    const role = page.getByRole("combobox", { name: "Role of reader@example.test" });
    await role.selectOptions("editor");
    await vi.waitFor(() => expect(listMembers).toHaveBeenCalledTimes(2));
    go("Geometry");
    await expect.element(page.getByRole("heading", { name: "Geometry", exact: true })).toBeVisible();
    go("Algebra");
    await expect.element(page.getByRole("heading", { name: "Algebra", exact: true })).toBeVisible();
    await tab(/^People/).click();
    await expect.element(role).toHaveValue("editor");
    pending.resolve([viewer]);
    await tick();
    await expect.element(role).toHaveValue("editor");
});

test("readers can search declarations and follow the blueprint back to the source", async () => {
    show("project_public");
    await button("demo").click();
    const dialog = page.getByRole("complementary", { name: "Declaration demo" });
    await expect.element(dialog.getByText("theorem demo : True", { exact: true })).toBeVisible();
    expect(dialog.getByRole("textbox", { name: "New note" }).elements()).toHaveLength(0);
    await dialog.getByRole("button", { name: "Close panel" }).click();
    const search = page.getByRole("searchbox", { name: "Search declarations" });
    await search.fill("absent"); await expect.element(page.getByText("No declaration matches.")).toBeVisible();
    await search.fill("unfinished"); await expect.element(button("demo")).toBeVisible();
    await tab("Blueprint").click(); await button("demo").click();
    await expect.element(dialog).toBeVisible();
    expect(addNote).not.toHaveBeenCalled();
});

test("owners invite a viewer and post a project note with the selected kind", async () => {
    show();
    await tab(/^People/).click();
    await page.getByRole("textbox", { name: "Email address" }).fill("reader@example.test");
    await page.getByRole("combobox", { name: "Role", exact: true }).selectOptions("viewer");
    await button("Invite").click();
    expect(inviteMember).toHaveBeenCalledWith("Algebra", "reader@example.test", "viewer");
    await page.getByRole("textbox", { name: "Project note" }).fill(" Check the helper. ");
    await page.getByRole("combobox", { name: "Kind" }).selectOptions("todo");
    await button("Post").click();
    expect(addNote).toHaveBeenCalledWith("Algebra", { decl_name: null, kind: "todo", body: "Check the helper." });
});

test("an owner can finish and delete a note after retrying a failed update", async () => {
    const note = { id: "note-1", decl_name: null, user_id: owner.id, author_email: owner.email,
        kind: "todo", body: "Check the helper.", status: "open", created_at: "2026-05-02T12:00:00Z" };
    listNotes.mockResolvedValueOnce([note]).mockResolvedValueOnce([{ ...note, status: "done" }]);
    setNoteStatus.mockRejectedValueOnce(new Error("Note update unavailable")).mockResolvedValueOnce(undefined);
    deleteNote.mockResolvedValue(undefined);
    vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    show();
    await tab(/^People/).click();
    await button("Mark done").click();
    await expect.poll(() => toasts.list.at(-1)?.message).toBe("Note update unavailable");
    await button("Mark done").click();
    await expect.element(button("Reopen")).toBeVisible();
    expect(setNoteStatus).toHaveBeenLastCalledWith(note, "done");
    await button("Delete").click();
    expect(deleteNote).not.toHaveBeenCalled();
    await button("Delete").click();
    await expect.element(page.getByText(note.body, { exact: true })).not.toBeInTheDocument();
    expect(deleteNote).toHaveBeenCalledWith({ ...note, status: "done" });
});

test("an older saved-files lookup cannot replace the choices in a reopened dialog", async () => {
    const pending = Promise.withResolvers();
    listFileNames.mockReturnValueOnce(pending.promise).mockResolvedValueOnce([{ id: "new", name: "New.lean" }]);
    show(); await tab(/^Files/).click(); await button("Add file").click();
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    await button("Add file").click();
    await expect.element(page.getByText("New.lean", { exact: true })).toBeVisible();
    pending.resolve([{ id: "old", name: "Old.lean" }]); await tick();
    await expect.element(page.getByText("New.lean", { exact: true })).toBeVisible();
    expect(page.getByText("Old.lean", { exact: true }).elements()).toHaveLength(0);
});

test("a missing project presents a return link without subscribing", async () => {
    getProject.mockResolvedValue(null);
    show();
    await expect.element(page.getByText("This project is not available", { exact: true })).toBeVisible();
    expect(subscribeProject).not.toHaveBeenCalled();
});

test("analysis waits for the project environment catalog", async () => {
    const environments = Promise.withResolvers();
    vi.spyOn(window, "fetch").mockImplementation(url => String(url).endsWith("/v1/environments")
        ? environments.promise : Promise.resolve(Response.json({})));
    catalog.environments = null;
    prefs.environment = "retired-engine";
    analyzeProject.mockResolvedValue(snapshot);
    show();
    try {
        await button("Analyze again").click();
        expect(analyzeProject).not.toHaveBeenCalled();
    } finally {
        environments.resolve(Response.json([{ name: "other-engine" }, { name: "lean-core" }]));
    }
    await expect.poll(() => analyzeProject.mock.calls[0]?.[2]).toBe("lean-core");
});

test("analysis falls back to the available preference when the project environment has retired", async () => {
    getProject.mockResolvedValue({ ...repo("Algebra"), environment: "retired-engine" });
    analyzeProject.mockResolvedValue(snapshot);
    show();
    await button("Analyze again").click();
    await expect.poll(() => analyzeProject.mock.calls[0]?.[2]).toBe("lean-core");
});

test.each([
    ["unavailable", () => Promise.reject(new Error("Catalog unavailable")), "Could not reach the engine. Check your connection and try again."],
    ["empty", () => Promise.resolve(Response.json([])), "No Engine environment is available."],
])("analysis reports an %s Engine catalog", async (_state, getEnvironments, message) => {
    vi.spyOn(window, "fetch").mockImplementation(url => String(url).endsWith("/v1/environments")
        ? getEnvironments() : Promise.resolve(Response.json({})));
    catalog.environments = null;
    show();
    await button("Analyze again").click();
    await expect.poll(() => toasts.list.at(-1)?.message).toBe(`Analysis failed: ${message}`);
    expect(analyzeProject).not.toHaveBeenCalled();
});

test("an analysis updates project progress and compares the new snapshot with the previous one", async () => {
    const completed = { ...snapshot, id: "new", created_at: "2026-05-02T12:00:00Z",
        declarations: [{ ...decl, status: "proved" }], summary: { ...snapshot.summary, proved: 1, sorries: 0 } };
    const response = Promise.withResolvers();
    analyzeProject.mockImplementation((_p, _files, _env, progress) => {
        progress({ step: "check", index: 0, total: 1, file: "Main.lean" });
        return response.promise;
    });
    getSnapshot.mockResolvedValue(snapshot);
    show(); await button("Analyze again").click();
    await expect.element(page.getByRole("status").getByText(/Main\.lean/)).toBeVisible();
    expect(analyzeProject.mock.calls[0].slice(0, 3)).toEqual([repo("Algebra"), files, "lean-core"]);
    listSnapshots.mockResolvedValue([completed, snapshot]);
    response.resolve(completed);
    await expect.element(page.getByText("1 / 1 proved", { exact: true })).toBeVisible();
    await tab(/^Snapshots/).click(); await button("compare").click();
    await expect.element(page.getByText(/Newly proved/)).toBeVisible();
    await button("demo").click();
    await expect.element(page.getByRole("complementary", { name: "Declaration demo" })).toBeVisible();
});

test.each(["success", "failure"])("a former project's analysis cannot replace another project's progress on %s", async outcome => {
    const first = Promise.withResolvers(), second = Promise.withResolvers();
    analyzeProject.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const go = show();
    await button("Analyze again").click();
    go("Geometry");
    await expect.element(page.getByRole("heading", { name: "Geometry", exact: true })).toBeVisible();
    expect(button("Analyze again").query()).toBeTruthy();
    await button("Analyze again").click();
    const [algebra, geometry] = analyzeProject.mock.calls;
    geometry[3]({ step: "check", file: "Geometry.lean", index: 0, total: 1 });
    algebra[3]({ step: "check", file: "Algebra.lean", index: 0, total: 1 });
    if (outcome === "success") first.resolve({ ...snapshot, declarations: [{ ...decl, name: "oldResult" }] });
    else first.reject(new Error("Algebra analysis failed"));
    await new Promise(requestAnimationFrame);
    expect(page.getByRole("status").element().textContent).toContain("Geometry.lean");
    expect(button("oldResult").query()).toBeNull();
    expect(toasts.list).toHaveLength(0);
    expect(listSnapshots.mock.calls).toEqual([["Algebra"], ["Geometry"]]);
    second.resolve({ ...snapshot, declarations: [{ ...decl, name: "newResult" }] });
    await expect.element(button("newResult")).toBeVisible();
    await expect.element(button("Analyze again")).toBeEnabled();
});

test("a slow history refresh from an analysis cannot populate a later visit to the same project", async () => {
    const history = Promise.withResolvers();
    const go = show();
    await expect.element(button("demo")).toBeVisible();
    listSnapshots.mockReturnValueOnce(history.promise);
    analyzeProject.mockResolvedValue(snapshot);
    await button("Analyze again").click();
    await expect.poll(() => listSnapshots.mock.calls.length).toBe(2);
    go("Geometry");
    await expect.element(page.getByRole("heading", { name: "Geometry", exact: true })).toBeVisible();
    go("Algebra");
    await expect.element(tab("Snapshots · 1")).toBeVisible();
    history.resolve([{ id: "one" }, { id: "two" }]);
    await new Promise(requestAnimationFrame);
    expect(tab("Snapshots · 2").query()).toBeNull();
    expect(toasts.list).toHaveLength(0);
});

test("snapshot comparisons keep the newest selection when an older request finishes last", async () => {
    const newer = { ...snapshot, id: "recent", summary: { ...snapshot.summary, proved: 1, theorems: 2 } };
    const older = { ...snapshot, id: "old", summary: { ...snapshot.summary, proved: 2, theorems: 2 } };
    const removed = name => [{ ...decl, name }];
    const first = Promise.withResolvers();
    getSnapshot.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ ...older, declarations: removed("Chosen") });
    listSnapshots.mockResolvedValue([snapshot, newer, older]);
    show();
    await tab("Snapshots · 3").click();
    const choose = text => page.getByRole("row").filter({ has: page.getByRole("cell", { name: text, exact: true }) })
        .getByRole("button", { name: "compare" }).click();
    await choose("1/2"); await choose("2/2");
    await expect.element(page.getByText("Chosen", { exact: true })).toBeVisible();
    first.resolve({ ...newer, declarations: removed("Superseded") });
    await new Promise(requestAnimationFrame);
    expect(page.getByText("Superseded", { exact: true }).query()).toBeNull();
    expect(getSnapshot.mock.calls).toEqual([["recent"], ["old"]]);
});

test("a comparison requested before navigation stays out of the next project's snapshots", async () => {
    const first = Promise.withResolvers();
    getSnapshot.mockReturnValueOnce(first.promise);
    listSnapshots.mockResolvedValueOnce([snapshot, { ...snapshot, id: "old" }]);
    const go = show();
    await tab("Snapshots · 2").click(); await button("compare").click();
    go("Geometry"); await tab("Snapshots · 1").click();
    first.resolve({ ...snapshot, declarations: [{ ...decl, name: "FormerProject" }] });
    await new Promise(requestAnimationFrame);
    expect(page.getByText("FormerProject", { exact: true }).query()).toBeNull();
    await expect.element(page.getByText(/Pick an older snapshot/)).toBeVisible();
});

test("a failed comparison can be retried and errors from superseded choices stay out of the current project", async () => {
    const stale = Promise.withResolvers();
    const previous = { ...snapshot, id: "old" };
    listSnapshots.mockResolvedValue([snapshot, previous]);
    getSnapshot.mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error("Snapshot unavailable")).mockResolvedValueOnce(previous);
    show(); await tab("Snapshots · 2").click();
    await button("compare").click(); await button("compare").click();
    await expect.poll(() => toasts.list.map(t => t.message)).toEqual(["Snapshot unavailable"]);
    await button("compare").click();
    await expect.element(page.getByText(/Newly proved/)).toBeVisible();
    stale.reject(new Error("Earlier request failed"));
    await new Promise(requestAnimationFrame);
    expect(toasts.list.map(t => t.message)).toEqual(["Snapshot unavailable"]);
});

test("snapshot downloads use the selected project's name, declarations and notes", async () => {
    getProject.mockResolvedValue({ ...repo("Algebra"), name: "Algebra / ℕ", description: "Natural numbers" });
    const note = { id: "note", body: "Finish the proof", kind: "todo", status: "open" };
    listNotes.mockResolvedValue([note]);
    const create = vi.spyOn(URL, "createObjectURL");
    const downloads = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () { downloads.push(this.download); });
    show(); await button("Snapshot .json").click(); await button("Blueprint .md").click();
    expect(downloads).toEqual(["Algebra_-snapshot.json", "Algebra_-blueprint.md"]);
    const [json, markdown] = await Promise.all(create.mock.calls.map(([blob]) => blob.text()));
    expect(JSON.parse(json)).toEqual({ project: { name: "Algebra / ℕ", description: "Natural numbers" }, snapshot, notes: [note] });
    expect(markdown).toContain("Algebra / ℕ");
    expect(markdown).toContain("theorem demo : True");
    expect(markdown).toContain("An unfinished proof.");
});

test("empty projects skip analysis and a compiler failure leaves the current project ready for retry", async () => {
    projectFiles.mockResolvedValueOnce([]);
    getProject.mockImplementation(async id => ({ ...repo(id), environment: "retired" }));
    const go = show();
    await button("Analyze again").click();
    expect(analyzeProject).not.toHaveBeenCalled();
    expect(toasts.list.at(-1).message).toContain("Add files");
    go("Geometry"); await expect.element(page.getByRole("heading", { name: "Geometry", exact: true })).toBeVisible();
    analyzeProject.mockRejectedValueOnce(new Error("Compiler unavailable")).mockResolvedValueOnce(snapshot);
    await button("Analyze again").click();
    await expect.poll(() => toasts.list.at(-1).message).toContain("Compiler unavailable");
    await button("Analyze again").click();
    await expect.poll(() => toasts.list.at(-1).message).toBe("Snapshot taken");
    expect(analyzeProject.mock.calls.map(call => call[2])).toEqual(["lean-core", "lean-core"]);
});

test("readers follow dependencies by keyboard and click, including shortened node labels", async () => {
    const result = "Namespace.long_theorem_name";
    latestSnapshot.mockResolvedValue({ ...snapshot, declarations: [
        { ...decl, name: "helper", status: "proved" },
        { ...decl, name: result, local_value_dependencies: ["helper"] },
        { ...decl, name: "separate", status: "error" },
    ] });
    show("project_public");
    await tab("Graph").click();
    const graph = page.getByLabelText(/Dependency graph: 3 declarations, 1 dependenc/);
    const resultNode = graph.getByRole("button", { name: result + ", theorem, sorry" });
    await expect.element(resultNode).toBeVisible();
    expect(resultNode.element().querySelector("text").textContent).toBe(result.slice(0, 19) + "…");
    resultNode.element().focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(page.getByRole("complementary").query()).toBeNull();
    await userEvent.keyboard("{Enter}");
    const detail = name => page.getByRole("complementary", { name: "Declaration " + name });
    await detail(result).getByRole("button", { name: "helper", exact: true }).click();
    await expect.element(detail("helper").getByRole("button", { name: result })).toBeVisible();
    await tab("Graph").click();
    const unrelated = graph.getByRole("button", { name: "separate, theorem, error" });
    expect(unrelated.element().getAttribute("opacity")).toBe("0.35");
    expect(resultNode.element().getAttribute("opacity")).toBe("1");
    await unrelated.click();
    await expect.element(detail("separate")).toBeVisible();
    await tab("Graph").click();
    resultNode.element().focus();
    await userEvent.keyboard(" ");
    await expect.element(detail(result)).toBeVisible();
});

test("a project without declarations shows an empty graph", async () => {
    latestSnapshot.mockResolvedValue(null);
    show("project_public");
    await expect.element(page.getByText("Not analysed yet", { exact: true })).toBeVisible();
    await tab("Graph").click();
    await expect.element(page.getByText("Nothing to draw yet.", { exact: true })).toBeVisible();
});

test("the snapshot lists the import chain and earlier checks that recorded only a file and step", async () => {
    latestSnapshot.mockResolvedValue({ ...snapshot, summary: { ...snapshot.summary, problems: [
        { file: "Main.lean", step: "imports", message: "Circular project import: Main → Lib.Helper → Main." },
        { file: "Legacy.lean", step: "check" },
    ] } });
    show();
    await page.getByText("2 analysis problems", { exact: true }).click();
    const progress = page.getByRole("region", { name: "Progress" });
    await expect.element(progress.getByText(/Circular project import/)).toBeVisible();
    expect(progress.getByRole("listitem").filter({ hasText: "Legacy.lean" }).element().textContent.trim()).toBe("Legacy.lean (check)");
});

test("a file event refreshes the project files and activity of the currently subscribed project", async () => {
    show(); await tab(/^Files/).click();
    const callback = subscribeProject.mock.calls[0][1];
    projectFiles.mockResolvedValue([...files, { id: "another", name: "Another.lean", content: "" }]);
    listEvents.mockResolvedValue([{ id: 1, type: "file_added", actor_email: owner.email, created_at: "2026-05-02T12:00:00Z", payload: { name: "Another.lean" } }]);
    await callback("engine_project_events", { new: { type: "file_added" } });
    await expect.element(tab("Files · 2")).toBeVisible();
    await tab(/^Activity/).click();
    await expect.element(page.getByRole("tabpanel").getByText(/added/i).first()).toBeVisible();
});

test("a failed import leaves the selection available for retry and updates the Files tab on success", async () => {
    const chosen = { id: "saved", name: "Two.lean" };
    listFileNames.mockResolvedValue([...files, chosen]);
    addSelectedFiles.mockRejectedValueOnce(new Error("File already exists")).mockResolvedValueOnce(undefined);
    show(); await tab(/^Files/).click(); await button("Add file").click();
    const dialog = page.getByRole("dialog");
    const choice = dialog.getByRole("checkbox", { name: /Two\.lean/ });
    await choice.click(); await dialog.getByRole("button", { name: "Add 1 file" }).click();
    await expect.element(choice).toBeChecked();
    projectFiles.mockResolvedValue([...files, chosen]);
    await dialog.getByRole("button", { name: "Add 1 file" }).click();
    await expect.element(tab("Files · 2")).toBeVisible();
    expect(addSelectedFiles.mock.calls).toEqual([[repo("Algebra"), [chosen]], [repo("Algebra"), [chosen]]]);
});

test("an old attachment refresh cannot overwrite files after visiting the project again", async () => {
    const chosen = { id: "saved", name: "Two.lean" };
    const restored = { id: "restored", name: "Restored.lean", content: "" };
    const pending = Promise.withResolvers();
    projectFiles.mockResolvedValueOnce(files).mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce([]).mockResolvedValueOnce([restored]);
    listFileNames.mockResolvedValue([chosen]);
    addSelectedFiles.mockResolvedValue(undefined);
    const go = show();
    await tab(/^Files/).click();
    await button("Add file").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("checkbox", { name: /Two\.lean/ }).click();
    await dialog.getByRole("button", { name: "Add 1 file" }).click();
    await vi.waitFor(() => expect(projectFiles).toHaveBeenCalledTimes(2));
    expect(addSelectedFiles).toHaveBeenCalledWith(repo("Algebra"), [chosen]);
    go("Geometry");
    await expect.element(page.getByRole("heading", { name: "Geometry", exact: true })).toBeVisible();
    go("Algebra");
    await expect.element(page.getByRole("heading", { name: "Algebra", exact: true })).toBeVisible();
    await tab(/^Files/).click();
    await expect.element(page.getByText("Restored.lean", { exact: true })).toBeVisible();
    pending.resolve([...files, chosen]);
    await tick();
    await expect.element(page.getByText("Restored.lean", { exact: true })).toBeVisible();
    expect(page.getByText("Two.lean", { exact: true }).elements()).toHaveLength(0);
});

test.each([false, true])("creating and removing files uses the project's storage (Git = %s)", async git => {
    const target = { ...repo("Algebra"), repo_ready: git };
    const file = { ...files[0], ...(git ? { repo: { head: "commit" } } : {}) };
    getProject.mockResolvedValue(target); projectFiles.mockResolvedValue([file]); listFileNames.mockResolvedValue([]);
    vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    show(); await tab(/^Files/).click();
    const remove = button("Remove from project");
    await remove.click(); await expect.element(remove).toBeVisible();
    await remove.click(); await expect.element(tab("Files · 0")).toBeVisible();
    if (git) expect(deleteFile).toHaveBeenCalledWith(file.id, "commit");
    else expect(removeProjectFile).toHaveBeenCalledWith("Algebra", file.id, file.name);

    await page.getByRole("tabpanel").getByRole("button", { name: "Add file", exact: true }).last().click();
    const create = git ? createProjectFile : createAttachedFile;
    create.mockRejectedValueOnce(new Error("Name already exists")).mockResolvedValueOnce({ id: "new-file" });
    const name = page.getByRole("textbox", { name: "New file in this project" });
    await name.fill("Lib/New"); await button("Create").click(); await expect.element(name).toHaveValue("Lib/New");
    await name.fill("Lib/Free.lean"); await button("Create").click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    if (git) expect(create).toHaveBeenLastCalledWith("Algebra", "Lib/Free.lean", "import Mathlib\n\n");
    else expect(create).toHaveBeenLastCalledWith("Algebra", { name: "Lib/Free.lean", content: "import Mathlib\n\n", environment: "lean-core" });
});

test("a rejected role change restores the saved role so the owner can retry", async () => {
    const member = { email: "reader@example.test", role: "editor" };
    listMembers.mockResolvedValue([member]);
    setMemberRole.mockRejectedValueOnce(new Error("Role change unavailable")).mockResolvedValueOnce(undefined);
    show(); await tab(/^People/).click();
    const role = page.getByRole("combobox", { name: "Role of " + member.email });
    await role.selectOptions("viewer");
    await expect.element(role).toHaveValue("editor");
    expect(listEvents).toHaveBeenCalledTimes(1);
    listMembers.mockResolvedValue([{ ...member, role: "viewer" }]);
    listEvents.mockResolvedValue([{ id: 1, type: "member_added", actor_email: owner.email,
        payload: { email: member.email, role: "viewer", changed: true } }]);
    await role.selectOptions("viewer");
    await expect.element(role).toHaveValue("viewer");
    await tab(/^Activity/).click();
    await expect.element(page.getByText(/changed reader@example.test's role to viewer/)).toBeVisible();
    expect(setMemberRole.mock.calls).toEqual([["Algebra", member.email, "viewer"], ["Algebra", member.email, "viewer"]]);
});

test("a departure in the activity feed refreshes People without a membership notification", async () => {
    listMembers.mockResolvedValueOnce([{ email: "reader@example.test", role: "viewer" }]).mockResolvedValue([]);
    show(); await tab("People · 2").click();
    const onChange = subscribeProject.mock.calls[0][1];
    await onChange("engine_project_events", { new: { type: "member_removed" } });
    await expect.element(tab("People · 1")).toBeVisible();
    await expect.element(page.getByText("No collaborators yet.")).toBeVisible();
});
