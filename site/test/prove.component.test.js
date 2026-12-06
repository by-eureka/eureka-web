import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import Prove from "../src/app/routes/Prove.svelte";
import { auth, catalog, handoff, prefs, toasts } from "../src/app/lib/stores.svelte.js";
import { listJobs, cancelJob } from "../src/app/data/jobs.js";
import { getProverStatus, watchProverStatus, getModelKey, getServiceSpend, getProverAccess, requestProverAccess } from "../src/app/data/prover.js";
import { db } from "../src/lib/supabase.js";
import { runTool } from "../src/lib/engine.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: { from: vi.fn(), channel: vi.fn(), removeChannel: vi.fn() } }));
vi.mock(import("../src/app/data/jobs.js"), async original => ({ ...await original(), listJobs: vi.fn(), cancelJob: vi.fn() }));
vi.mock(import("../src/app/data/prover.js"), async original => ({ ...await original(), getProverStatus: vi.fn(),
    watchProverStatus: vi.fn(), getProverAccess: vi.fn(), requestProverAccess: vi.fn(), getServiceSpend: vi.fn(), getModelKey: vi.fn() }));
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
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    await show(); await button("Stop").click();
    expect(cancelJob).not.toHaveBeenCalled();
    await button("Stop").click();
    expect(confirm).toHaveBeenCalledWith("Remove this job from the queue?");
    expect(cancelJob).toHaveBeenCalledWith("queued");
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
