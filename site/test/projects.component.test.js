import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import Projects from "../src/app/routes/Projects.svelte";
import { db } from "../src/lib/supabase.js";
import { auth, catalog, prefs, toast } from "../src/app/lib/stores.svelte.js";
import { navigate } from "../src/app/lib/router.js";
import { when } from "../src/app/lib/format.js";
import * as projects from "../src/app/data/projects.js";
import { listFileNames } from "../src/app/data/files.js";
import { myMemberships } from "../src/app/data/collab.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: { channel: vi.fn(), removeChannel: vi.fn() } }));
vi.mock(import("../src/app/lib/stores.svelte.js"), async original => ({ ...await original(), toast: vi.fn() }));
vi.mock(import("../src/app/lib/router.js"), async original => ({ ...await original(), navigate: vi.fn() }));
vi.mock(import("../src/app/data/projects.js"), () => ({
    listProjects: vi.fn(), createProject: vi.fn(), updateProject: vi.fn(), deleteProject: vi.fn(),
    projectFiles: vi.fn(), analyzeProject: vi.fn(), startRepository: vi.fn(), latestSummaries: vi.fn(), fileCounts: vi.fn(),
}));
vi.mock(import("../src/app/data/files.js"), () => ({ listFileNames: vi.fn() }));
vi.mock(import("../src/app/data/collab.js"), () => ({ myMemberships: vi.fn() }));

const own = { id: "algebra", user_id: "me", name: "Algebra", environment: "core", description: "My notes", repo_ready: true };
const shared = { id: "geometry", user_id: "other", name: "Geometry", environment: "older" };
const files = [{ id: "a", name: "Main.lean" }, { id: "b", name: "Aux.lean" }];
const button = name => page.getByRole("button", { name, exact: true });
const dialog = () => page.getByRole("dialog");
const row = name => page.getByRole("row").filter({ has: page.getByRole("link", { name, exact: true }) });
let component, channel, onMembershipChange;

function show() { component = mount(Projects, { target: document.body }); }
beforeEach(() => {
    vi.resetAllMocks();
    auth.session = { user: { id: "me" } }; prefs.environment = "core";
    catalog.tools = {}; catalog.environments = catalog.full = [{ name: "core" }];
    projects.listProjects.mockResolvedValue([own]);
    projects.latestSummaries.mockResolvedValue(new Map());
    projects.fileCounts.mockResolvedValue(new Map());
    myMemberships.mockResolvedValue(new Map());
    listFileNames.mockResolvedValue(files);
    channel = { on(_event, _filter, callback) { onMembershipChange = callback; return this; }, subscribe() { return this; } };
    db.channel.mockReturnValue(channel);
});
afterEach(async () => {
    if (component) await unmount(component);
    component = null; document.body.replaceChildren(); vi.restoreAllMocks();
});

test("sign-in loads owned and shared projects, their snapshot date and the right row actions", async () => {
    auth.session = undefined;
    projects.listProjects.mockResolvedValue([{ ...own, is_public: true }, shared,
        { ...shared, id: "read", name: "Read only" }, { ...shared, id: "other", name: "Unrelated" }]);
    myMemberships.mockResolvedValue(new Map([["geometry", "editor"], ["read", "viewer"]]));
    const date = "2026-05-02T10:00:00Z";
    projects.latestSummaries.mockResolvedValue(new Map([["algebra", { created_at: date, summary: { proved: 2, theorems: 3, sorries: 1, errors: 0 } }]]));
    projects.fileCounts.mockResolvedValue(new Map([["algebra", 4]]));
    show(); await tick();
    expect(projects.listProjects).not.toHaveBeenCalled();
    auth.session = null;
    await expect.element(page.getByText("Projects belong to an account")).toBeVisible();
    auth.session = { user: { id: "me" } };
    await expect.element(row("Algebra").getByRole("img", { name: "2 of 3 theorems proved" })).toBeInTheDocument();
    await expect.element(row("Algebra").getByText("2/3", { exact: true })).toBeVisible();
    await expect.element(row("Algebra").getByTitle(when(date))).toBeVisible();
    await expect.element(row("Algebra").getByRole("cell", { name: "4", exact: true })).toBeVisible();
    await expect.element(row("Algebra").getByRole("link", { name: "+ file" })).toHaveAttribute("href", "/app/projects/algebra?view=files");
    await expect.element(row("Geometry").getByRole("button", { name: "Analyze now" })).toBeVisible();
    expect(row("Read only").getByRole("button").elements()).toHaveLength(0);
    expect(page.getByRole("link", { name: "Unrelated" }).elements()).toHaveLength(0);
    expect(projects.fileCounts).toHaveBeenLastCalledWith(["algebra", "geometry", "read"]);
    await row("Algebra").getByText("My notes").click();
    expect(navigate).toHaveBeenCalledWith("/app/projects/algebra");
});

test("an older refresh cannot overwrite newer summaries or hide them with an error", async () => {
    const pending = Promise.withResolvers();
    projects.latestSummaries.mockReturnValueOnce(pending.promise);
    show(); await vi.waitFor(() => expect(projects.latestSummaries).toHaveBeenCalledOnce());
    projects.listProjects.mockResolvedValue([{ ...own, name: "Revised" }]);
    await button("Refresh").click();
    await expect.element(row("Revised")).toBeVisible();
    pending.resolve(new Map()); await tick();
    expect(row("Algebra").elements()).toHaveLength(0);

    const old = Promise.withResolvers();
    projects.listProjects.mockReturnValueOnce(old.promise);
    window.dispatchEvent(new Event("focus")); await tick();
    onMembershipChange(); await tick();
    old.reject(new Error("old request failed")); await tick();
    expect(page.getByRole("alert").elements()).toHaveLength(0);
    await expect.element(row("Revised")).toBeVisible();
    await unmount(component); component = null;
    expect(db.removeChannel).toHaveBeenCalledWith(channel);
    const count = projects.listProjects.mock.calls.length;
    window.dispatchEvent(new Event("focus"));
    expect(projects.listProjects).toHaveBeenCalledTimes(count);
});

test("a failed first load can refresh into the empty state, and an old account reply is ignored", async () => {
    projects.listProjects.mockRejectedValueOnce(new Error("project list unavailable")).mockResolvedValue([]);
    show(); await expect.element(page.getByRole("alert")).toHaveTextContent("project list unavailable");
    await button("Refresh").click(); await expect.element(page.getByText("No projects yet")).toBeVisible();
    const old = Promise.withResolvers(); projects.listProjects.mockReturnValueOnce(old.promise);
    onMembershipChange();
    auth.session = { user: { id: "next" } };
    projects.listProjects.mockResolvedValue([shared]); myMemberships.mockResolvedValue(new Map([["geometry", "viewer"]]));
    await expect.element(row("Geometry")).toBeVisible();
    old.resolve([own]); await tick();
    await expect.element(page.getByText("You own no projects yet.")).toBeVisible();
    expect(row("Algebra").elements()).toHaveLength(0);
});

test("file selection keeps its order, and double submit and Git retries reuse the same project", async () => {
    const creating = Promise.withResolvers(), ready = { ...own, name: "Number theory" };
    projects.createProject.mockRejectedValueOnce(new Error("file removed")).mockReturnValueOnce(creating.promise);
    projects.startRepository.mockRejectedValueOnce(new Error("Git temporarily unavailable")).mockResolvedValueOnce(ready);
    show(); await button("New project").click();
    await expect.element(button("Create")).toBeDisabled();
    await dialog().getByRole("textbox", { name: "Name", exact: true }).fill(" Number theory ");
    const aux = dialog().getByRole("checkbox", { name: "Include Aux.lean" });
    const main = dialog().getByRole("checkbox", { name: "Include Main.lean" });
    await main.click(); await aux.click();
    const auxRow = dialog().getByRole("listitem").filter({ hasText: "Aux.lean" });
    await auxRow.getByRole("button", { name: "Move up" }).click();
    await auxRow.getByRole("button", { name: "Move up" }).click();
    await button("Create").click(); await expect.element(page.getByRole("alert")).toHaveTextContent("file removed");
    const form = dialog().element().querySelector("form");
    form.requestSubmit(); form.requestSubmit();
    await tick();
    expect(projects.createProject).toHaveBeenCalledTimes(2);
    const [details, options] = projects.createProject.mock.calls[0];
    expect(details).toEqual({ name: "Number theory", environment: "core", description: "" });
    expect(options).toEqual({ id: expect.any(String), fileIds: ["b", "a"], init: false });
    expect(projects.createProject.mock.calls[1][1].id).toBe(options.id);
    await button("Close").click(); await expect.element(dialog()).toBeVisible();
    creating.resolve(ready);
    await expect.element(page.getByRole("alert")).toHaveTextContent("Git temporarily unavailable");
    await button("Retry Git setup").click();
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(projects.startRepository.mock.calls).toEqual([[ready], [ready]]);
    const [, { action }] = toast.mock.lastCall; action.run();
    expect(navigate).toHaveBeenCalledWith("/app/?project=algebra");
});

test("the empty list opens its picker and removing a selection keeps the remaining order", async () => {
    projects.listProjects.mockResolvedValue([]);
    show(); await expect.element(page.getByText("No projects yet")).toBeVisible();
    await button("New project").last().click();
    const include = name => dialog().getByRole("checkbox", { name: "Include " + name });
    await include("Aux.lean").click(); await include("Main.lean").click();
    await dialog().getByRole("listitem").filter({ hasText: "Aux.lean" }).getByRole("button", { name: "Move down" }).click();
    await include("Aux.lean").click();
    await expect.element(include("Main.lean")).toBeChecked();
    await expect.element(include("Aux.lean")).not.toBeChecked();
    await dialog().getByRole("textbox", { name: "Name", exact: true }).fill("Selected");
    projects.createProject.mockResolvedValue(own);
    await button("Create").click();
    expect(projects.createProject.mock.lastCall[1].fileIds).toEqual(["a"]);
});

test("the periodic refresh waits for visibility and a pending analysis, and stops at sign-out", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const intervals = vi.spyOn(window, "setInterval");
    const selection = Promise.withResolvers();
    projects.projectFiles.mockReturnValue(selection.promise);
    show(); await expect.element(row("Algebra")).toBeVisible();
    const poll = intervals.mock.calls.find(([, delay]) => delay === 30000)[0];
    visibility.mockReturnValue("hidden"); poll(); window.dispatchEvent(new Event("focus"));
    expect(projects.listProjects).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue("visible"); poll(); await tick();
    expect(projects.listProjects).toHaveBeenCalledTimes(2);
    await button("Analyze now").click(); poll();
    expect(projects.listProjects).toHaveBeenCalledTimes(2);
    auth.session = null; await tick(); poll(); onMembershipChange();
    selection.resolve(files); await tick();
    expect(projects.analyzeProject).not.toHaveBeenCalled();
    expect(projects.listProjects).toHaveBeenCalledTimes(2);
});

test("switching accounts while creation is pending never starts Git with the next session", async () => {
    const saved = Promise.withResolvers(); projects.createProject.mockReturnValue(saved.promise);
    show(); await button("New project").click();
    await dialog().getByRole("textbox", { name: "Name", exact: true }).fill("Previous account");
    await button("Create").click(); auth.session = { user: { id: "next" } }; await tick();
    saved.resolve(own); await tick();
    expect(projects.startRepository).not.toHaveBeenCalled();
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
});

test("a saved project can finish Git setup from the list after reopening the page", async () => {
    projects.listProjects.mockResolvedValue([{ ...own, repo_ready: false }]);
    show(); await row("Algebra").getByRole("button", { name: "Set up Git" }).click();
    await dialog().getByRole("button", { name: "Set up Git" }).click();
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(projects.startRepository).toHaveBeenCalledWith(expect.objectContaining({ id: "algebra" }));
    expect(projects.createProject).not.toHaveBeenCalled();
});

test("editing details can retry a rename without changing the project's selected files", async () => {
    projects.updateProject.mockRejectedValueOnce(new Error("save interrupted")).mockResolvedValueOnce(own);
    show(); await button("Edit").click();
    const name = dialog().getByRole("textbox", { name: "Name", exact: true });
    await name.fill("Algebra II"); await button("Save").click();
    await expect.element(page.getByRole("alert")).toHaveTextContent("save interrupted");
    await button("Save").click(); await expect.element(dialog()).not.toBeInTheDocument();
    expect(projects.updateProject).toHaveBeenLastCalledWith("algebra",
        { name: "Algebra II", description: "My notes", environment: "core" }, { previousName: "Algebra" });
    expect(listFileNames).not.toHaveBeenCalled();
    expect(projects.startRepository).not.toHaveBeenCalled();
});

test("an interrupted file picker cannot reopen over the editor, and an unavailable picker has no stale files", async () => {
    const delayed = Promise.withResolvers();
    listFileNames.mockReturnValueOnce(delayed.promise).mockRejectedValueOnce(new Error("picker offline"));
    show(); await button("New project").click(); await button("Edit").click();
    delayed.resolve(files); await tick();
    await expect.element(page.getByRole("dialog", { name: "Edit project" })).toBeVisible();
    await button("Cancel").click(); await button("New project").click();
    await expect.element(page.getByText(/No saved files yet/)).toBeVisible();
    expect(toast).toHaveBeenCalledWith("picker offline", { tone: "rose" });
    await button("Cancel").click();
    await expect.element(dialog()).not.toBeInTheDocument();
});

test("an editor can analyze a shared project in the available environment and recover from an engine error", async () => {
    projects.listProjects.mockResolvedValue([shared]); myMemberships.mockResolvedValue(new Map([["geometry", "editor"]]));
    projects.projectFiles.mockResolvedValueOnce([]).mockResolvedValue(files);
    const checking = Promise.withResolvers();
    projects.analyzeProject.mockImplementationOnce((_p, _f, _e, progress) => {
        progress({ step: "check", index: 0, total: 2, file: "Main.lean" }); return checking.promise;
    }).mockResolvedValueOnce({});
    show(); await button("Analyze now").click();
    expect(toast).toHaveBeenCalledWith("Add files to the project first.", expect.anything());
    await button("Analyze now").click();
    await expect.element(page.getByText("check · 1/2 Main.lean")).toBeVisible();
    await expect.element(button("Analysing…")).toBeDisabled();
    checking.reject(new Error("worker offline"));
    await expect.element(button("Analyze now")).toBeEnabled();
    expect(toast).toHaveBeenCalledWith("Analysis failed: worker offline", expect.anything());
    await button("Analyze now").click();
    expect(projects.analyzeProject.mock.lastCall.slice(0, 3)).toEqual([shared, files, "core"]);
    expect(toast).toHaveBeenCalledWith("Snapshot taken", expect.anything());
});

test("deletion needs confirmation, an error leaves the row visible and a successful retry refreshes it", async () => {
    vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    projects.deleteProject.mockRejectedValueOnce(new Error("delete failed")).mockImplementationOnce(async () => {
        projects.listProjects.mockResolvedValue([]);
    });
    show(); await button("Delete").click(); expect(projects.deleteProject).not.toHaveBeenCalled();
    await button("Delete").click(); await expect.element(row("Algebra")).toBeVisible();
    expect(toast).toHaveBeenCalledWith("delete failed", { tone: "rose" });
    await button("Delete").click(); await expect.element(page.getByText("No projects yet")).toBeVisible();
    expect(projects.deleteProject.mock.calls).toEqual([["algebra"], ["algebra"]]);
});
