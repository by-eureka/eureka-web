import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import Workbench from "../src/app/routes/Workbench.svelte";
import { auth, catalog, prefs, sessionRuns, toasts } from "../src/app/lib/stores.svelte.js";
import { createProjectFile, getProject, projectFiles, latestSnapshot } from "../src/app/data/projects.js";
import { listVersions, loadDrafts, saveFile } from "../src/app/data/files.js";
import { listMembers } from "../src/app/data/collab.js";
import { repoFiles, asFile } from "../src/app/data/repo.js";
import { runTool } from "../src/lib/engine.js";

vi.mock(import("../src/app/data/projects.js"), async original => ({
    ...await original(), createProjectFile: vi.fn(), getProject: vi.fn(), projectFiles: vi.fn(), latestSnapshot: vi.fn(),
}));
vi.mock(import("../src/app/data/files.js"), async original => ({ ...await original(), saveFile: vi.fn(), listVersions: vi.fn() }));
vi.mock(import("../src/app/data/collab.js"), async original => ({ ...await original(), listMembers: vi.fn() }));
vi.mock(import("../src/app/data/repo.js"), async original => ({ ...await original(), repoFiles: vi.fn() }));
vi.mock(import("../src/lib/engine.js"), async original => ({ ...await original(), runTool: vi.fn() }));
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
    catalog.tools = { check: { inputs: [] }, extract_proof_states: { inputs: [] } };
    catalog.environments = [{ name: project.environment }];
    catalog.full = catalog.environments;
    sessionRuns.list = [];
    toasts.list = [];
    getProject.mockResolvedValue(project);
    projectFiles.mockResolvedValue(files);
    latestSnapshot.mockResolvedValue(null);
    listMembers.mockResolvedValue([]);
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
const activateFile = name => page.getByRole("tab", { name, exact: true }).getByRole("button", { name, exact: true }).click();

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
