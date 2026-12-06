import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import { fromStore, writable } from "svelte/store";
import ProjectHistory from "../src/app/components/ProjectHistory.svelte";
import { toast } from "../src/app/lib/stores.svelte.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: { auth: { getSession: async () => ({ data: {} }) } } }));
vi.mock(import("../src/app/lib/stores.svelte.js"), () => ({ toast: vi.fn() }));

const item = (commit, subject = commit, paths = ["Main.lean"]) => ({
    commit, subject, author: "Ada", email: "ada@example.test", date: "2026-01-02T12:00:00Z",
    files: paths.map(path => ({ path, status: "M" })),
});
const old = item("old", "First proof");
const current = item("tip", "Accept Eureka [checked by Lean]", ["Main.lean", "A.lean", "B.lean", "C.lean"]);
current.email = "eureka@by-eureka.org";
const history = (head, commits) => ({ head, commits });
const request = { log: vi.fn(), diff: vi.fn(), restore: vi.fn() };
let component, onshow, onmoved;
function open(initial = {}) {
    const props = writable({ project: { id: "one" }, path: "Main.lean", head: "tip", canWrite: true, ...initial });
    const state = fromStore(props);
    component = mount(ProjectHistory, { target: document.body, props: {
        get project() { return state.current.project; }, get path() { return state.current.path; },
        get head() { return state.current.head; }, get canWrite() { return state.current.canWrite; }, onshow, onmoved,
    } });
    return changes => props.update(previous => ({ ...previous, ...changes }));
}
const row = text => page.getByRole("listitem").filter({ hasText: text });
const change = text => row(text).getByRole("button", { name: "See what changed" });
const restore = text => row(text).getByRole("button", { name: "Restore this version" });
beforeEach(() => {
    vi.resetAllMocks(); onshow = vi.fn(); onmoved = vi.fn();
    request.log.mockResolvedValue(history("tip", [current, old]));
    vi.stubGlobal("fetch", async (url, options) => {
        const { pathname, searchParams } = new URL(url, location.origin);
        const [, , project, action] = pathname.split("/");
        const response = await request[action](project, options.body ? JSON.parse(options.body) : Object.fromEntries(searchParams));
        return response instanceof Response ? response : Response.json(response);
    });
});
afterEach(async () => {
    if (component) await unmount(component);
    component = null; document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

test("the latest filtered commit can be older than the project head and can be restored", async () => {
    vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    request.log.mockImplementation(async (_pid, query) => history("tip", query.path ? [old] : [current, old]));
    request.restore.mockResolvedValue({ changed: true, head: "restored" });
    open();
    await expect.element(row("Accept Eureka").getByText("checked by Lean")).toBeVisible();
    const summary = row("Accept Eureka").element().textContent.replace(/\s+/g, " ");
    expect(summary).toContain("Eureka ·");
    expect(summary).toContain("Main.lean, A.lean, B.lean…");
    expect(restore("Accept Eureka").query()).toBeNull();
    await page.getByRole("checkbox").click();
    await expect.poll(() => request.log.mock.calls.at(-1)).toEqual(["one", { path: "Main.lean", limit: "150" }]);
    await expect.element(restore("First proof")).toBeVisible();
    expect(row("First proof").getByText("now", { exact: true }).query()).toBeNull();
    await restore("First proof").click(); expect(request.restore).not.toHaveBeenCalled();
    await restore("First proof").click();
    await expect.poll(() => onmoved.mock.calls).toEqual([["restored"]]);
    expect(request.restore.mock.calls).toEqual([["one", { base: "tip", commit: "old" }]]);
});

test("a newer file filter wins even if the earlier read finishes last", async () => {
    const slow = Promise.withResolvers();
    request.log.mockImplementation(async (_pid, { path }) => path === "Main.lean" ? slow.promise
        : history("tip", path ? [item("helper", "Proof of helper")] : [current, old]));
    const update = open();
    await expect.element(row("First proof")).toBeVisible();
    expect(request.log).toHaveBeenCalledTimes(1);
    await page.getByRole("checkbox").click();
    await vi.waitFor(() => expect(request.log).toHaveBeenCalledWith("one", { path: "Main.lean", limit: "150" }));
    update({ path: "Helper.lean" });
    await expect.element(row("Proof of helper")).toBeVisible();
    slow.resolve(history("stale", [old])); await slow.promise; await tick();
    await expect.element(row("Proof of helper")).toBeVisible();
    expect(row("First proof").query()).toBeNull();
});

test("a later comparison wins and only text files reach the reader", async () => {
    const slow = Promise.withResolvers();
    const text = { path: "Proof.lean", before: "", after: "example : True := trivial" };
    request.diff.mockReturnValueOnce(slow.promise).mockResolvedValue({ files: [text, { path: "paper.pdf", binary: true }] });
    open({ canWrite: false });
    await change("First proof").click(); await change("Accept Eureka").click();
    await vi.waitFor(() => expect(onshow).toHaveBeenCalledOnce());
    expect(onshow).toHaveBeenCalledWith({ title: current.subject, files: [text] });
    slow.resolve({ files: [] }); await new Promise(resolve => setTimeout(resolve, 0));
    expect(onshow).toHaveBeenCalledTimes(1);
    expect(request.diff.mock.calls).toEqual([["one", { to: "old", parent: "1" }], ["one", { to: "tip", parent: "1" }]]);
    expect(page.getByRole("button", { name: "Restore this version" }).query()).toBeNull();
});

test("changes to an earlier project cannot move the current project or reopen its old diff", async () => {
    const diff = Promise.withResolvers(), restored = Promise.withResolvers(), next = Promise.withResolvers();
    request.log.mockImplementation(async id => id === "one" ? history("tip", [current, old]) : next.promise);
    request.diff.mockReturnValue(diff.promise); request.restore.mockReturnValue(restored.promise);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const update = open();
    await change("First proof").click(); await restore("First proof").click();
    await vi.waitFor(() => expect(request.restore).toHaveBeenCalledOnce());
    update({ project: { id: "two" }, head: "tip-two" }); await tick();
    expect(row("First proof").query()).toBeNull();
    next.resolve(history("tip-two", [item("tip-two", "Second project")]));
    await expect.element(row("Second project")).toBeVisible();
    restored.resolve({ changed: true, head: "restored" }); diff.resolve({ files: [] });
    await Promise.all([restored.promise, diff.promise]); await tick();
    expect(onmoved).not.toHaveBeenCalled(); expect(onshow).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
});

test("a rejected restore reloads the history and a retry uses its new head", async () => {
    const later = item("new", "Saved by another writer");
    request.restore.mockResolvedValueOnce(Response.json({ error: "The project changed" }, { status: 409 }))
        .mockResolvedValueOnce({ head: "new", changed: false });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    open(); await expect.element(row("First proof")).toBeVisible();
    request.log.mockResolvedValue(history("new", [later, current, old]));
    await restore("First proof").click();
    await expect.element(row("Saved by another writer")).toBeVisible();
    expect(toast).toHaveBeenCalledWith("The project changed", { tone: "rose" });
    expect(onmoved).not.toHaveBeenCalled();
    await restore("First proof").click();
    await vi.waitFor(() => expect(onmoved).toHaveBeenCalledWith("new"));
    expect(request.restore.mock.calls.map(([, body]) => body.base)).toEqual(["tip", "new"]);
    expect(toast).toHaveBeenCalledWith("The project is already at that version.", { tone: "emerald" });
});

test("history read failures can be retried and an earlier failure leaves the new project intact", async () => {
    const previous = Promise.withResolvers();
    request.log.mockRejectedValueOnce(new Error("History is offline"))
        .mockReturnValueOnce(previous.promise).mockResolvedValueOnce(history(null, []));
    const update = open();
    await expect.element(page.getByRole("alert")).toBeVisible();
    expect(page.getByRole("alert").element().textContent).toContain("History is offline");
    await page.getByRole("button", { name: "Retry history" }).click();
    update({ project: { id: "two" }, path: null, head: null });
    await expect.element(page.getByText("No history yet.")).toBeVisible();
    previous.reject(new Error("old failure")); await new Promise(resolve => setTimeout(resolve, 0));
    expect(page.getByRole("alert").query()).toBeNull();
    expect(toast).not.toHaveBeenCalled();
});

test("an older service can show history while the editor supplies the project revision for a filtered restore", async () => {
    request.log.mockImplementation(async (_id, { path }) => ({ commits: path ? [old] : [current, old] }));
    open({ head: "tip" });
    await expect.element(row("Accept Eureka").getByText("now")).toBeVisible();
    await page.getByRole("checkbox").click();
    await expect.element(restore("First proof")).toBeVisible();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    request.restore.mockRejectedValueOnce(new Error("Unable to write"));
    await restore("First proof").click();
    await expect.poll(() => toast.mock.calls.at(-1)?.[0]).toBe("Unable to write");
    expect(request.restore).toHaveBeenCalledWith("one", { commit: "old", base: "tip" });
    expect(onmoved).not.toHaveBeenCalled();
});

test("a pending restore is submitted once and its reply can arrive after closing Versions", async () => {
    const pending = Promise.withResolvers();
    request.diff.mockRejectedValueOnce(new Error("Comparison unavailable"));
    request.restore.mockReturnValue(pending.promise);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    open();
    await change("First proof").click();
    await expect.poll(() => toast.mock.calls.at(-1)?.[0]).toBe("Comparison unavailable");
    await restore("First proof").click();
    await expect.element(restore("First proof")).toBeDisabled();
    await unmount(component); component = null;
    pending.reject(new Error("late restore response")); await new Promise(resolve => setTimeout(resolve, 0));
    expect(request.restore).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls.map(([message]) => message)).toEqual(["Comparison unavailable"]);
    expect(onmoved).not.toHaveBeenCalled();
});
