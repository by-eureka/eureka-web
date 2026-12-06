import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import Prove from "../src/app/routes/Prove.svelte";
import { auth, catalog, handoff, prefs, toasts } from "../src/app/lib/stores.svelte.js";
import { listJobs, cancelJob } from "../src/app/data/jobs.js";
import { getProverStatus, watchProverStatus, getModelKey, getServiceSpend, getProverAccess, requestProverAccess } from "../src/app/data/prover.js";
import { db } from "../src/lib/supabase.js";
import { listProjects, projectFiles } from "../src/app/data/projects.js";
import { runTool } from "../src/lib/engine.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: { from: vi.fn(), channel: vi.fn(), removeChannel: vi.fn() } }));
vi.mock(import("../src/app/data/jobs.js"), async original => ({ ...await original(), listJobs: vi.fn(), cancelJob: vi.fn() }));
vi.mock(import("../src/app/data/prover.js"), async original => ({ ...await original(), getProverStatus: vi.fn(),
    watchProverStatus: vi.fn(), getProverAccess: vi.fn(), requestProverAccess: vi.fn(), getServiceSpend: vi.fn(), getModelKey: vi.fn() }));
vi.mock(import("../src/app/data/projects.js"), () => ({ listProjects: vi.fn(), projectFiles: vi.fn() }));
vi.mock(import("../src/lib/engine.js"), async original => ({ ...await original(), runTool: vi.fn() }));

const source = "theorem first: True := by sorry";
const editor = () => page.getByRole("textbox", { name: "Lean source" });
const names = () => page.getByPlaceholder("my_result");
const button = name => page.getByRole("button", { name, exact: true });
const insert = vi.fn();
let component;

beforeEach(() => {
    vi.resetAllMocks();
    handoff.request = null; toasts.list = []; auth.session = { user: { id: "reader" } };
    catalog.environments = [{ name: "lean-4.35.0" }]; catalog.full = catalog.environments;
    catalog.tools = {}; prefs.environment = "lean-4.35.0";
    getModelKey.mockResolvedValue(null); getServiceSpend.mockResolvedValue(0);
    getProverAccess.mockResolvedValue("approved"); getProverStatus.mockResolvedValue(null);
    watchProverStatus.mockReturnValue(vi.fn()); listJobs.mockResolvedValue([]);
    db.channel.mockReturnValue({ on() { return this; }, subscribe() { return this; } });
    db.from.mockImplementation(table => { expect(table).toBe("jobs"); return { insert }; });
    insert.mockResolvedValue({ error: null });
});
afterEach(async () => {
    if (component) await unmount(component);
    component = null; document.body.replaceChildren(); vi.restoreAllMocks();
});
async function show(search = "") {
    component = mount(Prove, { target: document.body, props: { route: { name: "prove", params: {}, search } } });
    await page.getByText("Start a free-standing job", { exact: true }).click();
}

test("validates a submission, resolves theorems from the edited file and retries a refused insert", async () => {
    await show();
    await button("Prove with Eureka").click();
    await expect.element(page.getByRole("alert").getByText("Name at least one theorem.")).toBeVisible();
    expect(insert).not.toHaveBeenCalled();
    await editor().fill(source);
    await expect.element(names()).toHaveValue("first");
    insert.mockResolvedValueOnce({ error: { code: "42501" } });
    await button("Prove with Eureka").click();
    await expect.element(page.getByText(/Submissions aren't open/)).toBeVisible();
    await expect.element(names()).toHaveValue("first");
    await button("Prove with Eureka").click();
    await expect.element(page.getByText(/Queued\. You can leave/)).toBeVisible();
    expect(insert).toHaveBeenCalledTimes(2);
    expect(insert.mock.calls.map(([row]) => row)).toEqual(Array(2).fill({ workflow: "autoprove", lean: source, theorems: ["first"] }));
});

test.each(["edit", "manual selection"])("slow Lean detection preserves a subsequent %s", async change => {
    const response = Promise.withResolvers();
    runTool.mockReturnValue(response.promise);
    await show(); await editor().fill(source);
    await button("Detect with Lean").click();
    expect(runTool).toHaveBeenCalledWith("extract_decls", { content: source, environment: "lean-4.35.0", dependencies_only: true });
    const expected = change === "edit" ? "second" : "chosen";
    if (change === "edit") await editor().fill("theorem second : True := by sorry");
    else await names().fill(expected);
    response.resolve({ documents: { first: { kind: "theorem", is_sorry: true } } });
    await tick();
    await expect.element(button("Detect with Lean")).toBeVisible();
    await expect.element(names()).toHaveValue(expected);
});

test("a drafted paper queues the arXiv source and the three dependent modules in order", async () => {
    await show(); await button("Draft statements").click();
    await button("an arXiv paper").click();
    await page.getByRole("textbox", { name: "arXiv identifier" }).fill("2401.01234");
    await page.getByRole("textbox", { name: "What to formalize" }).fill("State the main result");
    await button("Split into modules").click();
    await button("Draft in Lean").click();
    await expect.element(page.getByText(/Queued\. You can leave/)).toBeVisible();
    const [payload] = insert.mock.calls[0];
    expect(payload).toMatchObject({ workflow: "draft", theorems: [], spec: { paper: { arxiv: "2401.01234" }, prompt: "State the main result" } });
    expect(payload.spec.files.map(file => file.path)).toEqual(["Paper/Definitions.lean", "Paper/Lemmas.lean", "Paper/Main.lean"]);
    expect(payload.spec.files[2].content).toContain("import Paper.Lemmas");
});

test("an account can request approval and sees the submit control disabled while waiting", async () => {
    getProverAccess.mockResolvedValue(null); requestProverAccess.mockResolvedValue("requested");
    await show();
    await expect.element(button("Prove with Eureka")).toBeDisabled();
    await page.getByRole("textbox", { name: "Who you are and what for" }).fill("Testing a theorem");
    await button("Ask for access").click();
    await expect.element(page.getByRole("heading", { name: "Your request is with us" })).toBeVisible();
    expect(requestProverAccess).toHaveBeenCalledWith("Testing a theorem");
    expect(insert).not.toHaveBeenCalled();
});

test("preview accepts a valid form without writing a job", async () => {
    await show("?preview"); await button("Load an example").click(); await button("Prove with Eureka").click();
    await expect.element(page.getByText("Preview mode: nothing was sent.")).toBeVisible();
    expect(insert).not.toHaveBeenCalled(); expect(getProverAccess).not.toHaveBeenCalled();
});

test("one pending submission cannot duplicate a job or erase the next draft", async () => {
    const response = Promise.withResolvers();
    insert.mockReturnValueOnce(response.promise);
    await show(); await editor().fill(source);
    await button("Prove with Eureka").click();
    await expect.element(button("Submitting…")).toBeDisabled();
    button("Submitting…").element().form.requestSubmit();
    await editor().fill("theorem next : True := by sorry");
    response.resolve({ error: null });
    await expect.element(page.getByText("Job queued. Your newer edits are still in the form.")).toBeVisible();
    expect(insert).toHaveBeenCalledTimes(1);
    await expect.element(names()).toHaveValue("next");
    await button("Prove with Eureka").click();
    expect(insert.mock.calls[1][0]).toMatchObject({ theorems: ["next"], lean: "theorem next : True := by sorry" });
});

test("cancellation targets the selected run, and declining confirmation leaves it queued", async () => {
    listJobs.mockResolvedValue([{ id: "queued", created_at: new Date().toISOString(), status: "queued", workflow: "autoprove", lean: source, theorems: ["first"] }]);
    cancelJob.mockResolvedValue("2026-01-01T00:01:00Z");
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    await show(); await button("Stop").click();
    expect(cancelJob).not.toHaveBeenCalled();
    await button("Stop").click();
    expect(confirm).toHaveBeenCalledWith("Remove this job from the queue?");
    expect(cancelJob).toHaveBeenCalledWith("queued");
    await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toBe("Stop requested."));
});

test("the job list reloads a result that finished while its owner was confirming Stop", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const job = { id: "race", theorems: ["first"], workflow: "autoprove", created_at: new Date().toISOString(), lean: source };
    listJobs.mockResolvedValue([{ ...job, status: "running" }]);
    cancelJob.mockResolvedValue(null);
    await show();
    await expect.element(button("Stop")).toBeVisible();
    listJobs.mockResolvedValue([{ ...job, status: "verified", proof: source.replace("sorry", "trivial") }]);
    await button("Stop").click();
    await expect.element(page.getByText("Proved", { exact: true })).toBeVisible();
    expect(toasts.list).toHaveLength(0);
});

test("opening model settings before the account read finishes preserves the saved gateway and budget", async () => {
    const lookup = Promise.withResolvers();
    getModelKey.mockReturnValue(lookup.promise);
    const original = location.href;
    try {
        history.replaceState(null, "", location.pathname + "?model");
        component = mount(Prove, { target: document.body, props: { route: { name: "prove", params: {}, search: "?model" } } });
        await expect.poll(() => getModelKey.mock.calls.length).toBeGreaterThan(0);
        expect(document.querySelector("#model-gateway")).toBeNull();
        lookup.resolve({ user_id: "reader", gateway: "custom", base_url: "https://fixture.example/v1", model: "proof-v2",
            spend_limit_usd: 23, use_when: "offline", key_hint: "1234", checked_at: new Date().toISOString() });
        await expect.element(page.getByLabelText("Gateway", { exact: true })).toHaveValue("custom");
        await expect.element(page.getByLabelText(/Gateway address/)).toHaveValue("https://fixture.example/v1");
        await expect.element(page.getByLabelText(/^Spend limit/)).toHaveValue(23);
        await expect.element(page.getByLabelText(/^API key/)).toHaveValue("");
        await expect.element(button("Save changes")).toBeVisible();
    } finally {
        history.replaceState(null, "", original);
    }
});

test("an unavailable account lookup allows a retry before a model setting can be written", async () => {
    getModelKey.mockRejectedValueOnce(new Error("account lookup unavailable")).mockResolvedValue(null);
    const original = location.href;
    try {
        history.replaceState(null, "", location.pathname + "?model");
        component = mount(Prove, { target: document.body, props: { route: { name: "prove", params: {}, search: "?model" } } });
        await expect.element(button("Retry model settings")).toBeVisible();
        expect(document.querySelector("#model-gateway")).toBeNull();
        await button("Retry model settings").click();
        await expect.element(button("Save")).toBeVisible();
        expect(insert).not.toHaveBeenCalled();
    } finally {
        history.replaceState(null, "", original);
    }
});

const gitProject = { id: "git", name: "Proof collection", repo_ready: true, engine_project_files: [] };
const savedProject = { id: "saved", name: "Saved examples", repo_ready: false, engine_project_files: [{ file_id: "one" }] };

test("opens a Git-only project and submits the original import paths and source", async () => {
    const rows = [{ name: "Main.lean", content: "import algebra.Helper\n" + source }, { name: "algebra/Helper.lean", content: "def helper := 1" }];
    listProjects.mockResolvedValue([gitProject, savedProject]);
    projectFiles.mockResolvedValue(rows);
    await show(); await button("From a project").click();
    await page.getByRole("button", { name: /Proof collection/ }).click();
    await expect.element(page.getByRole("tab", { name: "algebra/Helper.lean" })).toBeVisible();
    await expect.element(names()).toHaveValue("first");
    await button("Prove with Eureka").click();
    expect(insert.mock.calls[0][0]).toEqual({ workflow: "autoprove", lean: rows[0].content, theorems: ["first"],
        spec: { files: rows.map(r => ({ path: r.name, content: r.content })) } });
});

test("a project read preserves intervening edits and blocks submission of the previous draft while loading", async () => {
    const pending = Promise.withResolvers();
    listProjects.mockResolvedValue([savedProject]);
    projectFiles.mockReturnValueOnce(pending.promise).mockResolvedValueOnce([{ name: "Example.lean", content: source }]);
    await show(); await editor().fill(source);
    await button("From a project").click();
    await page.getByRole("button", { name: /Saved examples/ }).click();
    await expect.element(button("Prove with Eureka")).toBeDisabled();
    button("Prove with Eureka").element().form.requestSubmit();
    await editor().fill("theorem revised : True := by sorry");
    pending.resolve([{ name: "Example.lean", content: source }]);
    await expect.element(button("Prove with Eureka")).toBeEnabled();
    await expect.element(names()).toHaveValue("revised");
    expect(insert).not.toHaveBeenCalled();
    await button("From a project").click();
    await page.getByRole("button", { name: /Saved examples/ }).click();
    await expect.element(names()).toHaveValue("first");
    await button("Prove with Eureka").click();
    expect(insert.mock.calls[0][0]).toEqual({ workflow: "autoprove", lean: source, theorems: ["first"] });
});

test("a failed list can be retried and an empty or unavailable project preserves the draft", async () => {
    listProjects.mockRejectedValueOnce(new Error("catalog offline")).mockResolvedValue([savedProject]);
    projectFiles.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("project unavailable"));
    await show(); await editor().fill(source); await button("From a project").click();
    await expect.element(page.getByText("catalog offline", { exact: true })).toBeVisible();
    await button("From a project").click();
    for (const message of ["That project has no files.", "project unavailable"]) {
        await button("From a project").click();
        await page.getByRole("button", { name: /Saved examples/ }).click();
        await vi.waitFor(() => expect(toasts.list.some(t => t.message === message)).toBe(true));
        await expect.element(names()).toHaveValue("first");
    }
});

function chooseFiles(selector, ...files) {
    const input = document.querySelector(selector);
    const selection = new DataTransfer();
    for (const file of files) selection.items.add(file);
    input.files = selection.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
}

test("uploading files merges into the draft and keeps each module name in the queued project", async () => {
    await show();
    const upload = (...files) => chooseFiles('input[accept=".lean"]', ...files);
    const helper = new File(["def helper := 1"], "helper.lean");
    upload();
    upload(new File([source], "initial.lean"));
    await expect.element(names()).toHaveValue("first");
    upload(helper);
    await expect.element(page.getByRole("tab", { name: "helper.lean" })).toBeVisible();
    upload(new File(["def helper := 2"], "helper.lean"));
    await page.getByRole("tab", { name: "helper.lean" }).click();
    await vi.waitFor(() => expect(editor().element().textContent).toBe("def helper := 2"));
    await button("+ Add a file").click();
    await button("+ Add a file").click();
    await expect.element(page.getByLabelText("Path", { exact: true })).toHaveValue("Lemmas2.lean");
    await button("Remove this file").click(); await button("Remove this file").click();
    await button("Prove with Eureka").click();
    expect(insert.mock.calls[0][0].spec.files).toEqual([{ path: "Main.lean", content: source }, { path: "helper.lean", content: "def helper := 2" }]);
});

test("an uploaded paper keeps its name and Unicode text through submission and refuses an oversized replacement", async () => {
    await show(); await button("Draft statements").click(); await button("paste or upload text").click();
    const upload = (...files) => chooseFiles('input[accept^=".tex"]', ...files);
    upload();
    upload(new File(["ignored"], "draft.PDF"));
    expect(toasts.list.at(-1).message).toContain("A PDF cannot be read");
    const paper = "Theorem. ∀ α, “𝒜” is an example.";
    upload(new File([paper], "lemma.tex"));
    const input = page.getByRole("textbox", { name: "Text of the paper" });
    await expect.element(input).toHaveValue(paper);
    upload(new File(["x".repeat(1_500_001)], "large.txt"));
    await vi.waitFor(() => expect(toasts.list.at(-1).message).toContain("over"));
    await expect.element(input).toHaveValue(paper);
    await button("Draft in Lean").click();
    expect(insert.mock.calls[0][0].spec.paper).toEqual({ text: paper, name: "lemma.tex" });
});

test("Lean detection selects matching declarations and resets that selection when the workflow changes", async () => {
    const proved = "theorem proved : True := trivial";
    await show(); await editor().fill(source + "\n" + proved);
    runTool.mockResolvedValueOnce({ documents: { "Demo.first": { kind: "lemma", is_sorry: true },
        proved: { kind: "theorem", is_sorry: false }, data: { kind: "definition", is_sorry: true } } });
    await button("Detect with Lean").click();
    await expect.element(names()).toHaveValue("Demo.first");
    await button("Refactor").click();
    await expect.element(names()).toHaveValue("first, proved");
    runTool.mockResolvedValueOnce({ documents: {} });
    await button("Detect with Lean").click();
    await expect.element(names()).toHaveValue("");
    expect(toasts.list.at(-1).message).toContain("no theorem");
    runTool.mockResolvedValueOnce({ user_error: "invalid environment" });
    await button("Detect with Lean").click();
    await vi.waitFor(() => expect(toasts.list.at(-1).message).toContain("invalid environment"));
    runTool.mockRejectedValueOnce(new Error("worker unavailable"));
    await button("Detect with Lean").click();
    await vi.waitFor(() => expect(toasts.list.at(-1).message).toBe("worker unavailable"));
});

test("resubmitting a one-module job keeps its path, prompt and arXiv source", async () => {
    const spec = { files: [{ path: "algebra/Claim.lean", content: source }], prompt: "Extract the lemmas", paper: { arxiv: "2401.01234" } };
    listJobs.mockResolvedValue([{ id: "prior", created_at: new Date().toISOString(), workflow: "draft", status: "reported", theorems: [], lean: source, spec }]);
    await show(); await button("Edit and submit again").click();
    await expect.element(page.getByRole("tab", { name: "algebra/Claim.lean" })).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "arXiv identifier" })).toHaveValue("2401.01234");
    await button("Draft in Lean").click();
    expect(insert.mock.calls[0][0]).toMatchObject({ workflow: "draft", spec });
});

test("an expanded job separates the submitted modules, agent output and reported token usage", async () => {
    const proof = "theorem first : True := by trivial";
    const helper = { path: "Helper.lean", content: "#check Nat" };
    listJobs.mockResolvedValue([{ id: "prior", created_at: new Date().toISOString(), workflow: "autoprove", status: "verified", theorems: ["first"],
        lean: source, proof, spec: { files: [{ path: "Main.lean", content: source }, helper], prompt: "Prove it" },
        result_files: [{ path: "Main.lean", content: proof }, helper], log: "kernel passed", report: "Proof completed.",
        usage: { attempts: [{ label: "agent-1", status: "verified", turns: 2, usage: { input_tokens: 41, output_tokens: 7 } }], pricing: "estimated" } }]);
    await show(); await button("Show 2 files").click();
    const job = page.getByRole("listitem").filter({ has: button("Edit and submit again") });
    const shown = job.getByRole("textbox", { name: "Lean source" });
    await expect.element(shown).toBeVisible();
    expect(shown.element().textContent).toBe(proof);
    await job.getByRole("button", { name: "Helper.lean", exact: true }).click();
    await vi.waitFor(() => expect(shown.element().textContent).toBe(helper.content));
    await job.getByText("Tokens per agent (1)").click();
    await expect.element(job.getByRole("cell", { name: "41", exact: true })).toBeVisible();
    await job.getByText("Run log", { exact: true }).click();
    await expect.element(job.getByText("kernel passed", { exact: true })).toBeVisible();
    await job.getByText("What you sent", { exact: true }).click();
    await expect.element(job.getByText(source, { exact: true })).toBeVisible();
    await job.getByRole("button", { name: "Refactor", exact: true }).click();
    await expect.element(button("Refactor the proof")).toBeVisible();
    await job.getByRole("button", { name: "Golf", exact: true }).click();
    await button("Golf the proof").click();
    expect(insert.mock.calls[0][0]).toMatchObject({ workflow: "golf", theorems: ["first"], spec: { files: [{ path: "Main.lean", content: proof }, helper] } });
});

test("a reviewed draft uses the proposed result as the next proof challenge", async () => {
    listJobs.mockResolvedValue([{ id: "draft", created_at: new Date().toISOString(), workflow: "draft", status: "reported", theorems: [], lean: "import Mathlib",
        result_files: [{ path: "Proofs/Solution.lean", content: source }] }]);
    await show(); await button("Prove this draft").click();
    await expect.element(names()).toHaveValue("first");
    await button("Prove with Eureka").click();
    expect(insert.mock.calls[0][0]).toEqual({ workflow: "autoprove", theorems: ["first"], lean: source });
});

test("the workbench opens the result module selected in a multi-file proof and copies its exact contents", async () => {
    const files = [{ path: "Main.lean", content: source }, { path: "helper.lean", content: "def helper := 2\n" }];
    listJobs.mockResolvedValue([{ id: "project", created_at: new Date().toISOString(), status: "verified", workflow: "autoprove",
        lean: source, theorems: ["first"], result_files: files }]);
    const copied = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const url = location.href;
    try {
        await show(); await button("Show 2 files").click(); await button("helper.lean").click();
        await button("Copy").click();
        expect(copied).toHaveBeenCalledExactlyOnceWith(files[1].content);
        await button("Open in workbench").click();
        expect(handoff.request).toEqual({ tool: "check", body: { content: files[1].content, environment: prefs.environment } });
    } finally { history.replaceState(null, "", url); }
});

test("verification hands the original statement and the returned proof to the workbench", async () => {
    const proof = source.replace("sorry", "trivial");
    listJobs.mockResolvedValue([{ id: "single", created_at: new Date().toISOString(), status: "verified", workflow: "autoprove", lean: source, proof, theorems: ["first"] }]);
    const url = location.href;
    try {
        await show(); await button("Verify").click();
        expect(handoff.request).toEqual({ tool: "verify_proof", body: { formal_statement: source, content: proof, environment: prefs.environment }, autorun: true });
    } finally { history.replaceState(null, "", url); }
});

test("a workbench handoff opens the form and resolves its theorem names against Lean", async () => {
    runTool.mockResolvedValue({ documents: { "Demo.first": { kind: "theorem", is_sorry: true } } });
    handoff.request = { tool: "prove", body: { content: source } };
    component = mount(Prove, { target: document.body, props: { route: { name: "prove" } } });
    await expect.element(names()).toHaveValue("Demo.first");
    expect(handoff.request).toBeNull();
    expect(runTool).toHaveBeenCalledExactlyOnceWith("extract_decls", { content: source, environment: prefs.environment, dependencies_only: true });
});

test("signed-out and denied accounts see the appropriate access state without submitting jobs", async () => {
    auth.session = undefined;
    component = mount(Prove, { target: document.body, props: { route: { name: "prove" } } });
    await tick();
    expect(button("Prove with Eureka").elements()).toHaveLength(0);
    auth.session = null;
    await expect.element(page.getByRole("heading", { name: "Proving needs an account" })).toBeVisible();
    await expect.element(page.getByRole("link", { name: /Sign in with TACC/ })).toBeVisible();
    expect(listJobs).not.toHaveBeenCalled();
    getProverAccess.mockResolvedValue("denied"); listJobs.mockRejectedValue(new Error("jobs offline"));
    auth.session = { user: { id: "reader" } };
    await expect.element(page.getByRole("heading", { name: "This account is not approved for the prover" })).toBeVisible();
    await expect.element(page.getByRole("alert").getByText("jobs offline", { exact: true })).toBeVisible();
    expect(insert).not.toHaveBeenCalled();
});

test("a running job keeps its progress and stop control when cancellation fails", async () => {
    listJobs.mockResolvedValue([{ id: "running", created_at: new Date().toISOString(), started_at: new Date().toISOString(), status: "running",
        workflow: "autoprove", lean: source, theorems: ["first"], progress: { turns: 2, tools: { lean_check: 3 } } }]);
    cancelJob.mockRejectedValue(new Error("cancel unavailable"));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await show();
    await expect.element(page.getByTitle("What the agent is doing")).toBeVisible();
    expect(page.getByTitle("What the agent is doing").element().innerText).toContain("3 lean_check");
    await button("Stop").click();
    await vi.waitFor(() => expect(toasts.list.at(-1).message).toBe("cancel unavailable"));
    await expect.element(button("Stop")).toBeVisible();
});

test("the settings panel polls an unchecked model and reflects the worker validation", async () => {
    const setting = { user_id: "reader", gateway: "custom", base_url: "https://fixture.example/v1", model: "proof-v2", checked_at: null };
    getModelKey.mockResolvedValue(setting);
    await show(); await button("Your model").click();
    await expect.element(page.getByRole("heading", { name: "Your model" })).toBeVisible();
    const count = getModelKey.mock.calls.length;
    getModelKey.mockResolvedValue({ ...setting, checked_at: new Date().toISOString() });
    await vi.waitFor(() => expect(getModelKey.mock.calls.length).toBeGreaterThan(count), { timeout: 7500 });
    await button("Close").click();
    expect(page.getByRole("heading", { name: "Your model" }).elements()).toHaveLength(0);
}, 10000);

test("reopening the picker shares the pending list and the last selected project supplies the draft", async () => {
    const listing = Promise.withResolvers(), slow = Promise.withResolvers();
    listProjects.mockReturnValueOnce(listing.promise);
    projectFiles.mockReturnValueOnce(slow.promise).mockResolvedValueOnce([
        { name: "My notes.lean", content: source }, { name: "My_notes.lean", content: "#check Nat" },
    ]);
    await show(); await button("From a project").click(); await button("From a project").click(); await button("From a project").click();
    listing.resolve([savedProject, gitProject]);
    await page.getByRole("button", { name: /Saved examples/ }).click();
    await button("From a project").click();
    await page.getByRole("button", { name: /Proof collection/ }).click();
    await expect.element(page.getByRole("tab", { name: "My_notes_.lean" })).toBeVisible();
    slow.resolve([{ name: "Other.lean", content: "theorem wrong : True := by sorry" }]);
    await tick();
    expect(listProjects).toHaveBeenCalledTimes(1);
    await expect.element(names()).toHaveValue("first");
    await expect.element(page.getByRole("tab", { name: "My_notes.lean", exact: true })).toBeVisible();
});

test("formalization examples retain the instructions when switching from an arXiv paper to a standalone prompt", async () => {
    await show(); await button("Draft statements").click(); await button("Load an example").click();
    const prompt = page.getByRole("textbox", { name: "What to formalize" }).element().value;
    expect(prompt.trim().length).toBeGreaterThan(0);
    await button("an arXiv paper").click();
    await page.getByRole("textbox", { name: "arXiv identifier" }).fill("2401.01234");
    await page.getByRole("paragraph").filter({ hasText: "Papers are long" }).getByRole("button", { name: "Autoformalize a text" }).click();
    await button("none").click();
    await button("Autoformalize").click();
    expect(insert.mock.calls[0][0]).toMatchObject({ workflow: "autoformalize", spec: { prompt } });
    expect(insert.mock.calls[0][0].spec.paper).toBeUndefined();
});

test("an empty project list links to Projects and a manual target can return to the detected names", async () => {
    listProjects.mockResolvedValue([{ ...savedProject, engine_project_files: [] }]);
    await show(); await button("From a project").click();
    const empty = page.getByText(/No saved project with files/);
    await expect.element(empty.getByRole("link", { name: "Projects" })).toHaveAttribute("href", "/app/projects");
    await button("From a project").click(); await editor().fill(source); await names().fill("manual");
    await button("Use the 1 found in the file").click();
    await expect.element(names()).toHaveValue("first");
});

test("an access-service error can be retried and a stopping project run keeps its project link", async () => {
    getProverAccess.mockResolvedValue(null);
    requestProverAccess.mockRejectedValueOnce(new Error("access service unavailable")).mockResolvedValueOnce("requested");
    listJobs.mockResolvedValue([{ id: "queued", status: "queued", created_at: new Date().toISOString(),
        project_id: "p", cancel_requested_at: new Date().toISOString(), lean: source, theorems: ["first"] }]);
    await show(); await button("Ask for access").click();
    await expect.element(page.getByText("access service unavailable", { exact: true })).toBeVisible();
    await button("Ask for access").click();
    await expect.element(page.getByRole("heading", { name: "Your request is with us" })).toBeVisible();
    const entry = page.getByRole("listitem").filter({ has: button("first") });
    await expect.element(entry.getByRole("link", { name: "in a project" })).toHaveAttribute("href", "/app/?project=p");
    await expect.element(entry.getByText("stopping…", { exact: true })).toBeVisible();
    expect(entry.getByRole("button", { name: "Stop" }).elements()).toHaveLength(0);
    await entry.getByRole("button", { name: "first", exact: true }).click();
    await expect.element(entry.getByText("What you sent")).toBeVisible();
});
