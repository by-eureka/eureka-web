import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import { writable, fromStore } from "svelte/store";
import Workbench from "../src/app/routes/Workbench.svelte";
import { auth, catalog, prefs, sessionRuns, toasts } from "../src/app/lib/stores.svelte.js";
import { addSelectedFiles, analyzeProject, createProjectFile, getProject, projectFiles, latestSnapshot } from "../src/app/data/projects.js";
import { createFile, deleteFile, forkFile, getFile, listFileNames, listVersions, loadDrafts, saveFile } from "../src/app/data/files.js";
import { fileProjects, listMembers, myMemberships } from "../src/app/data/collab.js";
import { ask, repoFiles, asFile, listRequests, watchProject, suggestionOf, resolveRequest, addLinks, listLinks } from "../src/app/data/repo.js";
import { loadExplorer } from "../src/app/data/explorer.js";
import { getJSON, runTool } from "../src/lib/engine.js";
import { EXAMPLES } from "../src/app/lib/examples.js";
import { cliSnippet, curlSnippet, pythonSnippet } from "../src/app/lib/snippets.js";

vi.mock(import("../src/app/data/projects.js"), async original => ({
    ...await original(), addSelectedFiles: vi.fn(), analyzeProject: vi.fn(), createProjectFile: vi.fn(), getProject: vi.fn(), projectFiles: vi.fn(), latestSnapshot: vi.fn(),
}));
vi.mock(import("../src/app/data/files.js"), async original => ({ ...await original(), getFile: vi.fn(), createFile: vi.fn(), deleteFile: vi.fn(), forkFile: vi.fn(), listFileNames: vi.fn(), saveFile: vi.fn(), listVersions: vi.fn() }));
vi.mock(import("../src/app/data/collab.js"), async original => ({ ...await original(), fileProjects: vi.fn(), myMemberships: vi.fn(), listMembers: vi.fn() }));
vi.mock(import("../src/app/data/explorer.js"), async original => ({ ...await original(), loadExplorer: vi.fn() }));
vi.mock(import("../src/app/data/repo.js"), async original => ({ ...await original(), ask: vi.fn(), repoFiles: vi.fn(), listRequests: vi.fn(), watchProject: vi.fn(), suggestionOf: vi.fn(), resolveRequest: vi.fn(), addLinks: vi.fn(), listLinks: vi.fn() }));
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

test("a project diagnostic opens the checked draft at its reported line and column", async () => {
    const draft = helper + "\nexample : True := helper";
    await sourceEditor().fill(draft);
    await openSecondFile();
    runTool.mockImplementation(async (_tool, body) => body.content === draft
        ? { okay: false, content: draft, lean_messages: { errors: ["-:2:10: error: check this expression"] } }
        : { okay: true });
    await checkAll();
    const problems = page.getByRole("region", { name: "Problems" });
    await problems.getByRole("button", { name: /check this expression/ }).click();
    await expect.element(page.getByRole("tab", { name: "Helper.lean", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(editorText()).toBe(draft);
    await expect.element(page.getByText("Ln 2, Col 11", { exact: true })).toBeVisible();
});

test("a diagnostic for a newly listed project file reads that file and leaves later navigation in control", async () => {
    const extra = asFile(project.id, "New.lean", "example : True := trivial", { owner: "tester", head: "new" });
    projectFiles.mockResolvedValueOnce([...files, extra]);
    runTool.mockImplementation(async (_tool, body) => body.content === extra.content
        ? { okay: false, content: extra.content, lean_messages: { errors: ["-:1:8: error: new file diagnostic"] } }
        : { okay: true });
    await openSecondFile();
    await checkAll();
    const read = Promise.withResolvers();
    getFile.mockReturnValueOnce(read.promise);
    await page.getByRole("region", { name: "Problems" }).getByRole("button", { name: /new file diagnostic/ }).click();
    await vi.waitFor(() => expect(getFile).toHaveBeenCalledWith(extra.id));
    await activateFile("Helper.lean");
    read.resolve(extra);
    await expect.element(page.getByRole("tab", { name: "New.lean", exact: true })).toBeVisible();
    await expect.element(page.getByRole("tab", { name: "Helper.lean", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(editorText()).toBe(helper);
    await expect.element(page.getByText("Ln 1, Col 1", { exact: true })).toBeVisible();
});

async function showSharedFile(mode) {
    await unmount(workbench); workbench = null;
    const publicFile = { id: "line-link", user_id: "author", is_public: true, name: "Public.lean", content: helper + "\n\nexample : True := helper" };
    history.replaceState(null, "", "/app/files/line-link#L3");
    auth.session = mode === "guest" ? null : { user: { id: "tester" } };
    getFile.mockResolvedValue(publicFile);
    fileProjects.mockResolvedValue([]); myMemberships.mockResolvedValue(new Map());
    workbench = mount(Workbench, { target: document.body, props: { route: { name: "file", params: { id: publicFile.id } } } });
    return publicFile;
}

test.each(["guest", "account"])("opening a shared line link as a %s selects its position in the loaded source", async mode => {
    const publicFile = await showSharedFile(mode);
    await expect.element(page.getByText("Ln 3, Col 1", { exact: true })).toBeVisible();
    expect(editorText()).toBe(publicFile.content);
    await expect.element(sourceEditor()).toHaveAttribute("contenteditable", "false");
    expect(location.hash).toBe("#L3");
});

test("the symbol palette inserts at the editor selection and keeps the cursor after a supplementary character", async () => {
    const previous = prefs.palette;
    try {
        await sourceEditor().fill("");
        prefs.palette = true;
        const picker = page.getByRole("region", { name: "Symbol palette" });
        await picker.getByRole("tab", { name: "Sets", exact: true }).click();
        const powerSet = picker.getByRole("button", { name: /^Insert 𝒫,/ });
        await expect.element(powerSet).toHaveAttribute("title", "\\McP");
        await powerSet.click();
        await expect.element(page.getByText("Ln 1, Col 3", { exact: true })).toBeVisible();
        await picker.getByRole("button", { name: /^Insert ∈,/ }).click();
        expect(editorText()).toBe("𝒫∈");
        await expect.element(page.getByText("Ln 1, Col 4", { exact: true })).toBeVisible();
        await picker.getByRole("button", { name: "Hide palette" }).click();
        await expect.element(picker).not.toBeInTheDocument();
        expect(editorText()).toBe("𝒫∈");
    } finally { prefs.palette = previous; }
});

test("the API tab copies each language using the same unsaved project sources as a run", async () => {
    await openSecondFile();
    await activateFile("Helper.lean");
    const draft = helper + "\n-- editor's unsaved helper";
    await sourceEditor().fill(draft);
    await activateFile("Main.lean");
    runTool.mockResolvedValue({ okay: true });
    await checkAll();
    await vi.waitFor(() => expect(runTool).toHaveBeenCalledTimes(2));
    const [, body] = runTool.mock.calls[1];
    expect(body.content).toContain(draft);
    await page.getByRole("tab", { name: "API", exact: true }).click();
    const panel = page.getByRole("tabpanel").filter({ has: page.getByRole("group", { name: "Snippet language" }) });
    const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    try {
        for (const [language, render] of [["cURL", curlSnippet], ["Python", pythonSnippet], ["CLI", cliSnippet]]) {
            const tab = panel.getByRole("button", { name: language, exact: true });
            await tab.click();
            await expect.element(tab).toHaveAttribute("aria-pressed", "true");
            await panel.getByRole("button", { name: /^Cop(y|ied)$/ }).click();
            expect(clipboard).toHaveBeenLastCalledWith(render(location.origin, "check", body));
        }
    } finally {
        clipboard.mockRestore();
    }
});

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
    await openSecondFile(); await activateFile("Helper.lean");
    const sent = helper + "\n-- first revision";
    const newer = sent + "\n-- next revision";
    const pending = Promise.withResolvers();
    saveFile.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ...files[0], content: newer });
    await sourceEditor().fill(sent);
    await saveCurrent();
    await sourceEditor().fill(newer);
    await activateFile("Main.lean");
    expect(loadDrafts()[files[0].id]).toMatchObject({ text: newer, base: "opened" });
    await activateFile("Helper.lean");
    pending.resolve({ ...files[0], content: sent, repo: { ...files[0].repo, head: "first-save" } });
    await vi.waitFor(() => expect(loadDrafts()[files[0].id]).toMatchObject({ text: newer, base: "first-save" }));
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

test.each(["file", "memberships", "project", "read error"])("opening a new tab during a direct file %s lookup keeps its draft selected", async stage => {
    await unmount(workbench);
    const linked = { id: "linked", name: "Linked.lean", content: main, user_id: "tester" };
    const read = Promise.withResolvers();
    const projects = [{ id: project.id, user_id: project.user_id }];
    getFile.mockResolvedValue(linked);
    fileProjects.mockResolvedValue(projects);
    myMemberships.mockResolvedValue(new Map());
    const lookup = stage === "memberships" ? fileProjects : stage === "project" ? getProject : getFile;
    lookup.mockClear().mockReturnValueOnce(read.promise);
    history.replaceState(null, "", "/app/files/linked#L2");
    workbench = mount(Workbench, { target: document.body, props: { route: { name: "file", params: { id: linked.id } } } });
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    await fileAction("New");
    const draft = "example : True := trivial";
    await sourceEditor().fill(draft);
    if (stage === "read error") read.reject(new Error("Earlier file read failed"));
    else read.resolve(stage === "memberships" ? projects : stage === "project" ? project : linked);
    await expect.element(page.getByText("loading…", { exact: true })).not.toBeInTheDocument();
    expect(editorText()).toBe(draft);
    expect(page.getByRole("tab", { name: linked.name, exact: true }).elements()).toHaveLength(0);
    expect(toasts.list.some(t => t.message === "Earlier file read failed")).toBe(false);
});

test("the initial project read sets the environment when Explorer opens its first file sooner", async () => {
    await unmount(workbench);
    history.replaceState(null, "", "/app/?project=" + project.id);
    prefs.explorer = true;
    prefs.environment = "other-toolchain";
    catalog.environments = [...catalog.environments, { name: prefs.environment }];
    const details = Promise.withResolvers(), tree = Promise.withResolvers();
    getProject.mockClear().mockReturnValueOnce(details.promise);
    loadExplorer.mockReturnValueOnce(tree.promise);
    workbench = mount(Workbench, { target: document.body, props: { route: { name: "workbench", params: {} } } });
    await vi.waitFor(() => expect(getProject).toHaveBeenCalledWith(project.id));
    tree.resolve({ projects: [{ ...project, files }], files: [] });
    await expect.element(page.getByRole("tab", { name: "Helper.lean", exact: true })).toHaveAttribute("aria-selected", "true");
    details.resolve(project);
    await vi.waitFor(() => expect(prefs.environment).toBe(project.environment));
});

test("returning to the open file while another link loads keeps its edit and revision", async () => {
    await unmount(workbench);
    const route = fromStore(writable({ name: "file", params: { id: files[0].id } }));
    getFile.mockResolvedValueOnce(files[0]);
    fileProjects.mockResolvedValue([]); myMemberships.mockResolvedValue(new Map());
    workbench = mount(Workbench, { target: document.body, props: { get route() { return route.current; } } });
    await expect.element(sourceEditor()).toHaveTextContent(helper);
    const edited = helper + "\n-- keep this draft";
    await sourceEditor().fill(edited);
    const late = Promise.withResolvers();
    getFile.mockReturnValueOnce(late.promise);
    route.current = { name: "file", params: { id: files[1].id } };
    await expect.element(page.getByText("loading…", { exact: true })).toBeVisible();
    route.current = { name: "file", params: { id: files[0].id } };
    await tick();
    late.resolve(files[1]);
    await expect.element(page.getByText("loading…", { exact: true })).not.toBeInTheDocument();
    expect(editorText()).toBe(edited);
    saveFile.mockResolvedValueOnce({ ...files[0], content: edited });
    await saveCurrent();
    expect(saveFile.mock.calls[0]).toEqual([files[0].id, { content: edited, environment: project.environment, base: "opened" }, helper]);
});

test("a late legacy draft cannot replace the text of the Git file opened meanwhile", async () => {
    await unmount(workbench);
    history.replaceState(null, "", "/app/");
    const stale = "theorem old_draft : True := trivial";
    localStorage.setItem("wb.draft", JSON.stringify({ fileId: "old", text: stale }));
    try {
        const late = Promise.withResolvers();
        getFile.mockReturnValueOnce(late.promise);
        loadExplorer.mockResolvedValue({ projects: [{ ...project, files }], files: [] });
        workbench = mount(Workbench, { target: document.body, props: { route: { name: "workbench", params: {} } } });
        await vi.waitFor(() => expect(getFile).toHaveBeenCalledWith("old"));
        shortcut(sourceEditor().element(), "p", { ctrlKey: true });
        const picker = page.getByRole("dialog", { name: "Open a project file" });
        await picker.getByRole("textbox").fill("Main");
        await picker.getByRole("option").getByRole("button").click();
        await expect.poll(editorText).toBe(main);
        late.resolve({ id: "old", name: "Old.lean", content: "", user_id: "tester" });
        await expect.element(page.getByText("loading…", { exact: true })).not.toBeInTheDocument();
        expect(editorText()).toBe(main);
        expect(page.getByRole("tab", { name: "Old.lean" }).elements()).toHaveLength(0);
    } finally {
        localStorage.removeItem("wb.draft");
    }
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

test.each(EXAMPLES)("File menu example $name opens its own tab and submits $tool", async ex => {
    const inputs = ex.tool === "verify_proof" ? [{ name: "formal_statement", type: "textarea", required: true }] : [];
    catalog.tools[ex.tool] = { inputs };
    const draft = helper + "\n-- work in progress";
    await sourceEditor().fill(draft);
    await fileAction(ex.title);
    const form = page.getByRole("form", { name: ex.tool + " arguments" });
    await expect.element(page.getByRole("tab", { name: ex.name, exact: true })).toHaveAttribute("aria-selected", "true");
    expect(editorText()).toBe(ex.content);
    expect(runTool).not.toHaveBeenCalled();
    const body = { content: ex.content, environment: project.environment };
    if (ex.tool === "verify_proof") {
        body.formal_statement = ex.formal_statement;
        await expect.element(form.getByRole("textbox", { name: /formal_statement/ })).toHaveValue(ex.formal_statement);
    }
    runTool.mockResolvedValue({ okay: true });
    await form.getByRole("button", { name: "Run " + ex.tool, exact: true }).click();
    await vi.waitFor(() => expect(runTool).toHaveBeenCalledOnce());
    expect(runTool.mock.calls[0].slice(0, 2)).toEqual([ex.tool, body]);
    await activateFile("Helper.lean");
    expect(editorText()).toBe(draft);
    expect(saveFile).not.toHaveBeenCalled();
});

test("declining a File menu example keeps the anonymous draft name, text and tool", async () => {
    await unmount(workbench);
    workbench = null;
    auth.session = null;
    history.replaceState(null, "", "/app/");
    const source = "theorem work_in_progress : True := by trivial";
    localStorage.setItem("wb.draft", JSON.stringify({ name: "Mine.lean", text: source }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    try {
        workbench = mount(Workbench, { target: document.body, props: { route: { name: "workbench", params: {} } } });
        await expect.element(page.getByTitle("Mine.lean", { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Tools", exact: true }).click();
        await page.getByRole("menuitem", { name: "Options for check" }).click();
        catalog.tools.verify_proof = { inputs: [{ name: "formal_statement", type: "textarea", required: true }] };
        const verifier = EXAMPLES.find(ex => ex.tool === "verify_proof");
        await fileAction(verifier.title);
        expect(confirm).toHaveBeenCalledOnce();
        await expect.element(page.getByTitle("Mine.lean", { exact: true })).toBeVisible();
        await expect.element(page.getByRole("form", { name: "check arguments" })).toBeVisible();
        expect(editorText()).toBe(source);
        confirm.mockReturnValue(true);
        await fileAction(verifier.title);
        await expect.element(page.getByTitle(verifier.name, { exact: true })).toBeVisible();
        expect(editorText()).toBe(verifier.content);
        await expect.element(page.getByRole("form", { name: "verify_proof arguments" })).toBeVisible();
        expect(runTool).not.toHaveBeenCalled();
    } finally {
        confirm.mockRestore();
        localStorage.removeItem("wb.draft");
    }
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
    const additional = form.getByRole("group", { name: /^documents/ });
    await expect.element(additional).toBeVisible();
    await expect.element(additional.getByLabelText("Document 1")).toHaveValue(docs[1]);
    await additional.getByLabelText("Document 1").fill("example : False := by sorry");
    await additional.getByRole("button", { name: "+ Add a document" }).click();
    await additional.getByLabelText("Document 2").fill(docs[1]);
    await additional.getByRole("button", { name: "Remove document 1", exact: true }).click();
    await expect.element(additional.getByLabelText("Document 2")).not.toBeInTheDocument();
    await expect.element(additional.getByLabelText("Document 1")).toHaveValue(docs[1]);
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

async function deleteExplorerFile(target) {
    const rows = files.map(f => ({ ...f, repo: { ...f.repo, head: "tree-head" } }));
    loadExplorer.mockResolvedValue({ projects: [{ ...project, repo: true, role: "owner", files: rows }], files: [] });
    prefs.explorer = true;
    await page.getByRole("button", { name: "Actions for " + target.name, exact: true }).click();
    await page.getByRole("menuitem", { name: "Delete…", exact: true }).click();
}

test("a cancelled or conflicting Explorer deletion keeps the open revision and draft", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    try {
        const draft = helper + "\n-- preserve this proof";
        await sourceEditor().fill(draft);
        await deleteExplorerFile(files[0]);
        expect(deleteFile).not.toHaveBeenCalled();
        deleteFile.mockRejectedValueOnce(new Error("The file changed since you opened it."));
        await deleteExplorerFile(files[0]);
        await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toBe("The file changed since you opened it."));
        expect(deleteFile).toHaveBeenCalledExactlyOnceWith(files[0].id, "opened");
        expect(editorText()).toBe(draft);
        await expect.element(page.getByRole("tab", { name: "Helper.lean", selected: true })).toBeVisible();
    } finally { confirm.mockRestore(); }
});

test("deletion uses the listed revision for a closed file and the open revision for a background tab", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
        await deleteExplorerFile(files[1]);
        expect(deleteFile).toHaveBeenCalledWith(files[1].id, "tree-head");
        await openSecondFile();
        const draft = main + "\n-- keep this active proof";
        await sourceEditor().fill(draft);
        await deleteExplorerFile(files[0]);
        expect(deleteFile).toHaveBeenLastCalledWith(files[0].id, "opened");
        await expect.element(page.getByRole("tab", { name: "Helper.lean" })).not.toBeInTheDocument();
        expect(editorText()).toBe(draft);
        await deleteExplorerFile(files[1]);
        await expect.element(page.getByRole("tab", { name: "Main.lean", exact: true })).not.toBeInTheDocument();
        expect(editorText()).not.toContain("-- keep this active proof");
        expect(loadDrafts()[files[1].id]).toBeUndefined();
    } finally { confirm.mockRestore(); }
});

test("Explorer analysis uses the chosen project's saved files and environment and leaves the draft open", async () => {
    const target = { id: "geometry", name: "Geometry", role: "editor", repo: true, environment: "geometry-core" };
    const saved = [asFile(target.id, "Angles.lean", "theorem angle : True := trivial", { head: "geometry-head" })];
    loadExplorer.mockResolvedValue({ projects: [{ ...target, files: saved }], files: [] });
    catalog.environments = [...catalog.environments, { name: target.environment }];
    prefs.explorer = true;
    const draft = helper + "\n-- unsaved work";
    await sourceEditor().fill(draft);

    const analyze = async () => {
        await page.getByRole("button", { name: "Actions for project Geometry", exact: true }).click();
        await page.getByRole("menuitem", { name: "Analyze", exact: true }).click();
    };
    projectFiles.mockImplementation(async id => id === target.id ? [] : files);
    await analyze();
    await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toBe("The project has no files."));
    expect(analyzeProject).not.toHaveBeenCalled();

    projectFiles.mockImplementation(async id => id === target.id ? saved : files);
    analyzeProject.mockRejectedValueOnce(new Error("Engine unavailable")).mockResolvedValueOnce({ id: "snap" });
    await analyze();
    await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toBe("Analysis failed: Engine unavailable"));
    const explorerReads = loadExplorer.mock.calls.length;
    await analyze();
    await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toBe("Geometry analysed"));
    expect(analyzeProject.mock.calls.map(call => call.slice(0, 3))).toEqual([
        [{ id: target.id }, saved, target.environment], [{ id: target.id }, saved, target.environment],
    ]);
    await vi.waitFor(() => expect(loadExplorer.mock.calls.length).toBeGreaterThan(explorerReads));
    expect(editorText()).toBe(draft);
    await expect.element(page.getByRole("tab", { name: "Helper.lean", selected: true })).toBeVisible();
});

test("Explorer adds the listed file revision to the chosen project and lets a failed add retry", async () => {
    const target = { id: "geometry", name: "Geometry", role: "owner", repo: true, files: [] };
    loadExplorer.mockResolvedValue({ projects: [{ ...project, name: "Algebra", role: "owner", repo: true, files }, target], files: [] });
    addSelectedFiles.mockRejectedValueOnce(new Error("The target already has this file")).mockResolvedValueOnce(undefined);
    prefs.explorer = true;
    const add = async () => {
        await page.getByRole("button", { name: "Actions for Helper.lean", exact: true }).click();
        await page.getByRole("menuitem", { name: "Geometry", exact: true }).click();
    };
    await add();
    await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toBe("The target already has this file"));
    await add();
    await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toBe("Added to Geometry"));
    expect(addSelectedFiles.mock.calls).toEqual([[target, [files[0]]], [target, [files[0]]]]);
    expect(editorText()).toBe(helper);
});

async function forkExplorerFile() {
    loadExplorer.mockResolvedValue({ projects: [{ ...project, repo: true, role: "owner", files }], files: [] });
    prefs.explorer = true;
    await page.getByRole("button", { name: "Actions for Helper.lean", exact: true }).click();
    await page.getByRole("menuitem", { name: "Fork (copy to my files)", exact: true }).click();
}

test("an Explorer fork copies the saved revision while a later tab keeps its draft and focus", async () => {
    const copy = { id: "personal-copy", user_id: "tester", name: "Helper.lean (copy)", content: helper };
    await sourceEditor().fill(helper + "\n-- unsaved helper edit");
    const writing = Promise.withResolvers();
    getFile.mockResolvedValueOnce(files[0]);
    forkFile.mockReturnValueOnce(writing.promise);
    await forkExplorerFile();
    await vi.waitFor(() => expect(forkFile).toHaveBeenCalledWith(files[0]));
    await openSecondFile();
    const draft = main + "\n-- newer tab";
    await sourceEditor().fill(draft);
    writing.resolve(copy);
    await expect.element(page.getByRole("tab", { name: copy.name, exact: true })).toHaveAttribute("aria-selected", "false");
    expect(editorText()).toBe(draft);
    await activateFile(copy.name);
    expect(editorText()).toBe(helper);
});

test("a failed Explorer fork keeps the source open and a successful retry selects the copy", async () => {
    const copy = { id: "second-copy", user_id: "tester", name: "Helper.lean (copy)", content: helper };
    getFile.mockRejectedValueOnce(new Error("read failed")).mockResolvedValue(files[0]);
    forkFile.mockRejectedValueOnce(new Error("copy failed")).mockResolvedValueOnce(copy);
    await forkExplorerFile();
    await vi.waitFor(() => expect(toasts.list.at(-1).message).toBe("read failed"));
    expect(forkFile).not.toHaveBeenCalled();
    await forkExplorerFile();
    await vi.waitFor(() => expect(toasts.list.at(-1).message).toBe("copy failed"));
    expect(editorText()).toBe(helper);
    await forkExplorerFile();
    await expect.element(page.getByRole("tab", { name: copy.name })).toHaveAttribute("aria-selected", "true");
    expect(editorText()).toBe(helper);
});

test.each(["guest", "account"])("forking the displayed file as a %s", async mode => {
    const original = await showSharedFile(mode);
    const copy = { ...original, id: "owned-copy", user_id: "tester", name: "Public.lean (copy)" };
    forkFile.mockResolvedValue(copy);
    await page.getByRole("button", { name: "Fork to my files" }).click();
    if (mode === "guest") {
        expect(forkFile).not.toHaveBeenCalled();
        expect(toasts.list.at(-1).message).toBe("Sign in to keep a copy.");
        expect(location.pathname).toBe("/app/files/line-link");
    } else {
        await vi.waitFor(() => expect(location.pathname).toBe("/app/files/owned-copy"));
        expect(forkFile).toHaveBeenCalledWith(original);
    }
});

test("leaving the workbench during the source read ends the pending Explorer fork", async () => {
    const reading = Promise.withResolvers();
    getFile.mockReturnValueOnce(reading.promise);
    await forkExplorerFile();
    await unmount(workbench); workbench = null;
    reading.resolve(files[0]);
    await reading.promise;
    expect(forkFile).not.toHaveBeenCalled();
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

async function openAskDraft(prompt) {
    await page.getByTitle("Ask Eureka about the declaration or lines at the cursor (⌘I)").click();
    const draft = page.getByRole("dialog", { name: "Ask Eureka" });
    await draft.getByRole("button", { name: "Draft here", exact: true }).click();
    await draft.getByRole("textbox").fill(prompt);
    return draft;
}

test.each(["success", "failure"])("an older Ask submission (%s) leaves a new draft and the active pane alone", async outcome => {
    const submitted = Promise.withResolvers();
    ask.mockReturnValueOnce(submitted.promise).mockResolvedValueOnce({ id: "new-request" });
    const first = await openAskDraft("Draft a first lemma");
    await first.getByRole("button", { name: /⌘↵/ }).click();
    expect(ask).toHaveBeenCalledOnce();
    await first.getByRole("button", { name: "Dismiss", exact: true }).click();

    const current = await openAskDraft("Draft a second lemma");
    if (outcome === "success") submitted.resolve({ id: "old-request" });
    else submitted.reject(new Error("The first request was refused"));
    await submitted.promise.catch(() => {});
    await tick();

    await expect.element(current.getByRole("textbox")).toHaveValue("Draft a second lemma");
    await expect.element(page.getByRole("tab", { name: "Eureka", exact: true })).toHaveAttribute("aria-selected", "false");
    expect(toasts.list.map(t => t.message)).not.toContain("The first request was refused");

    await current.getByRole("button", { name: /⌘↵/ }).click();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask).toHaveBeenLastCalledWith(project.id, expect.objectContaining({ workflow: "draft", prompt: "Draft a second lemma" }));
    await expect.element(current).not.toBeInTheDocument();
    await expect.element(page.getByRole("tab", { name: "Eureka", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("sending Ask Eureka from the keyboard does not also check Lean", async () => {
    ask.mockResolvedValue({ id: "requested" });
    const draft = await openAskDraft("Draft with the keyboard");
    expect(shortcut(draft.getByRole("textbox").element(), "Enter", { ctrlKey: true })).toBe(true);
    await expect.element(draft).not.toBeInTheDocument();
    expect(ask).toHaveBeenCalledOnce();
    expect(runTool).not.toHaveBeenCalled();
});

test("changing accounts closes an Ask draft and ignores its late reply", async () => {
    const submitted = Promise.withResolvers();
    ask.mockReturnValueOnce(submitted.promise);
    const draft = await openAskDraft("This belongs to the previous account");
    await draft.getByRole("button", { name: /⌘↵/ }).click();
    expect(ask).toHaveBeenCalledOnce();
    auth.session = { user: { id: "another-user" } };
    await tick();

    expect(draft.query()).toBeNull();
    submitted.resolve({ id: "old-request" });
    await submitted.promise;
    await tick();
    await expect.element(page.getByRole("tab", { name: "Eureka", exact: true })).toHaveAttribute("aria-selected", "false");
    expect(toasts.list.map(t => t.message)).not.toContainEqual(expect.stringMatching(/^Sent\./));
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

function shortcut(target, key, modifiers = {}) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers });
    target.dispatchEvent(event);
    return event.defaultPrevented;
}

test("switching files and leaving the workbench flushes each draft with its original Git revision", async () => {
    await openSecondFile();
    const draftMain = main + "\n-- edited before switching";
    await sourceEditor().fill(draftMain);
    await activateFile("Helper.lean");
    expect(loadDrafts()[files[1].id]).toMatchObject({ text: draftMain, base: "opened" });
    const draftHelper = helper + "\n-- edited before leaving";
    await sourceEditor().fill(draftHelper);
    await unmount(workbench); workbench = null;
    expect(loadDrafts()[files[0].id]).toMatchObject({ text: draftHelper, base: "opened" });
    expect(loadDrafts()[files[1].id].text).toBe(draftMain);
    expect(saveFile).not.toHaveBeenCalled();
});

test("file history keeps keyboard shortcuts inside the dialog and restores only to the selected source", async () => {
    await openSecondFile();
    await activateFile("Helper.lean");
    const previous = "theorem helper : True := True.intro";
    listVersions.mockResolvedValue([{ id: "old", created_at: "2026-01-01T00:00:00Z", content: previous }]);
    await fileAction("Version history…");
    const version = page.getByRole("dialog", { name: "Version history · Helper.lean" });
    await version.getByText(/B · latest/).click();
    const restore = version.getByRole("button", { name: "Restore into editor" });
    shortcut(restore.element(), "ArrowRight", { altKey: true });
    shortcut(restore.element(), "Enter", { ctrlKey: true });
    shortcut(restore.element(), "s", { ctrlKey: true });
    await tick();
    await expect.element(page.getByRole("tab", { name: "Helper.lean", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(runTool).not.toHaveBeenCalled(); expect(saveFile).not.toHaveBeenCalled();
    await restore.click();
    expect(editorText()).toBe(previous);
    await activateFile("Main.lean");
    expect(editorText()).toBe(main);
});

test("a collapsed Explorer can quick-open a shared file in either project and keep the selected project on returning", async () => {
    const shared = { id: "shared", name: "Shared.lean", user_id: "tester" };
    const twin = { id: "twin", name: "Twin", role: "owner", files: [shared] };
    loadExplorer.mockResolvedValue({ projects: [{ ...project, role: "owner", repo: true, files: [...files, shared] }, twin], files: [] });
    getFile.mockResolvedValue({ ...shared, content: "theorem shared : True := trivial" });
    await expect.element(sourceEditor()).toBeVisible();
    shortcut(sourceEditor().element(), "p", { ctrlKey: true });
    const picker = page.getByRole("dialog", { name: "Open a project file" });
    const query = picker.getByRole("textbox");
    await query.fill("Shared");
    const options = picker.getByRole("option");
    await expect.poll(() => options.elements().length).toBe(2);
    shortcut(query.element(), "ArrowDown"); await tick();
    await expect.element(options.nth(1)).toHaveAttribute("aria-selected", "true");
    shortcut(query.element(), "Enter");
    await expect.element(page.getByRole("tab", { name: "Shared.lean", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(new URL(location.href).searchParams.get("project")).toBe("twin");
    await activateFile("Helper.lean"); expect(new URL(location.href).searchParams.get("project")).toBe("algebra");
    await activateFile("Shared.lean"); expect(new URL(location.href).searchParams.get("project")).toBe("twin");
    shortcut(sourceEditor().element(), "p", { ctrlKey: true });
    await picker.getByRole("textbox").fill("Shared");
    await picker.getByRole("option").filter({ hasText: "Algebra" }).getByRole("button").click();
    expect(new URL(location.href).searchParams.get("project")).toBe("algebra");
    expect(page.getByRole("tab", { name: "Shared.lean", exact: true }).elements()).toHaveLength(1);
});

test("leaving a clean tab preserves a different draft written for that file in another workbench", async () => {
    await openSecondFile(); await activateFile("Helper.lean");
    const elsewhere = { text: helper + "\n-- other browser tab", savedAt: 1, base: "other-revision" };
    localStorage.setItem("wb.drafts", JSON.stringify({ [files[0].id]: elsewhere }));
    await activateFile("Main.lean");
    expect(loadDrafts()[files[0].id]).toEqual(elsewhere);
    const changed = main + "\n-- local change";
    await sourceEditor().fill(changed);
    await activateFile("Helper.lean");
    expect(loadDrafts()[files[1].id].text).toBe(changed);
    await activateFile("Main.lean"); await sourceEditor().fill(main);
    await activateFile("Helper.lean");
    expect(loadDrafts()[files[1].id]).toBeUndefined();
});

test("a dismissed quick search cannot replace the reopened index and search recovers from a read failure", async () => {
    const old = Promise.withResolvers();
    const other = asFile(project.id, "Exact.lean", "#check Nat", { head: "same", owner: "tester" });
    loadExplorer.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error("index offline"))
        .mockResolvedValueOnce({ projects: [{ ...project, files: [other] }], files: [] });
    const open = () => shortcut(window, "p", { ctrlKey: true });
    const picker = page.getByRole("dialog", { name: "Open a project file" });
    open(); await expect.element(picker.getByText("Loading files…")).toBeVisible();
    shortcut(picker.getByRole("textbox").element(), "Escape");
    open(); await expect.element(picker.getByRole("alert")).toHaveTextContent("index offline");
    shortcut(picker.getByRole("textbox").element(), "Escape");
    open(); await expect.element(picker.getByRole("option").getByText("Exact.lean", { exact: true })).toBeVisible();
    old.resolve({ projects: [], files: [files[1]] }); await old.promise; await tick();
    const input = picker.getByRole("textbox");
    await input.fill("absent");
    shortcut(input.element(), "ArrowDown"); shortcut(input.element(), "Enter");
    await expect.element(picker.getByText("No file matches.")).toBeVisible();
    await input.fill("exact"); shortcut(input.element(), "ArrowUp"); shortcut(input.element(), "Enter");
    await expect.element(page.getByRole("tab", { name: "Exact.lean", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(editorText()).toBe("#check Nat");
});

test("quick keyboard navigation wraps around, pins edited previews and preserves the contents of each editor", async () => {
    const extra = asFile(project.id, "Third.lean", "#check Bool", { owner: "tester", head: "same" });
    loadExplorer.mockResolvedValue({ projects: [{ ...project, repo: true, role: "owner", files: [...files, extra] }], files: [] });
    await expect.element(sourceEditor()).toBeVisible();
    shortcut(window, "b", { ctrlKey: true });
    const row = name => page.getByRole("treeitem", { name, exact: true }).getByRole("button", { name, exact: true });
    await row("Main.lean").click(); await row("Third.lean").click();
    expect(page.getByRole("tab", { name: "Main.lean", exact: true }).elements()).toHaveLength(0);
    const draft = "#check Bool\n-- pin this preview";
    await sourceEditor().fill(draft);
    await row("Main.lean").click();
    const tab = name => page.getByRole("tab", { name, exact: true });
    await expect.element(tab("Third.lean")).toBeVisible();
    const press = (key, mods) => shortcut(sourceEditor().element(), key, mods);
    press("ArrowRight", { altKey: true });
    await expect.element(tab("Helper.lean")).toHaveAttribute("aria-selected", "true");
    press("Tab", { ctrlKey: true, shiftKey: true });
    await expect.element(tab("Main.lean")).toHaveAttribute("aria-selected", "true");
    press("2", { altKey: true });
    await expect.element(tab("Third.lean")).toHaveAttribute("aria-selected", "true");
    expect(editorText()).toBe(draft);
    press("w", { ctrlKey: true });
    expect(loadDrafts()[extra.id]).toMatchObject({ text: draft, base: "same" });
    await expect.element(tab("Main.lean")).toHaveAttribute("aria-selected", "true");
});

test("a failed version read can be retried without changing the file or its unsaved draft", async () => {
    const draft = helper + "\n-- keep the editor";
    await sourceEditor().fill(draft);
    listVersions.mockRejectedValueOnce(new Error("Snapshot unavailable")).mockResolvedValueOnce([
        { id: "old", created_at: "2026-01-01T00:00:00Z", content: "old proof" },
    ]);
    await fileAction("Version history…");
    const dialog = page.getByRole("dialog", { name: "Version history · Helper.lean" });
    await expect.element(dialog.getByRole("alert")).toHaveTextContent("Snapshot unavailable");
    expect(dialog.getByText(/No versions yet/).elements()).toHaveLength(0);
    await dialog.getByRole("button", { name: "Retry" }).click();
    await dialog.getByText(/B · latest/).click();
    await expect.element(dialog.getByText("old proof", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();
    expect(editorText()).toBe(draft);
    expect(listVersions.mock.calls).toEqual([[files[0].id], [files[0].id]]);
});

test.each([false, true])("an explicit file selection survives a delayed initial project read (switch project = %s)", async switchProject => {
    await unmount(workbench);
    workbench = null;
    history.replaceState(null, "", "?project=algebra");
    prefs.explorer = true;
    const initial = Promise.withResolvers();
    projectFiles.mockReturnValueOnce(initial.promise);
    const algebra = { ...project, repo: true, role: "owner", files };
    const geometry = { ...algebra, id: "geometry", name: "Geometry",
        files: [asFile("geometry", "Plane.lean", "theorem plane : True := trivial", { owner: "tester", head: "geometry-head" })] };
    loadExplorer.mockResolvedValue({ projects: [algebra, geometry], files: [] });
    workbench = mount(Workbench, { target: document.body, props: { route: { name: "workbench", params: {} } } });
    const expectedProject = switchProject ? geometry : algebra;
    const expectedFile = switchProject ? geometry.files[0] : files[1];
    if (switchProject) await page.getByRole("treeitem", { name: geometry.name, exact: true }).getByRole("button").first().click();
    const chosen = page.getByRole("tab", { name: expectedFile.name, exact: true });
    const row = page.getByRole("treeitem", { name: expectedFile.name, exact: true });
    await row.getByRole("button", { name: expectedFile.name, exact: true }).click();
    await expect.element(chosen).toHaveAttribute("aria-selected", "true");
    initial.resolve(files);
    await new Promise(resolve => setTimeout(resolve, 0));
    await tick();
    expect(chosen.element().getAttribute("aria-selected")).toBe("true");
    expect(editorText()).toBe(expectedFile.content);
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await expect.element(page.getByRole("menuitem", { name: "Check all files of " + expectedProject.name })).toBeVisible();
});

const sourceScope = { path: "sources/paper.tex", start: 18, end: 42, quote: "A bound on x.", label: "Lemma 1" };
const reviewRequest = { id: "request", project_id: project.id, workflow: "formalize", status: "suggested",
    user_id: "tester", author_email: "reader@example.test", created_at: "2026-01-01T00:00:00Z",
    scope: { source: sourceScope }, result_commit: "candidate" };
const added = "namespace Paper\ntheorem bound : True := trivial\nend Paper";
async function openPassageReview() {
    listRequests.mockResolvedValue([reviewRequest]);
    suggestionOf.mockResolvedValue({ head: "opened", files: [
        { path: "Main.lean", before: main, after: main + "\n" + added },
        { path: "notes.md", before: "", after: "theorem paperNote : True := trivial" },
        { path: "Old.lean", before: helper, after: null },
    ] });
    await page.getByRole("tab", { name: "Eureka", exact: true }).click();
    await page.getByRole("button", { name: "Review the changes" }).click();
    return page.getByRole("region", { name: "Review", exact: true });
}

test("a passage records only declarations kept in that review when Git updates arrive before the acceptance reply", async () => {
    const review = await openPassageReview();
    const submitted = Promise.withResolvers();
    resolveRequest.mockReturnValueOnce(submitted.promise);
    await review.getByRole("button", { name: "Accept all" }).click();
    expect(resolveRequest.mock.calls[0][3].files["Old.lean"]).toBeNull();
    const changed = [{ path: "Main.lean", content: main + "\n" + added }, { path: "Helper.lean", content: helper + "\ntheorem unrelated : True := trivial" }];
    repoFiles.mockResolvedValue({ head: "published", files: changed });
    watchProject.mock.calls.at(-1)[1].onProject({ head: "published" });
    await vi.waitFor(() => expect(repoFiles.mock.calls.length).toBeGreaterThan(1));
    await tick();
    submitted.resolve({ head: "published", status: "accepted" });
    await vi.waitFor(() => expect(addLinks).toHaveBeenCalledOnce());
    expect(addLinks.mock.calls[0][0]).toEqual([{ project_id: project.id, request_id: "request", source_path: sourceScope.path,
        start_offset: 18, end_offset: 42, quote: sourceScope.quote, label: "Lemma 1", decl: "Paper.bound", path: "Main.lean" }]);
    await expect.element(review).not.toBeInTheDocument();
});

test("an old acceptance can finish while a newer review stays open", async () => {
    const review = await openPassageReview();
    const submitted = Promise.withResolvers();
    resolveRequest.mockReturnValueOnce(submitted.promise);
    await review.getByRole("button", { name: "Accept all" }).click();
    await review.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("button", { name: "Review the changes" }).click();
    await expect.element(review.getByRole("button", { name: "Accept all" })).toBeVisible();
    submitted.resolve({ head: "accepted", status: "accepted" });
    await vi.waitFor(() => expect(addLinks).toHaveBeenCalledOnce());
    await expect.element(review.getByRole("button", { name: "Accept all" })).toBeVisible();
});

test("an accepted review reports a failed link write without retrying the Git decision", async () => {
    const review = await openPassageReview();
    resolveRequest.mockResolvedValue({ head: "accepted", status: "accepted" });
    addLinks.mockRejectedValue(new Error("database offline"));
    await review.getByRole("button", { name: "Accept all" }).click();
    await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toContain("Could not save passage links: database offline"));
    expect(resolveRequest).toHaveBeenCalledOnce();
    expect(addLinks).toHaveBeenCalledOnce();
    await expect.element(review).not.toBeInTheDocument();
});

test("following a passage uses the qualified declaration in the file that actually opens", async () => {
    const source = { path: sourceScope.path, content: "\\begin{lemma}[Bound] A bound.\\end{lemma}" };
    const previous = "namespace Other\ntheorem bound : True := trivial\nend Other\n" + added;
    const current = "-- line added after the project snapshot\n\n" + previous;
    const link = { ...sourceScope, id: "linked", source_path: source.path, start_offset: 0, end_offset: source.content.length,
        decl: "Paper.bound", path: "Main.lean" };
    listLinks.mockResolvedValue([link, { ...link, id: "missing", decl: "Paper.missing" }, { ...link, id: "deleted", decl: "Paper.deleted", path: "Gone.lean" }]);
    repoFiles.mockResolvedValue({ head: "with-source", files: [source, { path: "Main.lean", content: previous }] });
    await page.getByRole("tab", { name: "Eureka", exact: true }).click();
    await vi.waitFor(() => expect(watchProject).toHaveBeenCalled());
    watchProject.mock.calls.at(-1)[1].onProject({ head: "with-source" });
    await page.getByRole("tab", { name: "Sources", exact: true }).click();
    getFile.mockResolvedValue({ ...files[1], content: current });
    await page.getByRole("button", { name: "Paper.bound", exact: true }).click();
    await expect.element(page.getByText("Ln 7, Col 1", { exact: true })).toBeVisible();
    expect(editorText()).toBe(current);
    await page.getByRole("button", { name: "Paper.missing", exact: true }).click();
    await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toContain("Paper.missing is no longer in Main.lean"));
    await page.getByRole("button", { name: "Paper.deleted", exact: true }).click();
    await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toContain("Gone.lean is no longer in the project"));
});

test("switching projects during an acceptance saves the passage links in the original project", async () => {
    const oldReview = await openPassageReview();
    const submitted = Promise.withResolvers();
    resolveRequest.mockReturnValueOnce(submitted.promise);
    await oldReview.getByRole("button", { name: "Accept all" }).click();
    const geometry = { id: "geometry", name: "Geometry", repo: true, role: "owner",
        files: [asFile("geometry", "Plane.lean", "theorem plane : True := trivial", { owner: "tester", head: "other" })] };
    loadExplorer.mockResolvedValue({ projects: [{ ...project, repo: true, role: "owner", files }, geometry], files: [] });
    prefs.explorer = true;
    const folder = page.getByRole("treeitem", { name: "Geometry", exact: true });
    await expect.element(folder).toBeVisible();
    if (folder.element().getAttribute("aria-expanded") === "false") await folder.getByRole("button").first().click();
    await page.getByRole("treeitem", { name: "Plane.lean", exact: true }).getByRole("button", { name: "Plane.lean", exact: true }).click();
    await expect.element(oldReview).not.toBeInTheDocument();
    const selected = page.getByRole("tab", { name: "Plane.lean", selected: true });
    await expect.element(selected).toBeVisible();
    submitted.resolve({ status: "accepted", head: "algebra-commit" });
    await vi.waitFor(() => expect(addLinks).toHaveBeenCalledOnce());
    expect(addLinks.mock.lastCall[0].map(l => [l.project_id, l.decl])).toEqual([[project.id, "Paper.bound"]]);
    await expect.element(selected).toBeVisible();
});

test("turning down a suggestion leaves its passage unlinked", async () => {
    const review = await openPassageReview();
    resolveRequest.mockResolvedValue({ status: "rejected" });
    await review.getByRole("button", { name: "Turn down", exact: true }).click();
    await expect.element(review).not.toBeInTheDocument();
    expect(resolveRequest).toHaveBeenCalledWith(project.id, reviewRequest.id, "reject");
    expect(addLinks).not.toHaveBeenCalled();
});
