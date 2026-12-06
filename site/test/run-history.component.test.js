import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import { fromStore, writable } from "svelte/store";
import RunDetail from "../src/app/routes/RunDetail.svelte";
import Runs from "../src/app/routes/Runs.svelte";
import { auth, catalog, handoff, toasts } from "../src/app/lib/stores.svelte.js";
import { db } from "../src/lib/supabase.js";
import { getRun, deleteRuns, listRuns, subscribeRuns, runFacets, clearRuns, matchingRun, allRuns } from "../src/app/data/runs.js";
import { download } from "../src/app/lib/format.js";
import { navigate } from "../src/app/lib/router.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: { from: vi.fn() } }));
vi.mock(import("../src/app/data/runs.js"), async original => ({
    ...await original(), getRun: vi.fn(), deleteRuns: vi.fn(), clearRuns: vi.fn(), listRuns: vi.fn(),
    subscribeRuns: vi.fn(), runFacets: vi.fn(), matchingRun: vi.fn(), allRuns: vi.fn(),
}));
vi.mock(import("../src/app/lib/format.js"), async original => ({ ...await original(), download: vi.fn() }));
vi.mock(import("../src/app/lib/router.js"), async original => ({ ...await original(), navigate: vi.fn() }));

const row = (id, fields = {}) => ({ id, tool: id, status: "ok", okay: true, created_at: "2026-01-01T00:00:00Z",
    source: "web", request: { content: "#check True" }, response: { okay: true }, ...fields });
const heading = name => page.getByRole("heading", { name, exact: true });
let component;

function showDetail(id) {
    const route = writable({ params: { id } });
    const state = fromStore(route);
    component = mount(RunDetail, { target: document.body, props: { get route() { return state.current; } } });
    return next => route.set({ params: { id: next } });
}
function showList() { component = mount(Runs, { target: document.body }); }

beforeEach(() => {
    vi.resetAllMocks();
    auth.session = { user: { id: "reader" } };
    catalog.full = []; catalog.environments = [];
    handoff.request = null; toasts.list = [];
    getRun.mockImplementation(async id => row(id));
    runFacets.mockResolvedValue({ tools: ["check", "verify"], environments: [] });
    db.from.mockReturnValue({ select: () => Promise.resolve({ data: [] }) });
    subscribeRuns.mockReturnValue(vi.fn());
});
afterEach(async () => {
    if (component) await unmount(component);
    component = null;
    document.body.replaceChildren();
    vi.restoreAllMocks();
});

test("a late run response cannot replace the route or workbench handoff", async () => {
    const old = Promise.withResolvers();
    getRun.mockImplementation(id => id === "old" ? old.promise : Promise.resolve(row(id, {
        environment: null, request: { content: "#check Nat", environment: "original" },
    })));
    const go = showDetail("old");
    await tick();
    go("new");
    await expect.element(heading("new")).toBeVisible();
    old.resolve(row("old")); await old.promise; await tick();
    await expect.element(heading("new")).toBeVisible();
    await page.getByRole("button", { name: "Re-run" }).click();
    expect(handoff.request).toEqual({ tool: "new", body: { content: "#check Nat", environment: "original" }, autorun: true });
    expect(navigate).toHaveBeenCalledWith("/app/");
});

test("changing account or run retires a pending key label and deletion reply", async () => {
    const key = Promise.withResolvers(), deletion = Promise.withResolvers();
    getRun.mockImplementation(async id => row(id, { source: "api_key", key_id: id === "old" ? "old-key" : null }));
    db.from.mockReturnValue({ select: () => ({ eq: () => ({ maybeSingle: () => key.promise }) }) });
    const go = showDetail("old");
    await expect.element(heading("old")).toBeVisible();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    deleteRuns.mockReturnValue(deletion.promise);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    expect(deleteRuns).toHaveBeenCalledWith(["old"]);
    go("current");
    await expect.element(heading("current")).toBeVisible();
    key.resolve({ data: { label: "Old key label" } }); deletion.resolve();
    await Promise.all([key.promise, deletion.promise]); await tick();
    expect(navigate).not.toHaveBeenCalled();
    expect(page.getByText("Old key label").elements()).toHaveLength(0);
    auth.session = null;
    await expect.element(page.getByText("Sign in to see your runs", { exact: true })).toBeVisible();
});

test("a missing run clears old errors and raw request state when a new run opens", async () => {
    getRun.mockRejectedValueOnce(new Error("temporarily unavailable")).mockResolvedValueOnce(null);
    const go = showDetail("unavailable");
    await expect.element(page.getByText("temporarily unavailable")).toBeVisible();
    go("missing");
    await expect.element(page.getByText("It may have been deleted, or it belongs to another account.")).toBeVisible();
    go("first");
    await page.getByRole("button", { name: "Show raw request JSON" }).click();
    go("second");
    await expect.element(heading("second")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Show raw request JSON" })).toBeVisible();
    await page.getByRole("button", { name: "Open in workbench" }).click();
    expect(handoff.request.tool).toBe("second");
});

test("a delayed filter response cannot replace a newer result or restore the previous account's rows", async () => {
    const check = Promise.withResolvers();
    listRuns.mockImplementation(async f => f.tool === "check" ? check.promise : [row(f.tool || auth.session.user.id)]);
    showList();
    await expect.element(page.getByRole("cell", { name: "reader", exact: true })).toBeVisible();
    const select = page.getByRole("combobox", { name: "Tool", exact: true });
    await select.selectOptions("check"); await select.selectOptions("verify");
    await expect.element(page.getByRole("cell", { name: "verify", exact: true })).toBeVisible();
    check.resolve([row("old check")]); await check.promise; await tick();
    expect(page.getByRole("cell", { name: "old check" }).elements()).toHaveLength(0);
    const unwatch = subscribeRuns.mock.results[0].value;
    auth.session = { user: { id: "second-reader" } };
    await expect.element(page.getByRole("cell", { name: "second-reader" })).toBeVisible();
    expect(unwatch).toHaveBeenCalledTimes(1);
    expect(subscribeRuns.mock.lastCall[0]).toBe("second-reader");
});

test("a late delete removes the originally confirmed selection", async () => {
    const deletion = Promise.withResolvers();
    listRuns.mockResolvedValue([row("first"), row("second")]);
    deleteRuns.mockReturnValue(deletion.promise);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    showList();
    const table = page.getByRole("table");
    const boxes = table.getByRole("checkbox", { name: "Select run" });
    await boxes.first().click();
    await page.getByRole("button", { name: "Delete 1", exact: true }).click();
    await boxes.first().click(); await boxes.last().click();
    deletion.resolve(); await deletion.promise; await tick();
    await expect.element(table.getByRole("cell", { name: "second" })).toBeVisible();
    expect(table.getByRole("cell", { name: "first" }).elements()).toHaveLength(0);
    expect(deleteRuns).toHaveBeenCalledWith(["first"]);
    expect(boxes.first().element().checked).toBe(true);
    listRuns.mockResolvedValue([]);
    await page.getByRole("button", { name: "Clear history" }).click();
    expect(clearRuns).toHaveBeenCalledWith("reader");
    await expect.element(page.getByText("No runs yet", { exact: true })).toBeVisible();
});

test("live inserts survive the first read and follow the current database filters", async () => {
    const pending = Promise.withResolvers();
    listRuns.mockReturnValueOnce(pending.promise).mockResolvedValue([]);
    showList();
    await tick();
    const insert = subscribeRuns.mock.lastCall[1];
    await insert(row("live"));
    pending.resolve([row("live"), row("stored")]);
    const table = page.getByRole("table");
    await expect.element(table.getByRole("cell", { name: "stored" })).toBeVisible();
    expect(table.getByRole("row").elements()).toHaveLength(3);
    await page.getByRole("combobox", { name: "Tool", exact: true }).selectOptions("verify");
    await expect.element(page.getByText("No runs match these filters")).toBeVisible();
    matchingRun.mockResolvedValueOnce(null).mockResolvedValueOnce(row("included"));
    await insert(row("ignored")); await insert(row("included"));
    await expect.element(table.getByRole("cell", { name: "included" })).toBeVisible();
    expect(matchingRun.mock.lastCall[1].tool).toBe("verify");
    expect(table.getByRole("cell", { name: "ignored" }).elements()).toHaveLength(0);
});

test("verification details show the saved statement and options, and confirm a deletion before returning", async () => {
    getRun.mockResolvedValue(row("verify_proof", { request: { formal_statement: "theorem t : True := by sorry",
        documents: ["-- first", "-- second"], limit: 20 }, truncated: true }));
    showDetail("proof");
    await expect.element(page.getByText("formal_statement", { exact: true })).toBeVisible();
    await expect.element(page.getByText("other arguments", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/cut down to fit/)).toBeVisible();
    const button = page.getByRole("button", { name: "Delete", exact: true });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await button.click(); expect(deleteRuns).not.toHaveBeenCalled();
    confirm.mockReturnValue(true); deleteRuns.mockRejectedValueOnce(new Error("refused"));
    await button.click();
    expect(toasts.list.at(-1).message).toBe("refused");
    await button.click();
    expect(toasts.list.at(-1).message).toBe("Deleted");
    expect(navigate).toHaveBeenCalledWith("/app/runs");
});

test("an incomplete Engine request can be opened for editing before the next verification", async () => {
    getRun.mockResolvedValue(row("cut", { truncated: true, request: { content: "example… [28 more characters]" } }));
    showDetail("cut");
    await expect.element(page.getByRole("button", { name: "Re-run", exact: true })).toBeDisabled();
    await expect.element(page.getByText(/restore the missing input/)).toBeVisible();
    await page.getByRole("button", { name: "Open in workbench" }).click();
    expect(handoff.request.body.content).toBe("example… [28 more characters]");
    expect(handoff.request.autorun).toBeUndefined();
});

test("a signed-out session opens no queries and a failed first history read can recover via search", async () => {
    auth.session = undefined;
    showList(); await tick();
    expect(listRuns).not.toHaveBeenCalled();
    auth.session = null;
    await expect.element(page.getByText("Your runs live with your account")).toBeVisible();
    listRuns.mockRejectedValueOnce(new Error("gateway offline")).mockResolvedValue([row("retried")]);
    auth.session = { user: { id: "reader" } };
    await expect.element(page.getByRole("alert")).toHaveTextContent("gateway offline");
    await page.getByRole("searchbox", { name: "Search request content" }).fill("Nat");
    await expect.element(page.getByRole("cell", { name: "retried" })).toBeVisible();
    expect(listRuns.mock.lastCall[0].q).toBe("Nat");
    matchingRun.mockRejectedValueOnce(new Error("filter unavailable"));
    await subscribeRuns.mock.lastCall[1](row("new"));
    await expect.element(page.getByRole("alert")).toHaveTextContent("filter unavailable");
});

test("keyboard, bulk actions and exports use the visible runs and account key labels", async () => {
    const records = [row("first", { source: "admin" }), row("second", { source: "api_key", key_id: "k" }),
        row("third", { source: "api_key", key_id: "unnamed" }), row("last", { source: "api_key", key_id: "gone" })];
    listRuns.mockResolvedValue(records); allRuns.mockResolvedValue(records);
    db.from.mockReturnValue({ select: async () => ({ data: [{ id: "k", label: "Lab" }, { id: "unnamed", key_prefix: "prefix" }] }) });
    showList();
    const table = page.getByRole("table");
    for (const label of ["admin", "Lab", "prefix…", "key"])
        await expect.element(table.getByRole("cell", { name: label, exact: true })).toBeVisible();
    const key = async value => { window.dispatchEvent(new KeyboardEvent("keydown", { key: value })); await tick(); };
    await key("j"); await key("ArrowDown"); await key("k"); await key("x"); await key("Enter");
    expect(navigate).toHaveBeenCalledWith("/app/runs/first");
    await expect.element(page.getByRole("button", { name: "Delete 1", exact: true })).toBeVisible();
    await table.getByRole("checkbox", { name: "Select all" }).click();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    deleteRuns.mockRejectedValueOnce(new Error("delete failed"));
    await page.getByRole("button", { name: "Delete 4", exact: true }).click();
    expect(toasts.list.at(-1).message).toBe("delete failed");
    clearRuns.mockRejectedValueOnce(new Error("clear failed"));
    await page.getByRole("button", { name: "Clear history" }).click();
    expect(toasts.list.at(-1).message).toBe("clear failed");
    expect(confirm).toHaveBeenCalledTimes(2);
    await page.getByRole("button", { name: "Export CSV" }).click();
    const [, csv, type] = download.mock.lastCall;
    expect(type).toBe("text/csv"); expect(csv).toContain('"Lab"'); expect(csv.split("\n")).toHaveLength(5);
    await page.getByRole("button", { name: "Export JSON" }).click();
    expect(JSON.parse(download.mock.lastCall[1])).toEqual(records);
    allRuns.mockRejectedValueOnce(new Error("could not export"));
    await page.getByRole("button", { name: "Export JSON" }).click();
    expect(toasts.list.at(-1).message).toBe("could not export");
});
