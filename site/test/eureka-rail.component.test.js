import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import { fromStore, writable } from "svelte/store";
import EurekaRail from "../src/app/components/EurekaRail.svelte";
import { ask, jobProgress, listRequests, repoLog, repoRestore, resolveRequest, watchProject } from "../src/app/data/repo.js";
import { updateProject } from "../src/app/data/projects.js";
import { auth, toast } from "../src/app/lib/stores.svelte.js";

vi.mock(import("../src/app/data/repo.js"), () => ({
    ask: vi.fn(), jobProgress: vi.fn(), listRequests: vi.fn(), repoLog: vi.fn(), repoRestore: vi.fn(), resolveRequest: vi.fn(), watchProject: vi.fn(),
}));
vi.mock(import("../src/app/data/projects.js"), () => ({ updateProject: vi.fn() }));
vi.mock(import("../src/app/lib/stores.svelte.js"), () => ({ auth: { session: null }, toast: vi.fn() }));

const button = name => page.getByRole("button", { name, exact: true });
const request = (id, fields = {}) => ({ id, workflow: "autoprove", status: "suggested", scope: { kind: "declaration", name: "Demo.claim" },
    prompt: id, verified: true, result_commit: "candidate", author_email: "reader@example.test", user_id: "reader", created_at: "2026-01-01T00:00:00Z", ...fields });
const moved = vi.fn(), review = vi.fn(), compose = vi.fn(), unsubscribe = vi.fn();
let component, project, events, poll;
async function show(canWrite = true) {
    project = writable({ id: "one", auto_accept: false });
    const state = fromStore(project);
    component = mount(EurekaRail, { target: document.body, props: {
        get project() { return state.current; }, canWrite, onask: compose, onreview: review, onmoved: moved,
    } });
    await tick();
}
beforeEach(() => {
    vi.resetAllMocks();
    auth.session = { user: { id: "reader" } };
    localStorage.removeItem("eureka.rail.note");
    listRequests.mockResolvedValue([]);
    watchProject.mockImplementation((_id, handlers) => { events = handlers; return unsubscribe; });
    const setInterval = window.setInterval.bind(window);
    vi.spyOn(window, "setInterval").mockImplementation((callback, delay, ...args) => {
        if (delay === 5000) { poll = callback; return 0; }
        return setInterval(callback, delay, ...args);
    });
});
afterEach(async () => { if (component) await unmount(component); component = null; document.body.replaceChildren(); vi.restoreAllMocks(); });

test("a delayed initial list cannot replace a newer verdict or another project's thread", async () => {
    const initial = Promise.withResolvers(), beforeSwitch = Promise.withResolvers();
    listRequests.mockReturnValueOnce(initial.promise).mockResolvedValueOnce([request("finished")]).mockReturnValueOnce(beforeSwitch.promise)
        .mockResolvedValue([request("other project", { status: "reported", report: "Only a report", result_commit: null })]);
    await show();
    events.onRequest();
    await expect.element(page.getByText("finished", { exact: true })).toBeVisible();
    initial.resolve([request("older queued job", { status: "queued" })]);
    await tick();
    expect(component.count()).toBe(1);
    expect(page.getByText("older queued job").query()).toBeNull();
    const previous = events;
    previous.onRequest();
    project.set({ id: "two" }); await tick();
    await expect.element(page.getByText("other project", { exact: true })).toBeVisible();
    beforeSwitch.resolve([request("previous project")]); await tick();
    expect(page.getByText("previous project").query()).toBeNull();
    previous.onProject({ head: "obsolete" }); events.onProject({ head: "current" });
    expect(moved.mock.calls).toEqual([["current"]]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(listRequests.mock.calls.at(-1)[0]).toBe("two");
});

test("a running job shows its live progress and reaches Stopped even if Realtime misses the worker update", async () => {
    const running = request("running proof", { status: "running", job_id: "job", scope: { kind: "selection", path: "Main.lean", from_line: 4, to_line: 6 } });
    listRequests.mockResolvedValue([running]);
    jobProgress.mockResolvedValue({ agents: [{ status: "running", phase: "verifying", turns: 3, since: new Date(Date.now() - 90000).toISOString() },
        { status: "running" }], last_text: "Checking the candidate" });
    await show();
    await expect.element(page.getByText("Checking the candidate")).toBeVisible();
    await expect.element(page.getByText(/Turn 3: verifying with Lean.*1 helper at work/)).toBeVisible();
    expect(page.getByRole("link", { name: "Full trace" }).element().getAttribute("href")).toContain("job");
    await expect.element(page.getByText("Main.lean · lines 4–6")).toBeVisible();
    const ack = Promise.withResolvers();
    resolveRequest.mockReturnValueOnce(ack.promise);
    await button("Stop").click();
    expect(resolveRequest.mock.calls).toEqual([["one", "running proof", "cancel"]]);
    expect(button("Stop").query()?.disabled ?? true).toBe(true);
    ack.resolve({ status: "running" });
    await expect.element(page.getByText(/Stopping: saving/)).toBeVisible();
    listRequests.mockResolvedValue([ { ...running, status: "cancelled" } ]);
    await poll();
    await expect.element(page.getByText("Stopped", { exact: true })).toBeVisible();
    expect(page.getByText(/Stopping: saving/).query()).toBeNull();
    await expect.element(page.getByRole("textbox", { name: "Reply to this thread" })).toBeVisible();
});

test("replies use the root thread and latest scope, retain failed drafts and submit once while pending", async () => {
    const root = request("original", { status: "accepted", accepted_commit: "accepted" });
    const child = request("follow-up", { scope: { kind: "declaration", name: "Demo.followup" }, workflow: "golf", parent_id: root.id,
        created_at: "2026-01-02T00:00:00Z", prompt: "Second question" });
    listRequests.mockResolvedValue([child, root]);
    const pending = Promise.withResolvers();
    ask.mockReturnValueOnce(pending.promise).mockResolvedValue({ id: "next" });
    await show();
    const entry = page.getByRole("textbox", { name: "Reply to this thread" });
    await entry.fill("  Use the helper  ");
    await button("Send").click();
    const form = entry.element().form;
    form.requestSubmit(); await tick();
    expect(ask.mock.calls).toEqual([["one", { workflow: "golf", prompt: "Use the helper", parent_id: "original", scope: child.scope, theorems: ["Demo.followup"] }]]);
    pending.reject(new Error("queue unavailable"));
    await expect.poll(() => toast.mock.calls.at(-1)?.[0]).toBe("queue unavailable");
    await expect.element(entry).toHaveValue("  Use the helper  ");
    listRequests.mockResolvedValue([request("next", { parent_id: root.id, status: "queued", created_at: "2026-01-03T00:00:00Z" }), child, root]);
    await button("Send").click();
    await expect.element(page.getByText("Waiting for a prover slot", { exact: true })).toBeVisible();
    expect(entry.query()).toBeNull();
    expect(ask).toHaveBeenCalledTimes(2);
});

test("readers can inspect a suggestion, its trust label and report, while edits require write access", async () => {
    listRequests.mockResolvedValue([request("paper", { scope: { source: { path: "sources/paper.tex", label: "Lemma 2" } } })]);
    await show(false);
    await expect.element(page.getByText("a passage of paper.tex (Lemma 2)")).toBeVisible();
    await button("Got it").click();
    expect(localStorage.getItem("eureka.rail.note")).toBe("1");
    await expect.element(page.getByText("Checked by Lean's kernel", { exact: true })).toBeVisible();
    await button("Review the changes").click();
    expect(review.mock.calls[0][0].id).toBe("paper");
    expect(button("Turn down").query()).toBeNull();
    expect(button("Ask Eureka").query()).toBeNull();
    expect(page.getByRole("textbox").query()).toBeNull();
    await button("Settings").click();
    await expect.element(page.getByRole("checkbox")).toBeDisabled();
});

test("undo restores the preceding commit and reports when the accepted commit is absent", async () => {
    const saved = request("saved", { status: "accepted", accepted_commit: "applied", scope: { kind: "file", path: "A.lean" } });
    listRequests.mockResolvedValue([saved]); repoRestore.mockResolvedValue({ head: "restored" });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    repoLog.mockResolvedValueOnce([{ commit: "elsewhere" }]).mockResolvedValue([{ commit: "newest" }, { commit: "applied" }, { commit: "before" }]);
    await show();
    await button("Undo").click(); expect(repoLog).not.toHaveBeenCalled();
    await button("Undo").click();
    await expect.poll(() => toast.mock.calls.at(-1)?.[0]).toMatch(/no longer in the history/);
    await button("Undo").click();
    await expect.poll(() => moved.mock.calls).toEqual([["restored"]]);
    expect(repoRestore.mock.calls).toEqual([["one", "before", "newest"]]); expect(confirm).toHaveBeenCalledTimes(3);
    await button("See what it changed").click(); expect(review.mock.calls[0][1]).toBe(true);
});

test("a failed cancellation can be retried and a rejected suggestion refreshes without a socket event", async () => {
    const queued = request("waiting", { status: "queued", job_id: "job" }), suggestion = request("suggestion");
    listRequests.mockResolvedValue([queued, suggestion]);
    resolveRequest.mockRejectedValueOnce(new Error("no connection")).mockResolvedValue({});
    await show();
    await button("Stop").click();
    await expect.poll(() => toast.mock.calls.at(-1)?.[0]).toBe("no connection");
    await button("Stop").click();
    await expect.element(page.getByText(/Stopping: saving/)).toBeVisible();
    listRequests.mockResolvedValue([queued, { ...suggestion, status: "rejected" }]);
    await button("Turn down").click();
    await expect.element(page.getByText("Turned down", { exact: true })).toBeVisible();
    await button("Ask Eureka").click(); expect(compose).toHaveBeenCalledTimes(1);
    await button("Settings").click(); await page.getByRole("checkbox").click();
    expect(updateProject.mock.calls).toEqual([["one", { auto_accept: true }]]);
});

test("a request read can recover and a background outage preserves the last visible result", async () => {
    listRequests.mockRejectedValueOnce(new Error("history offline")).mockResolvedValueOnce([
        request("project run", { status: "queued", scope: { kind: "project" } }),
    ]).mockRejectedValue(new Error("background offline"));
    await show();
    await expect.element(page.getByText(/Nothing asked yet/)).toBeVisible();
    expect(toast.mock.calls.at(-1)[0]).toBe("history offline");
    events.onRequest();
    await expect.element(page.getByText("the whole project")).toBeVisible();
    await poll();
    await expect.element(page.getByText("project run")).toBeVisible();
    expect(toast).toHaveBeenCalledTimes(1);
});

test("failed restore and settings writes preserve the project and its current approval setting", async () => {
    listRequests.mockResolvedValue([request("saved", { status: "accepted", accepted_commit: "applied" })]);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    repoLog.mockResolvedValue([{ commit: "applied" }, { commit: "before" }]);
    repoRestore.mockRejectedValue(new Error("restore failed"));
    updateProject.mockRejectedValueOnce(new Error("settings unavailable")).mockResolvedValue({});
    await show();
    await button("Undo").click();
    await expect.poll(() => toast.mock.calls.at(-1)?.[0]).toBe("restore failed");
    expect(moved).not.toHaveBeenCalled();
    await button("Settings").click();
    const checkbox = page.getByRole("checkbox");
    await checkbox.click();
    await expect.poll(() => toast.mock.calls.at(-1)?.[0]).toBe("settings unavailable");
    await expect.element(checkbox).not.toBeChecked();
    await checkbox.click();
    await expect.element(checkbox).toBeChecked();
    expect(updateProject.mock.calls).toEqual([["one", { auto_accept: true }], ["one", { auto_accept: true }]]);
});

test("refreshing the same project's metadata keeps the draft and subscription", async () => {
    listRequests.mockResolvedValue([request("thread")]);
    await show();
    const box = page.getByRole("textbox", { name: "Reply to this thread" });
    await box.fill("Keep this text");
    project.set({ id: "one", auto_accept: true }); await tick();
    await expect.element(box).toHaveValue("Keep this text");
    expect(watchProject).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
});
