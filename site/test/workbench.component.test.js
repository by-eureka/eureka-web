import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import Workbench from "../src/app/routes/Workbench.svelte";
import { auth, catalog, prefs, sessionRuns, toasts } from "../src/app/lib/stores.svelte.js";
import { createProjectFile, getProject, projectFiles, latestSnapshot } from "../src/app/data/projects.js";
import { createFile, getFile, listFileNames, listVersions, loadDrafts, saveFile } from "../src/app/data/files.js";
import { fileProjects, listMembers, myMemberships } from "../src/app/data/collab.js";
import { repoFiles, asFile, listRequests, watchProject } from "../src/app/data/repo.js";
import { loadExplorer } from "../src/app/data/explorer.js";
import { getJSON, runTool } from "../src/lib/engine.js";

vi.mock(import("../src/app/data/projects.js"), async original => ({
    ...await original(), createProjectFile: vi.fn(), getProject: vi.fn(), projectFiles: vi.fn(), latestSnapshot: vi.fn(),
}));
vi.mock(import("../src/app/data/files.js"), async original => ({ ...await original(), getFile: vi.fn(), createFile: vi.fn(), listFileNames: vi.fn(), saveFile: vi.fn(), listVersions: vi.fn() }));
vi.mock(import("../src/app/data/collab.js"), async original => ({ ...await original(), fileProjects: vi.fn(), myMemberships: vi.fn(), listMembers: vi.fn() }));
vi.mock(import("../src/app/data/explorer.js"), async original => ({ ...await original(), loadExplorer: vi.fn() }));
vi.mock(import("../src/app/data/repo.js"), async original => ({ ...await original(), repoFiles: vi.fn(), listRequests: vi.fn(), watchProject: vi.fn() }));
vi.mock(import("../src/lib/engine.js"), async original => ({ ...await original(), getJSON: vi.fn(), runTool: vi.fn() }));
vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));

const project = { id: "algebra", name: "Algebra", user_id: "tester", repo_ready: true, environment: "lean-core" };
const helper = "theorem helper : True := by trivial";
const main = "import Helper\n\ntheorem target : True := helper";
const files = [asFile(project.id, "Helper.lean", helper, { owner: "tester", head: "opened" }),
    asFile(project.id, "Main.lean", main, { owner: "tester", head: "opened" })];
let workbench;
let originalUrl;

beforeEach(async () => {
    vi.resetAllMocks();
    originalUrl = location.href;
    history.replaceState(null, "", "?project=algebra");
    auth.session = { user: { id: "tester" } };
    prefs.explorer = false;
    prefs.environment = project.environment;
    catalog.error = "";
    catalog.tools = { check: { inputs: [] }, extract_proof_states: { inputs: [] } };
    catalog.environments = [{ name: project.environment }];
    catalog.full = catalog.environments;
    sessionRuns.list = [];
    toasts.list = [];
    getProject.mockResolvedValue(project);
    projectFiles.mockResolvedValue(files);
    latestSnapshot.mockResolvedValue(null);
    listMembers.mockResolvedValue([]);
    listRequests.mockResolvedValue([]);
    watchProject.mockReturnValue(() => {});
    repoFiles.mockResolvedValue({ head: "head", files: files.map(f => ({ path: f.name, content: f.content })) });
    workbench = mount(Workbench, { target: document.body, props: { route: { name: "workbench", params: {} } } });
    await expect.element(page.getByRole("tab", { name: "Helper.lean" })).toBeVisible();
});
afterEach(async () => {
    if (workbench) await unmount(workbench);
    document.body.replaceChildren();
    history.replaceState(null, "", originalUrl);
    localStorage.removeItem("wb.drafts");
    localStorage.removeItem("wb.project");
});

async function checkAll() {
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitem", { name: "Check all files of Algebra" }).click();
}

test("project checking sends an open helper draft with every module that imports it", async () => {
    const draft = helper + "\nexample : True := helper";
    await page.getByRole("textbox", { name: "Lean source" }).fill(draft);
    runTool.mockResolvedValue({ okay: true });
    await checkAll();
    await vi.waitFor(() => expect(sessionRuns.list).toHaveLength(2));
    const requests = runTool.mock.calls.map(([tool, body]) => ({ tool, ...body }));
    expect(requests[0]).toMatchObject({ tool: "check", content: draft, environment: project.environment });
    expect(requests[1].content).toContain(draft);
    expect(requests[1].content).toContain("theorem target : True := helper");
    expect(requests[1].content).not.toContain("import Helper");
    expect(toasts.list.at(-1).message).toBe("All 2 files check");
});

test("cancelling while loading files prevents later dispatch", async () => {
    const pending = Promise.withResolvers();
    projectFiles.mockReturnValueOnce(pending.promise);
    await checkAll();
    await page.getByRole("button", { name: /Cancel/ }).click();
    pending.resolve(files);
    await pending.promise;
    await tick();
    expect(runTool).not.toHaveBeenCalled();
    expect(sessionRuns.list).toHaveLength(0);
});

test("cancelling an active batch aborts its request and leaves a later batch in control", async () => {
    const old = Promise.withResolvers();
    const next = Promise.withResolvers();
    runTool.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise).mockResolvedValue({ okay: true });
    await checkAll();
    await vi.waitFor(() => expect(runTool).toHaveBeenCalledTimes(1));
    const signal = runTool.mock.calls[0][2]?.signal;
    await page.getByRole("button", { name: /Cancel/ }).click();
    await checkAll();
    await vi.waitFor(() => expect(runTool).toHaveBeenCalledTimes(2));
    old.resolve({ okay: false });
    await old.promise;
    await tick();
    expect(signal?.aborted).toBe(true);
    await expect.element(page.getByRole("button", { name: /Cancel/ })).toBeVisible();
    expect(sessionRuns.list).toHaveLength(0);
    next.resolve({ okay: true });
    await vi.waitFor(() => expect(sessionRuns.list).toHaveLength(2));
    expect(runTool).toHaveBeenCalledTimes(3);
});

test("a gateway failure and a file that could not be sent both appear in the batch result", async () => {
    projectFiles.mockResolvedValueOnce([files[0], { ...files[1], content: "" }]);
    runTool.mockResolvedValue({ error: "worker exceeded its deadline", error_type: "LeanTimeout" });
    await checkAll();
    const panel = page.getByRole("region", { name: "Problems" });
    await expect.element(panel.getByText("worker exceeded its deadline", { exact: true })).toBeVisible();
    await expect.element(panel.getByText("The editor is empty.", { exact: true })).toBeVisible();
    expect(runTool).toHaveBeenCalledTimes(1);
    expect(toasts.list.at(-1).tone).toBe("amber");
    expect(toasts.list.at(-1).message).toMatch(/2 of 2/);
});

test("a circular import never becomes a successful flattened proof", async () => {
    const cycle = { ...files[1], content: "import Helper" };
    await page.getByRole("textbox", { name: "Lean source" }).fill("import Main");
    projectFiles.mockResolvedValueOnce([files[0], cycle]);
    await checkAll();
    const panel = page.getByRole("region", { name: "Problems" });
    await expect.element(panel.getByText("Circular project import: Helper → Main → Helper.", { exact: true })).toBeVisible();
    await expect.element(panel.getByText("Circular project import: Main → Helper → Main.", { exact: true })).toBeVisible();
    expect(runTool).not.toHaveBeenCalled();
    expect(toasts.list.at(-1).message).toMatch(/2 of 2/);
});

test("a broken connection leaves a problem for that file and checks the remaining files", async () => {
    runTool.mockRejectedValueOnce(new Error("Engine connection closed")).mockResolvedValueOnce({ okay: true });
    await checkAll();
    const panel = page.getByRole("region", { name: "Problems" });
    await expect.element(panel.getByText("Engine connection closed", { exact: true })).toBeVisible();
    expect(runTool).toHaveBeenCalledTimes(2);
    expect(sessionRuns.list[1].error.message).toBe("Engine connection closed");
    expect(toasts.list.at(-1).message).toMatch(/1 of 2/);
});

async function fileAction(name) {
    await page.getByRole("button", { name: "File", exact: true }).click();
    await page.getByRole("menuitem", { name }).click();
}

const sourceEditor = () => page.getByRole("textbox", { name: "Lean source" });
const saveCurrent = () => fileAction(/^Save ⌘S$/);
const activateFile = name => page.getByRole("tab", { name, exact: true }).getByRole("button").first().click();

async function openSecondFile() {
    createProjectFile.mockResolvedValueOnce(files[1]);
    await fileAction(/New file in Algebra/);
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Main.lean");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect.element(page.getByRole("tab", { name: "Main.lean" })).toHaveAttribute("aria-selected", "true");
}

test("a delayed save keeps the next tab's edits attached to that tab", async () => {
    await openSecondFile();
    await activateFile("Helper.lean");
    const sent = helper + "\n-- first file";
    const other = main + "\n-- second file";
    await sourceEditor().fill(sent);
    const reply = Promise.withResolvers();
    saveFile.mockReturnValueOnce(reply.promise).mockResolvedValueOnce({ ...files[1], content: other });
    await saveCurrent();
    await activateFile("Main.lean");
    await sourceEditor().fill(other);
    reply.resolve({ ...files[0], content: sent });
    await vi.waitFor(() => expect(toasts.list.at(-1).message).toBe("Saved"));
    await saveCurrent();
    expect(saveFile.mock.calls.map(([id, body, original]) => [id, body.content, original])).toEqual([
        [files[0].id, sent, helper], [files[1].id, other, main],
    ]);
    await activateFile("Helper.lean");
    expect(sourceEditor().element().innerText).toBe(sent);
});

test("closing a tab during a pending save keeps the newer draft for the next visit", async () => {
    const sent = helper + "\n-- submitted";
    const newer = sent + "\n-- typed while saving";
    const reply = Promise.withResolvers();
    saveFile.mockReturnValueOnce(reply.promise);
    await sourceEditor().fill(sent);
    await saveCurrent();
    await sourceEditor().fill(newer);
    await page.getByRole("button", { name: "Close Helper.lean" }).click();
    expect(loadDrafts()[files[0].id].text).toBe(newer);
    reply.resolve({ ...files[0], content: sent });
    await vi.waitFor(() => expect(toasts.list.at(-1).message).toBe("Saved"));
    expect(loadDrafts()[files[0].id]?.text).toBe(newer);
});

test("Save all reports a conflict in the active file and preserves its edits", async () => {
    const draft = helper + "\n-- my edit";
    await sourceEditor().fill(draft);
    saveFile.mockRejectedValueOnce(new Error("Project changed since you opened it"));
    await fileAction(/^Save all /);
    await vi.waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect(toasts.list.at(-1).message).toContain("Project changed since you opened it");
    expect(toasts.list.some(t => t.tone === "emerald" && t.message.startsWith("Saved"))).toBe(false);
    expect(sourceEditor().element().innerText).toBe(draft);
});

test("Ask stops before handing off the project if the open file failed to save", async () => {
    const draft = helper + "\n-- for the prover";
    await sourceEditor().fill(draft);
    saveFile.mockRejectedValueOnce(new Error("Project changed since you opened it"));
    await page.getByTitle("Ask Eureka about the declaration or lines at the cursor (⌘I)").click();
    await vi.waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect(toasts.list.at(-1).message).toBe("Could not save your edits first: Project changed since you opened it");
    expect(sourceEditor().element().innerText).toBe(draft);
});

test("a newer edit stays dirty after the submitted text is saved", async () => {
    const sent = helper + "\n-- first revision";
    const newer = sent + "\n-- next revision";
    const pending = Promise.withResolvers();
    saveFile.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ...files[0], content: newer });
    await sourceEditor().fill(sent);
    await saveCurrent();
    await sourceEditor().fill(newer);
    pending.resolve({ ...files[0], content: sent, repo: { ...files[0].repo, head: "first-save" } });
    await vi.waitFor(() => expect(loadDrafts()[files[0].id]?.text).toBe(newer));
    expect(sourceEditor().element().innerText).toBe(newer);
    await saveCurrent();
    expect(saveFile.mock.calls[1]).toEqual([files[0].id, { content: newer, environment: project.environment, base: "first-save" }, sent]);
    await vi.waitFor(() => expect(loadDrafts()[files[0].id]).toBeUndefined());
});

test("Ask waits for a saved project and leaves newer edits in the workbench", async () => {
    const sent = helper + "\n-- first revision";
    const newer = sent + "\n-- revised while saving";
    const pending = Promise.withResolvers();
    saveFile.mockReturnValueOnce(pending.promise);
    await sourceEditor().fill(sent);
    await page.getByTitle("Ask Eureka about the declaration or lines at the cursor (⌘I)").click();
    await sourceEditor().fill(newer);
    pending.resolve({ ...files[0], content: sent });
    await vi.waitFor(() => expect(toasts.list.at(-1).message).toBe("The project has newer unsaved edits."));
    expect(sourceEditor().element().innerText).toBe(newer);
    expect(loadDrafts()[files[0].id].text).toBe(newer);
});

test("closing and reopening file history keeps the later request in the visible dialog", async () => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    listVersions.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    async function open() {
        await page.getByRole("button", { name: "File", exact: true }).click();
        await page.getByRole("menuitem", { name: "Version history…" }).click();
        return page.getByRole("dialog", { name: "Version history · Helper.lean" });
    }
    const initial = await open();
    await initial.getByRole("button", { name: "Close" }).click();
    const reopened = await open();
    second.resolve([{ id: "new", created_at: "2026-01-15", content: "new history" }]);
    await expect.element(reopened.getByText("11 B · latest")).toBeVisible();
    first.resolve([{ id: "stale", created_at: "2025-01-01", content: "old" }]);
    await first.promise; await tick();
    await reopened.getByText("11 B · latest").click();
    await expect.element(reopened.getByText("new history", { exact: true })).toBeVisible();
});

test("a draft reopened after a repository change saves against its original revision", async () => {
    const draft = helper + "\n-- still editing";
    await sourceEditor().fill(draft);
    await vi.waitFor(() => expect(loadDrafts()[files[0].id]?.base).toBe("opened"), { timeout: 3000 });
    await unmount(workbench); workbench = null;
    history.replaceState(null, "", "?project=algebra");
    const changed = asFile(project.id, "Helper.lean", helper + "\n-- remote", { owner: "tester", head: "remote" });
    projectFiles.mockResolvedValue([changed, files[1]]);
    workbench = mount(Workbench, { target: document.body, props: { route: { name: "workbench", params: {} } } });
    await vi.waitFor(() => expect(sourceEditor().element().innerText).toBe(draft));
    saveFile.mockRejectedValue(new Error("same-file conflict"));
    await saveCurrent();
    await vi.waitFor(() => expect(saveFile).toHaveBeenCalledOnce());
    expect(saveFile.mock.calls[0][1].base).toBe("opened");
    expect(sourceEditor().element().innerText).toBe(draft);
});

const editorText = () => Array.from(sourceEditor().element().querySelectorAll(".cm-line"), line => line.textContent).join("\n");

async function namedFileAction(action, name, submit) {
    await fileAction(action);
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
    await dialog.getByRole("button", { name: submit, exact: true }).click();
    return dialog;
}

test("a rename finishing in the background moves the original draft and preserves the selected tab", async () => {
    await openSecondFile();
    await activateFile("Helper.lean");
    const draft = helper + "\n-- keep writing";
    await sourceEditor().fill(draft);
    const renamed = asFile(project.id, "Renamed.lean", helper, { head: "renamed", owner: "tester" });
    const pending = Promise.withResolvers();
    saveFile.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ...renamed, content: draft });
    const dialog = await namedFileAction(/^Rename…$/, "Renamed.lean", "Rename");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await activateFile("Main.lean");
    pending.resolve(renamed);
    await expect.element(page.getByRole("tab", { name: "Main.lean" })).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByRole("tab", { name: "Renamed.lean" })).toBeVisible();
    expect(editorText()).toBe(main);
    await activateFile("Renamed.lean");
    expect(editorText()).toBe(draft);
    expect(loadDrafts()[renamed.id]).toMatchObject({ text: draft, base: "renamed" });
    expect(loadDrafts()[files[0].id]).toBeUndefined();
    expect(decodeURIComponent(location.pathname)).toContain("Renamed.lean");
    await saveCurrent();
    await vi.waitFor(() => expect(saveFile.mock.calls[1]).toEqual([renamed.id, { content: draft, environment: project.environment, base: "renamed" }, helper]));
});

test("a delayed Save a copy belongs to its original tab and preserves the active file", async () => {
    await openSecondFile();
    await activateFile("Helper.lean");
    const pending = Promise.withResolvers();
    createFile.mockReturnValueOnce(pending.promise);
    const dialog = await namedFileAction(/Save a copy/, "Copy.lean", "Save");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await activateFile("Main.lean");
    const other = main + "\n-- another tab";
    await sourceEditor().fill(other);
    pending.resolve({ id: "account-copy", name: "Copy.lean", content: helper, user_id: "tester" });
    await expect.element(page.getByRole("tab", { name: "Copy.lean" })).toBeVisible();
    await expect.element(page.getByRole("tab", { name: "Main.lean" })).toHaveAttribute("aria-selected", "true");
    expect(editorText()).toBe(other);
    expect(decodeURIComponent(location.pathname)).toContain("Main.lean");
    expect(toasts.list.some(t => t.tone === "rose")).toBe(false);
    await activateFile("Copy.lean");
    expect(editorText()).toBe(helper);
});

test("a project filename collision keeps the dialog available for a successful retry", async () => {
    createProjectFile.mockRejectedValueOnce(new Error("Helper.lean already exists")).mockResolvedValueOnce(files[1]);
    const dialog = await namedFileAction(/New file in Algebra/, "Helper.lean", "Create");
    await vi.waitFor(() => expect(toasts.list.at(-1).message).toContain("already exists"));
    await expect.element(page.getByRole("tab", { name: "Helper.lean" })).toHaveAttribute("aria-selected", "true");
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Main.lean");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect.element(page.getByRole("tab", { name: "Main.lean" })).toHaveAttribute("aria-selected", "true");
});

test("closing the original tab during rename carries the draft to the new path without reopening it", async () => {
    await openSecondFile();
    await activateFile("Helper.lean");
    const draft = helper + "\n-- shelved";
    await sourceEditor().fill(draft);
    const pending = Promise.withResolvers();
    saveFile.mockReturnValueOnce(pending.promise);
    const dialog = await namedFileAction(/^Rename…$/, "Shelved.lean", "Rename");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Close Helper.lean" }).click();
    expect(loadDrafts()[files[0].id].text).toBe(draft);
    await fileAction(/Save a copy/);
    const updated = asFile(project.id, "Shelved.lean", helper, { head: "moved" });
    pending.resolve(updated);
    await vi.waitFor(() => expect(loadDrafts()[updated.id]).toMatchObject({ text: draft, base: "moved" }));
    expect(loadDrafts()[files[0].id]).toBeUndefined();
    await expect.element(page.getByRole("dialog", { name: "Save a copy" })).toBeVisible();
    await expect.element(page.getByRole("tab", { name: "Shelved.lean" })).not.toBeInTheDocument();
});

const checkCurrent = () => page.getByTitle("Run check (Ctrl/Cmd+Enter)").click();

test("a completed Lean check attaches the diagnostics to the tab that submitted the proof", async () => {
    await openSecondFile();
    await activateFile("Helper.lean");
    prefs.problemsOpen = true;
    const response = Promise.withResolvers();
    runTool.mockReturnValueOnce(response.promise);
    await checkCurrent();
    await activateFile("Main.lean");
    response.resolve({ okay: false, content: helper, lean_messages: { errors: ["-:1:0: error: failed helper proof"] } });
    await vi.waitFor(() => expect(sessionRuns.list).toHaveLength(1));
    const panel = page.getByRole("region", { name: "Problems" });
    await expect.element(panel.getByText("failed helper proof", { exact: true })).not.toBeInTheDocument();
    await activateFile("Helper.lean");
    await expect.element(panel.getByText("failed helper proof", { exact: true })).toBeVisible();
    expect(sessionRuns.list[0].body.content).toBe(helper);
});

test("cancelling a single-file check leaves a subsequent check in control of history", async () => {
    const old = Promise.withResolvers();
    const current = Promise.withResolvers();
    runTool.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    await checkCurrent();
    const signal = runTool.mock.calls[0][2].signal;
    await page.getByRole("button", { name: /Cancel/ }).click();
    expect(signal.aborted).toBe(true);
    await checkCurrent();
    old.resolve({ okay: false });
    await tick();
    expect(sessionRuns.list).toHaveLength(0);
    current.resolve({ okay: true });
    await vi.waitFor(() => expect(sessionRuns.list.map(r => r.result?.okay)).toEqual([true]));
});

test("an empty proof stays in the editor and a failed Engine connection can be retried", async () => {
    await sourceEditor().fill("");
    await checkCurrent();
    expect(runTool).not.toHaveBeenCalled();
    expect(toasts.list.at(-1).message).toBe("The editor is empty.");
    await sourceEditor().fill(helper);
    runTool.mockRejectedValueOnce(new Error("connection closed")).mockResolvedValueOnce({ okay: true });
    await checkCurrent();
    await vi.waitFor(() => expect(sessionRuns.list[0]?.error?.kind).toBe("network"));
    expect(toasts.list.at(-1).message).toBe("connection closed");
    await checkCurrent();
    await vi.waitFor(() => expect(sessionRuns.list[0].result?.okay).toBe(true));
    expect(sessionRuns.list).toHaveLength(2);
    expect(editorText()).toBe(helper);
});

test("a project opens while the Engine is offline and retry leaves the open draft intact", async () => {
    await unmount(workbench); workbench = null;
    history.replaceState(null, "", "?project=algebra");
    catalog.tools = null;
    catalog.environments = null;
    getJSON.mockRejectedValue(new Error("gateway offline"));
    workbench = mount(Workbench, { target: document.body, props: { route: { name: "workbench", params: {} } } });
    const check = page.getByTitle("Run check (Ctrl/Cmd+Enter)");
    await expect.element(page.getByRole("tab", { name: "Helper.lean" })).toBeVisible();
    await expect.element(check).toBeDisabled();
    const draft = helper + "\n-- offline edit";
    await sourceEditor().fill(draft);
    getJSON.mockImplementation(async path => path === "/v1/tools" ? { check: { inputs: [] } } : [{ name: project.environment }]);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.element(check).toBeEnabled();
    expect(editorText()).toBe(draft);
    runTool.mockResolvedValue({ okay: true });
    await check.click();
    await vi.waitFor(() => expect(sessionRuns.list[0]?.body.content).toBe(draft));
});

test("the saved-file picker ignores an older reply after it is closed and searched again", async () => {
    const first = Promise.withResolvers(), second = Promise.withResolvers();
    listFileNames.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await fileAction("Open…");
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    await fileAction("Open…");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("searchbox", { name: "Search files" }).fill("new proof");
    first.resolve([{ id: "old", name: "Stale.lean" }]);
    await first.promise; await tick();
    await expect.element(dialog.getByText(/No saved files yet/)).not.toBeInTheDocument();
    second.resolve([{ id: "new", name: "New proof.lean" }, { id: "other", name: "Other.lean" }]);
    await expect.element(dialog.getByRole("button", { name: /New proof/ })).toBeVisible();
    await expect.element(dialog.getByText("Other.lean")).not.toBeInTheDocument();
    await dialog.getByRole("button", { name: "Close" }).click();
    const dismissed = Promise.withResolvers();
    listFileNames.mockReturnValueOnce(dismissed.promise);
    await fileAction("Open…");
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    dismissed.reject(new Error("old picker error"));
    await dismissed.promise.catch(() => {}); await tick();
    expect(toasts.list.some(t => t.message === "old picker error")).toBe(false);
});

test("a sharing reply stays with its personal file while the next tab is edited", async () => {
    await openSecondFile();
    await activateFile("Helper.lean");
    const personal = { id: "account-copy", name: "Copy.lean", content: helper, user_id: "tester", is_public: false };
    createFile.mockResolvedValueOnce(personal);
    await namedFileAction(/Save a copy/, "Copy.lean", "Save");
    await expect.element(page.getByRole("tab", { name: "Copy.lean" })).toHaveAttribute("aria-selected", "true");
    const pending = Promise.withResolvers();
    saveFile.mockReturnValueOnce(pending.promise);
    await fileAction("Make public");
    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(saveFile.mock.calls[0][0]).toBe(personal.id);
    await activateFile("Main.lean");
    const draft = main + "\n-- keep the new edit private";
    await sourceEditor().fill(draft);
    pending.resolve({ ...personal, is_public: true });
    await pending.promise; await tick();
    expect(editorText()).toBe(draft);
    expect(toasts.list.some(t => t.message === "Signed-in TACC users can read Copy.lean.")).toBe(true);
    await page.getByRole("button", { name: "File", exact: true }).click();
    await expect.element(page.getByRole("menuitem", { name: /Make public|Make private/ })).toBeDisabled();
    await page.getByRole("button", { name: "File", exact: true }).click();
    await activateFile("Copy.lean");
    await page.getByRole("button", { name: "File", exact: true }).click();
    await expect.element(page.getByRole("menuitem", { name: "Make private" })).toBeEnabled();
    expect(editorText()).toBe(helper);
});

test("an older content-save response preserves the personal file's confirmed sharing setting", async () => {
    const personal = { id: "owned", name: "Personal.lean", content: helper, user_id: "tester", is_public: false };
    createFile.mockResolvedValueOnce(personal);
    await namedFileAction(/Save a copy/, personal.name, "Save");
    const edited = helper + "\n-- later text";
    await sourceEditor().fill(edited);
    const contentSave = Promise.withResolvers(), sharingSave = Promise.withResolvers();
    saveFile.mockReturnValueOnce(contentSave.promise).mockReturnValueOnce(sharingSave.promise);
    await saveCurrent();
    await fileAction("Make public");
    await page.getByRole("button", { name: "File", exact: true }).click();
    await expect.element(page.getByRole("menuitem", { name: "Make public" })).toBeDisabled();
    sharingSave.resolve({ ...personal, is_public: true });
    await expect.element(page.getByRole("menuitem", { name: "Make private" })).toBeEnabled();
    contentSave.resolve({ ...personal, content: edited });
    await contentSave.promise; await tick();
    await expect.element(page.getByRole("menuitem", { name: "Make private" })).toBeEnabled();
    expect(editorText()).toBe(edited);
    expect(saveFile).toHaveBeenCalledTimes(2);
});

test("renaming a file keeps a sharing change confirmed during the rename", async () => {
    const personal = { id: "copy", name: "Copy.lean", content: helper, user_id: "tester", is_public: false };
    createFile.mockResolvedValueOnce(personal);
    await namedFileAction(/Save a copy/, personal.name, "Save");
    const sharing = Promise.withResolvers(), rename = Promise.withResolvers();
    saveFile.mockReturnValueOnce(sharing.promise).mockReturnValueOnce(rename.promise);
    await fileAction("Make public");
    await namedFileAction(/^Rename…$/, "Final.lean", "Rename");
    sharing.resolve({ ...personal, is_public: true });
    await vi.waitFor(() => expect(toasts.list.some(t => t.message === "Signed-in TACC users can read Copy.lean.")).toBe(true));
    rename.resolve({ ...personal, name: "Final.lean" });
    await expect.element(page.getByRole("tab", { name: "Final.lean" })).toBeVisible();
    await page.getByRole("button", { name: "File", exact: true }).click();
    await expect.element(page.getByRole("menuitem", { name: "Make private" })).toBeEnabled();
    expect(editorText()).toBe(helper);
});

test.each(["viewer", "editor"])("an unrelated open project leaves a shared file's %s role intact", async role => {
    await unmount(workbench);
    workbench = null;
    history.replaceState(null, "", "/app/files/public-proof?project=algebra");
    getFile.mockResolvedValue({ id: "public-proof", name: "Public.lean", content: helper, user_id: "another", is_public: true });
    fileProjects.mockResolvedValue([{ id: "shared-project", name: "Reading group", user_id: "another" }]);
    myMemberships.mockResolvedValue(new Map([["shared-project", role]]));
    workbench = mount(Workbench, { target: document.body, props: { route: { name: "file", params: { id: "public-proof" } } } });
    await expect.element(page.getByRole("link", { name: "Reading group", exact: true })).toBeVisible();
    await expect.element(sourceEditor()).toHaveAttribute("contenteditable", String(role === "editor"));
    await fileAction("New");
    await sourceEditor().fill("personal draft");
    await activateFile("Public.lean");
    await expect.element(sourceEditor()).toHaveAttribute("contenteditable", String(role === "editor"));
    expect(editorText()).toBe(helper);
    if (role === "editor") await sourceEditor().fill(helper + "\n-- shared draft");
    await activateFile("Untitled.lean");
    await expect.element(sourceEditor()).toHaveAttribute("contenteditable", "true");
    expect(editorText()).toBe("personal draft");
});

test("loading a merge example preserves the open proof and sends both example documents in order", async () => {
    const docs = ["example : True := trivial", "example : 1 = 1 := rfl"];
    const example = { documents: docs, environment: project.environment };
    catalog.tools.merge = { inputs: [{ name: "documents", type: "textarea_list", required: true }],
        http_example: "curl -d '" + JSON.stringify(example) + "'" };
    const source = page.getByRole("textbox", { name: "Lean source" });
    const draft = helper + "\n-- work in progress";
    await source.fill(draft);
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitem", { name: "Options for merge" }).click();
    const form = page.getByRole("form", { name: "merge arguments" });
    await form.getByRole("button", { name: "Load example" }).click();
    await expect.element(page.getByRole("tab", { name: "Untitled.lean" })).toHaveAttribute("aria-selected", "true");
    expect(source.element().innerText).toBe(docs[0]);
    await expect.element(form.getByLabelText("Document 1")).toHaveValue(docs[1]);
    await form.getByRole("button", { name: "+ Add a document" }).click();
    await form.getByLabelText("Document 2").fill("example : False := by sorry");
    await form.getByRole("button", { name: "Remove" }).last().click();
    await expect.element(form.getByLabelText("Document 2")).not.toBeInTheDocument();
    await expect.element(form.getByLabelText("Document 1")).toHaveValue(docs[1]);
    runTool.mockResolvedValue({ okay: true });
    await form.getByRole("button", { name: "Run merge" }).click();
    await vi.waitFor(() => expect(runTool).toHaveBeenCalledOnce());
    expect(runTool.mock.calls[0].slice(0, 2)).toEqual(["merge", example]);
    await page.getByRole("tab", { name: "Helper.lean" }).getByRole("button").first().click();
    expect(source.element().innerText).toBe(draft);
});

test("resetting verifier options preserves the required statement and editor candidate", async () => {
    const inputs = [
        { name: "formal_statement", type: "textarea", required: true, details: "Match the original claim." },
        { name: "permitted_sorries", type: "list", default: [] },
        { name: "global_options", type: "dict" }, { name: "timeout_seconds", type: "number", default: 120 },
        { name: "use_comparator", type: "checkbox", default: false },
    ];
    catalog.tools.verify_proof = { title: "Verify a proof", description: "Check against a statement.", inputs,
        details: "Verify the **candidate**.", sections: { Verdict: "Read the result.", __internal: "hidden" } };
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitem", { name: /^verify_proof/ }).click();
    const form = page.getByRole("form", { name: "verify_proof arguments" });
    const run = form.getByRole("button", { name: "Run verify_proof" });
    await run.click();
    await expect.element(form.getByRole("alert")).toHaveTextContent("formal_statement is required.");
    expect(runTool).not.toHaveBeenCalled();
    const statement = form.getByRole("textbox", { name: /formal_statement/ });
    const original = "theorem helper : True := by sorry";
    await statement.fill(original);
    await form.getByRole("button", { name: "About formal_statement" }).click();
    await expect.element(form.getByText("Match the original claim.")).toBeVisible();
    await form.getByRole("button", { name: "About", exact: true }).click();
    await expect.element(form.getByRole("heading", { name: "Verdict" })).toBeVisible();
    await expect.element(form.getByText("hidden", { exact: true })).not.toBeInTheDocument();
    form.element().querySelector("details > summary").click();
    const timeout = form.getByRole("spinbutton", { name: /timeout_seconds/ });
    const comparator = form.getByRole("checkbox", { name: /use_comparator/ });
    await timeout.fill("45");
    await comparator.click();
    await form.getByRole("button", { name: "Reset options" }).click();
    expect(statement.element().value).toBe(original);
    await expect.element(timeout).toHaveValue(120);
    await expect.element(comparator).not.toBeChecked();
    await form.getByRole("textbox", { name: /permitted_sorries/ }).fill("lemma_a, lemma_b");
    const options = form.getByRole("textbox", { name: /global_options/ });
    await options.fill("{");
    await run.click();
    await expect.element(form.getByRole("alert").filter({ hasText: "global_options" })).toBeVisible();
    expect(runTool).not.toHaveBeenCalled();
    await options.fill('{"pp.universes":true}');
    const deferred = Promise.withResolvers();
    runTool.mockReturnValueOnce(deferred.promise);
    await run.click();
    await expect.element(form.getByRole("button", { name: "Cancel" })).toBeVisible();
    const [tool, body, { signal }] = runTool.mock.calls[0];
    expect(tool).toBe("verify_proof");
    expect(body).toEqual({ environment: project.environment, content: helper, formal_statement: original,
        permitted_sorries: ["lemma_a", "lemma_b"], global_options: { "pp.universes": true } });
    await form.getByRole("button", { name: "Cancel" }).click();
    expect(signal.aborted).toBe(true);
    deferred.resolve({ okay: true });
    await form.getByRole("button", { name: "Close arguments" }).click();
    await expect.element(form).not.toBeInTheDocument();
});

test("a transformation sends the declaration target typed in its options", async () => {
    catalog.tools.theorem2lemma = { inputs: [{ name: "target", type: "text" }] };
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitem", { name: "Options for theorem2lemma" }).click();
    const form = page.getByRole("form", { name: "theorem2lemma arguments" });
    form.element().querySelector("summary").click();
    await form.getByRole("textbox", { name: /target/ }).fill("helper");
    await expect.element(form.getByRole("link", { name: "Docs" })).toHaveAttribute("href", "/app/docs/tools/theorem2lemma");
    runTool.mockResolvedValue({ okay: true });
    await form.getByRole("button", { name: "Run theorem2lemma" }).click();
    await vi.waitFor(() => expect(runTool).toHaveBeenCalledOnce());
    expect(runTool.mock.calls[0].slice(0, 2)).toEqual(["theorem2lemma", { content: helper, environment: project.environment, target: "helper" }]);
});

test("two project head notifications apply the newest Git snapshot to the open editor", async () => {
    await page.getByRole("tab", { name: "Eureka", exact: true }).click();
    await vi.waitFor(() => expect(watchProject).toHaveBeenCalledWith(project.id, expect.any(Object)));
    const { onProject } = watchProject.mock.calls.at(-1)[1];
    const slow = Promise.withResolvers();
    const content = helper + "\n-- verified update";
    const snapshot = (head, saved) => ({ head, files: [{ path: "Helper.lean", content: saved }, { path: "Main.lean", content: main }] });
    repoFiles.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(snapshot("newest", content));
    onProject({ head: "earlier" });
    onProject({ head: "newest" });
    await vi.waitFor(() => expect(editorText()).toBe(content));
    slow.resolve(snapshot("earlier", helper + "\n-- old update"));
    await tick();
    expect(editorText()).toBe(content);

    const draft = content + "\n-- keep my changes";
    await sourceEditor().fill(draft);
    repoFiles.mockResolvedValueOnce(snapshot("collaborator", helper + "\n-- collaborator"));
    onProject({ head: "collaborator" });
    await tick();
    expect(editorText()).toBe(draft);
    saveFile.mockRejectedValueOnce(new Error("conflict"));
    await saveCurrent();
    expect(saveFile.mock.calls.at(-1)[1].base).toBe("newest");
});

async function askWhileOpeningFile() {
    const rows = files.map(({ content, ...metadata }) => metadata);
    loadExplorer.mockResolvedValue({ projects: [{ ...project, repo: true, role: "owner", files: rows }], files: [] });
    const reading = Promise.withResolvers();
    getFile.mockReturnValueOnce(reading.promise);
    prefs.explorer = true;
    const target = page.getByRole("treeitem", { name: "Main.lean", exact: true });
    await target.getByRole("button", { name: "Main.lean", exact: true }).click();
    await page.getByTitle("Ask Eureka about the declaration or lines at the cursor (⌘I)").click();
    expect(page.getByRole("dialog", { name: "Ask Eureka" }).query()).toBeNull();
    return reading;
}

test("a delayed Explorer read opens the request on the file the user selected", async () => {
    const read = await askWhileOpeningFile();
    read.resolve(files[1]);
    const dialog = page.getByRole("dialog", { name: "Ask Eureka" });
    await dialog.getByRole("button", { name: "this file", exact: true }).click();
    await expect.element(dialog.getByText("Main.lean", { exact: true })).toBeVisible();
    expect(editorText()).toBe(main);
});

test("a failed Explorer read leaves the previous file open without composing a request against it", async () => {
    const read = await askWhileOpeningFile();
    read.reject(new Error("cannot read the selected file"));
    await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toBe("cannot read the selected file"));
    expect(page.getByRole("dialog", { name: "Ask Eureka" }).query()).toBeNull();
    expect(editorText()).toBe(helper);
});

test("result actions follow the submitted file and its revision across tab switches and history", async () => {
    await openSecondFile();
    await activateFile("Helper.lean");
    const pending = Promise.withResolvers();
    runTool.mockReturnValueOnce(pending.promise);
    await checkCurrent();
    await activateFile("Main.lean");
    pending.resolve({ okay: true, content: "import Init\n" + helper, proof_states: [{ line: 2, proof_state: "⊢ True" }] });
    const replace = page.getByRole("button", { name: "Replace editor text" });
    const jump = page.getByRole("button", { name: "line 1", exact: true });
    const open = page.getByRole("button", { name: "Open in new file" });
    await expect.element(open).toBeVisible();
    expect(replace.elements()).toHaveLength(0);
    expect(jump.elements()).toHaveLength(0);
    await activateFile("Helper.lean");
    await expect.element(replace).toBeVisible();
    await expect.element(jump).toBeVisible();
    await sourceEditor().fill(helper + "\n-- revised");
    await page.getByRole("tab", { name: /Runs · 1/ }).click();
    await page.getByRole("tabpanel").getByRole("button", { name: /check/ }).click();
    await expect.element(open).toBeVisible();
    expect(replace.elements()).toHaveLength(0);
    expect(jump.elements()).toHaveLength(0);
    await sourceEditor().fill(helper);
    await replace.click();
    await vi.waitFor(() => expect(editorText()).toBe("import Init\n" + helper));
});
