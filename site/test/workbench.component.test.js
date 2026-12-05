import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import Workbench from "../src/app/routes/Workbench.svelte";
import { auth, catalog, prefs, sessionRuns, toasts } from "../src/app/lib/stores.svelte.js";
import { getProject, projectFiles, latestSnapshot } from "../src/app/data/projects.js";
import { listMembers } from "../src/app/data/collab.js";
import { repoFiles, asFile } from "../src/app/data/repo.js";
import { runTool } from "../src/lib/engine.js";

vi.mock(import("../src/app/data/projects.js"), async original => ({
    ...await original(), getProject: vi.fn(), projectFiles: vi.fn(), latestSnapshot: vi.fn(),
}));
vi.mock(import("../src/app/data/collab.js"), async original => ({ ...await original(), listMembers: vi.fn() }));
vi.mock(import("../src/app/data/repo.js"), async original => ({ ...await original(), repoFiles: vi.fn() }));
vi.mock(import("../src/lib/engine.js"), async original => ({ ...await original(), runTool: vi.fn() }));
vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));

const project = { id: "algebra", name: "Algebra", user_id: "tester", repo_ready: true, environment: "lean-core" };
const helper = "theorem helper : True := by trivial";
const main = "import Helper\n\ntheorem target : True := helper";
const files = [asFile(project.id, "Helper.lean", helper, { owner: "tester" }),
    asFile(project.id, "Main.lean", main, { owner: "tester" })];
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
