import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import { fromStore, writable } from "svelte/store";
import Job from "../src/app/routes/Job.svelte";
import { auth, handoff, toasts } from "../src/app/lib/stores.svelte.js";
import { getJob, listJobEvents, watchJob, cancelJob } from "../src/app/data/jobs.js";
import { navigate } from "../src/app/lib/router.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));
vi.mock(import("../src/app/data/jobs.js"), async original => ({
    ...await original(), getJob: vi.fn(), listJobEvents: vi.fn(), watchJob: vi.fn(), cancelJob: vi.fn(),
}));
vi.mock(import("../src/app/lib/router.js"), async original => ({ ...await original(), navigate: vi.fn() }));

const source = "theorem first : True := by sorry";
const fixed = "theorem first : True := by trivial";
const row = (id, fields = {}) => ({ id, user_id: "reader", theorems: [id], lean: source, workflow: "autoprove", status: "running",
    created_at: "2026-01-01T00:00:00Z", ...fields });
const event = (seq, kind, data = {}, attempt = "lead", turn = 1) => ({
    seq, ts: "2026-01-01T00:00:00Z", attempt, event: kind, turn, data,
});
const timeline = () => page.getByRole("region", { name: "Timeline" });
const title = id => page.getByRole("heading", { name: id, exact: true });
const channel = new Map();
let component;
function show(id = "first") {
    const route = writable({ params: { id } });
    const state = fromStore(route);
    component = mount(Job, { target: document.body, props: { get route() { return state.current; } } });
    return next => route.set({ params: { id: next } });
}
beforeEach(() => {
    vi.resetAllMocks(); channel.clear();
    auth.session = { user: { id: "reader" } }; handoff.request = null; toasts.list = [];
    getJob.mockImplementation(async id => row(id));
    listJobEvents.mockResolvedValue([]);
    watchJob.mockImplementation((id, callbacks) => {
        const unsubscribe = vi.fn();
        channel.set(id, { ...callbacks, unsubscribe });
        return unsubscribe;
    });
});
afterEach(async () => {
    if (component) await unmount(component);
    component = null; document.body.replaceChildren();
    vi.restoreAllMocks();
});

test("a late snapshot preserves newer job updates and deduplicates overlapping trace history", async () => {
    const pending = Promise.withResolvers();
    listJobEvents.mockReturnValueOnce(pending.promise);
    show(); await tick();
    const live = channel.get("first");
    const retry = event(2, "request_retry", { try: 2, reason: "model unavailable" });
    live.onEvent(retry);
    live.onJob({ id: "first", status: "verified", proof: fixed });
    pending.resolve([event(1, "compaction_start"), retry]);
    await expect.element(title("first")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Proof, checked by Lean" })).toBeVisible();
    expect(timeline().getByText(/model unavailable/).elements()).toHaveLength(1);
    await expect.element(timeline().getByText(/context full/)).toBeVisible();
});

test("moving to another job retires delayed reads, old subscriptions and cancellation replies", async () => {
    const pending = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    cancelJob.mockReturnValue(cancelled.promise);
    getJob.mockImplementation(id => id === "middle" ? pending.promise : Promise.resolve(row(id)));
    const go = show();
    await expect.element(title("first")).toBeVisible();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    expect(cancelJob).toHaveBeenCalledWith("first");
    go("middle"); await tick();
    expect(channel.get("first").unsubscribe).toHaveBeenCalledOnce();
    expect(listJobEvents.mock.calls.find(([id]) => id === "first")[1].aborted).toBe(true);
    expect(title("first").elements()).toHaveLength(0);
    go("last");
    await expect.element(title("last")).toBeVisible();
    pending.resolve(row("middle"));
    cancelled.resolve();
    channel.get("first").onEvent(event(5, "agent_error", { error: "old run error" }));
    channel.get("middle").onJob(row("middle"));
    await tick();
    await expect.element(title("last")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    expect(timeline().getByText("old run error").elements()).toHaveLength(0);
});

test("interleaved agents with the same provider call id keep their own tool results", async () => {
    const start = (seq, attempt) => event(seq, "tool_start", { call_id: "reused", name: "lean_check", arguments: "{}" }, attempt);
    const end = (seq, attempt, succeeded) => event(seq, "tool", { call_id: "reused", name: "lean_check",
        summary: { succeeded, total: 1, commands: [] } }, attempt);
    listJobEvents.mockResolvedValue([
        event(1, "attempt_start", { label: "Lead" }), event(2, "attempt_start", { label: "Helper" }, "helper"),
        start(3, "lead"), start(4, "helper"), end(5, "lead", 1), end(6, "helper", 0),
    ]);
    show();
    await timeline().getByRole("tab", { name: "Lead" }).click();
    await expect.element(timeline().getByText("1/1 ok", { exact: true })).toBeVisible();
    await timeline().getByRole("tab", { name: "Helper" }).click();
    await expect.element(timeline().getByText("0/1 ok", { exact: true })).toBeVisible();
    expect(timeline().getByText("1/1 ok", { exact: true }).elements()).toHaveLength(0);
});

test("a timeline keeps recorded tool turns when the corresponding model rows are absent", async () => {
    listJobEvents.mockResolvedValue([
        event(4, "tool_start", { call_id: "check", name: "lean_check" }, "lead", 7),
        event(5, "tool", { call_id: "check", name: "lean_check", summary: { succeeded: 1, total: 1 } }, "lead", 7),
        event(6, "tool", { call_id: "sync", name: "lean_sync", summary: { errors: 0, path: "Main.lean" } }, "lead", 8),
        event(7, "model", { text: "Finish the proof." }, "lead", 9),
        event(8, "tool", { call_id: "old", name: "lean_check", summary: { succeeded: 2, total: 2 } }, "lead", null),
    ]);
    show();
    await expect.element(timeline().getByText("turn 7", { exact: true })).toBeVisible();
    const turns = timeline().getByRole("listitem");
    await expect.element(turns.filter({ has: page.getByText("turn 7", { exact: true }) }).getByText("1/1 ok")).toBeVisible();
    await expect.element(turns.filter({ has: page.getByText("turn 8", { exact: true }) }).getByText(/checked Main\.lean with Lean/)).toBeVisible();
    await expect.element(turns.filter({ has: page.getByText("turn 9", { exact: true }) }).getByText("2/2 ok")).toBeVisible();
    expect(timeline().getByText(/^turn [789]$/).elements().map(node => node.textContent)).toEqual(["turn 7", "turn 8", "turn 9"]);
});

test.each([
    ["read_file", "null", "read", "ERROR: tool arguments must be a JSON object"],
    ["spawn_subagents", '{"tasks":{"label":"helper","instructions":"Read the proof"}}', "requested subagents", "ERROR: tasks must be an array"],
    ["spawn_subagents", '{"tasks":[null,{"label":"helper","instructions":"Read the proof"}]}', "requested 1 subagent: helper", "ERROR: a task must be an object"],
])("an invalid %s call (%s) preserves its error, later tools and the verified proof", async (name, args, label, message) => {
    getJob.mockResolvedValue(row("first", { status: "verified", proof: fixed }));
    listJobEvents.mockResolvedValue([
        event(1, "tool_start", { call_id: "invalid", name, arguments: args }),
        event(2, "tool", { call_id: "invalid", name, arguments: args, error: true, output: message }),
        event(3, "tool", { name: "lean_check", summary: { succeeded: 1, total: 1 } }),
    ]);
    show();

    const rejected = timeline().getByRole("listitem").filter({ has: page.getByText(label, { exact: true }) }).last();
    await expect.element(rejected.getByText("error", { exact: true })).toBeVisible();
    await rejected.getByRole("button", { name: "output", exact: true }).click();
    await expect.element(rejected.getByText(message, { exact: true })).toBeVisible();
    await expect.element(timeline().getByText("1/1 ok", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Proof, checked by Lean" })).toBeVisible();
});

test("a delegation shows its requested tasks and actual child starts in the timeline", async () => {
    const argumentsJson = JSON.stringify({ tasks: [
        { label: "inspect", instructions: "Read the statement." },
        { label: "check", instructions: "Find the missing lemma." },
    ] });
    listJobEvents.mockResolvedValue([
        event(1, "tool_start", { call_id: "delegate", name: "spawn_subagents", arguments: argumentsJson }),
        event(2, "child_spawn", { label: "inspect" }),
        event(3, "tool", { call_id: "delegate", name: "spawn_subagents", arguments: argumentsJson }),
    ]);
    show();

    const tool = timeline().getByRole("listitem").filter({ has: page.getByText("requested 2 subagents: inspect, check", { exact: true }) }).last();
    const details = tool.getByRole("button", { name: "tasks", exact: true });
    await details.click();
    await expect.element(details).not.toBeInTheDocument();
    await expect.element(tool.getByText("Read the statement.", { exact: true })).toBeVisible();
    await expect.element(tool.getByText("Find the missing lemma.", { exact: true })).toBeVisible();
    await expect.element(timeline().getByText(/inspect started as subagents/)).toBeVisible();
    await tool.getByRole("button", { name: "hide", exact: true }).click();
    await expect.element(tool.getByText("Read the statement.", { exact: true })).not.toBeInTheDocument();
});

test("file tabs and edit history open the selected source in the workbench", async () => {
    getJob.mockResolvedValue(row("first", { status: "verified", result_files: [
        { path: "Main.lean", content: fixed }, { path: "Helper.lean", content: "def helper := 2" }] }));
    listJobEvents.mockResolvedValue([
        event(1, "tool", { name: "write_file", changed: [{ path: "Helper.lean", content: "def helper := 1" }] }),
        event(2, "tool", { name: "lean_sync", summary: { path: "Helper.lean", errors: 0, warnings: 0 } }),
    ]);
    show();
    const files = page.getByRole("region", { name: "Lean files" });
    await expect.element(files.getByRole("heading", { name: "Project, checked by Lean" })).toBeVisible();
    await files.getByRole("tab", { name: "Helper.lean" }).click();
    await files.getByRole("button", { name: /^v1/ }).click();
    await files.getByRole("button", { name: "Open in workbench" }).click();
    expect(handoff.request.body.content).toBe("def helper := 1");
    expect(navigate).toHaveBeenCalledWith("/app/");
    await files.getByRole("button", { name: "Show the file as it stands" }).click();
    await files.getByRole("button", { name: "Open in workbench" }).click();
    expect(handoff.request.body.content).toBe("def helper := 2");
});

test("a missing job or a read failure gives the reader a way back", async () => {
    getJob.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Jobs unavailable"));
    const go = show();
    await expect.element(page.getByText(/This job does not exist/)).toBeVisible();
    go("next");
    await expect.element(page.getByText(/Jobs unavailable/)).toBeVisible();
    expect(page.getByRole("link", { name: "Back to your jobs" }).element().getAttribute("href")).toBe("/app/prove");
});

test("joining or rejoining the live channel catches updates missed during the disconnect", async () => {
    show(); await expect.element(title("first")).toBeVisible();
    const late = Promise.withResolvers();
    listJobEvents.mockReturnValueOnce(late.promise);
    const live = channel.get("first");
    live.onReady();
    getJob.mockResolvedValue(row("first", { status: "verified", finished_at: "2026-01-01T00:10:00Z", proof: fixed }));
    listJobEvents.mockResolvedValue([event(8, "verification_start")]);
    live.onReady();
    await expect.element(page.getByRole("heading", { name: "Proof, checked by Lean" })).toBeVisible();
    late.resolve([]); await tick();
    await expect.element(timeline().getByText(/verifying the candidate with Lean/)).toBeVisible();
    expect(getJob).toHaveBeenCalledTimes(3);
});

test.each([
    ["draft", "reported", "Proposed Lean", "Report"],
    ["review", "reported", "The source", "Report"],
    ["autoprove", "failed", "Last saved candidate", "Where it stopped"],
])("a %s result with status %s distinguishes candidate files from a verified proof", async (workflow, status, label, report) => {
    getJob.mockResolvedValue(row("first", { workflow, status, result_files: [{ path: "Main.lean", content: source }],
        report: "Candidate still needs review", log: "pool: fixture" }));
    show();
    await expect.element(page.getByRole("region", { name: "Lean files" }).getByRole("heading", { name: label })).toBeVisible();
    await expect.element(page.getByRole("region", { name: "Report" }).getByRole("heading", { name: report })).toBeVisible();
    expect(page.getByRole("button", { name: "Stop", exact: true }).elements()).toHaveLength(0);
});

test("the timeline expands tool output and keeps the final Lean diagnostics attached to the edit", async () => {
    listJobEvents.mockResolvedValue([
        event(1, "model_start"), event(2, "model", { text: "Checking the candidate", usage: { input_tokens: 11, output_tokens: 7 } }),
        event(3, "tool_start", { call_id: "shell", name: "shell", arguments: JSON.stringify({ command: "lake build" }) }),
        event(4, "tool", { call_id: "shell", name: "shell", summary: { exit: 1 }, output: "build failed\n--- stderr ---\nmissing import\n--- exit status: 1 ---" }),
        event(5, "tool", { name: "lean_sync", summary: { path: "Main.lean", errors: 1, warnings: 0,
            diagnostics: [{ severity: "error", message: "unknown module Helper", line: 0 }] } }),
        event(6, "attempt_end", { status: "rejected", turns: 1, detail: "The verifier rejected the candidate." }),
    ]);
    show();
    await timeline().getByRole("button", { name: "output", exact: true }).click();
    await expect.element(timeline().getByText(/\[stderr\]/)).toBeVisible();
    await expect.element(timeline().getByText(/unknown module Helper/)).toBeVisible();
    await timeline().getByRole("button", { name: "details", exact: true }).click();
    await expect.element(timeline().getByText("The verifier rejected the candidate.", { exact: true })).toBeVisible();
});

test("a streaming helper displays its current proof turn while another agent starts its pod", async () => {
    const lead = { attempt: "lead", label: "Lead", status: "running", phase: "starting sandbox", pod: "proof-pod", pod_ready_s: 0, turns: 3 };
    const helper = { attempt: "helper", label: "Helper", status: "running", phase: "thinking", turns: 2,
        stream_turn: 2, stream_bytes: 1300, thinking: "Check both terms", streaming: "reasoning" };
    getJob.mockResolvedValue(row("first", { progress: { agents: [lead, helper] } }));
    show();
    await expect.element(page.getByText(/its TACC pod is up/)).toBeVisible();
    await expect.element(page.getByText("Thinking · turn 2", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/Check both terms/)).toBeVisible();
    channel.get("first").onJob(row("first", { progress: { agents: [lead, { ...helper, turns: 3, thinking: undefined }] } }));
    await expect.element(page.getByText(/Check both terms/)).not.toBeInTheDocument();
});

test("the outcome names whole Lean declarations and keeps expression verdicts in the timeline", async () => {
    const commands = [
        { command: "#check @Algebra.α₁", success: false },
        { command: "#check @Algebra.α₁", success: true },
        { command: "#check Algebra.«missing name»", success: false },
        { command: '#check Nat.succ "bad"', success: false },
        { command: "#check pending", success: null },
    ];
    getJob.mockResolvedValue(row("first", { progress: { agents: [{ attempt: "lead", label: "Lead", status: "running" }] } }));
    listJobEvents.mockResolvedValue([event(1, "tool", { name: "lean_check", call_id: "batch",
        summary: { total: 5, succeeded: 1, unreported: 1, commands } })]);
    show();
    await expect.element(page.getByText(/^1 of 5 succeeded\s*· 1 without a verdict$/)).toBeVisible();
    await expect.element(page.getByText("1: Algebra.α₁", { exact: true })).toBeVisible();
    await expect.element(page.getByText("1: Algebra.«missing name»", { exact: true })).toBeVisible();
    await expect.element(timeline().getByTitle('#check Nat.succ "bad"').getByText("✗", { exact: true })).toBeVisible();
});

test("raw Lean replies carry no verdict and shortened diagnostics stay visible", async () => {
    const summary = { total: 3, succeeded: 1, failed: 1, unreported: 1, commands: [
        { command: "#check Nat", success: true, errors: [] },
        { command: "#check missing", success: false, truncated: true, preview: "unknown declaration", errors: [] },
        { command: "#check old", success: null, preview: "older provider output", errors: [] },
    ] };
    listJobEvents.mockResolvedValue([event(1, "attempt_start", { label: "Lead" }),
        event(2, "tool_start", { name: "lean_check", call_id: "probe", arguments: "{}" }),
        event(3, "tool", { name: "lean_check", call_id: "probe", summary })]);
    show();
    await expect.element(timeline().getByText("1/3 ok · 1 without a verdict", { exact: true })).toBeVisible();
    const raw = timeline().getByTitle("#check old");
    await expect.element(raw.getByText("·", { exact: true })).toBeVisible();
    await expect.element(raw.getByText("older provider output", { exact: false })).toBeVisible();
    await expect.element(timeline().getByTitle("#check missing").getByText("unknown declaration", { exact: false })).toBeVisible();
});

test("selecting an earlier edit shows its own Lean diagnostics and restores the verified project on return", async () => {
    const files = [{ path: "Main.lean", content: fixed }, { path: "Helper.lean", content: "def helper := 1" }];
    getJob.mockResolvedValue(row("first", { status: "verified", result_files: files }));
    listJobEvents.mockResolvedValue([
        event(1, "tool", { name: "apply_patch", changed: files.map(file => ({ ...file, content: source })) }),
        event(2, "tool", { name: "lean_sync", summary: { path: "Helper.lean", errors: 0 } }),
        event(3, "tool", { name: "lean_sync", summary: { path: "Main.lean", errors: 2 } }),
        event(4, "attempt_end", { status: "verified" }),
    ]);
    show();
    const region = page.getByRole("region", { name: "Lean files" });
    await region.getByRole("button", { name: /^v1/ }).click();
    expect(region.getByRole("heading").element().textContent).toBe("Earlier edit");
    expect(region.element().textContent).toContain("Lean then reported 2 errors");
    await region.getByRole("tab", { name: "Helper.lean" }).click();
    await region.getByRole("button", { name: /^v1/ }).click();
    expect(region.element().textContent).toContain("Lean then reported 0 errors");
    await region.getByRole("button", { name: "Show the file as it stands" }).click();
    await expect.element(region.getByRole("heading", { name: "Project, checked by Lean" })).toBeVisible();
});

test("a finished proof survives a delayed running event and an older reconnect snapshot", async () => {
    const done = row("first", { status: "verified", finished_at: "2026-01-01T00:01:00Z", proof: fixed });
    getJob.mockResolvedValueOnce(done);
    show();
    const proof = page.getByRole("heading", { name: "Proof, checked by Lean" });
    await expect.element(proof).toBeVisible();
    const live = channel.get("first");
    live.onJob(row("first", { finished_at: null, proof: null }));
    await tick();
    expect(proof.elements()).toHaveLength(1);
    await live.onReady();
    await tick();
    expect(proof.elements()).toHaveLength(1);
    expect(page.getByRole("button", { name: "Stop", exact: true }).elements()).toHaveLength(0);
});

test.each([
    [null, "What you sent"],
    [{ candidate: source }, "Candidate"],
])("a verified job without a returned artifact identifies the visible source (%j)", async (progress, label) => {
    getJob.mockResolvedValue(row("first", { status: "verified", proof: null, result_files: [], progress }));
    show();
    const region = page.getByRole("region", { name: "Lean files" });
    await expect.element(region.getByRole("heading", { name: label })).toBeVisible();
    expect(region.element().textContent).toContain("The verified files are unavailable.");
    expect(region.element().textContent).not.toContain("kernel accepted");
});

test("a missing or failed sync keeps the last actual file diagnostic in the outcome", async () => {
    getJob.mockResolvedValue(row("first", { progress: { agents: [{ attempt: "lead", label: "Lead", turns: 1, status: "running" }] } }));
    listJobEvents.mockResolvedValue([
        event(1, "tool", { name: "lean_sync", summary: { path: "Helper.lean", errors: 2, warnings: 1 } }),
        event(2, "tool", { name: "lean_sync", error: true, summary: { path: "Other.lean", errors: 0 } }),
        event(3, "tool", { name: "lean_sync", summary: { path: "Main.lean" } }),
    ]);
    show();
    const state = page.getByRole("region", { name: "Current state" });
    await expect.element(state.getByText("Last Lean file check", { exact: true })).toBeVisible();
    expect(state.element().textContent).toContain("Helper.lean · 2 errors, 1 warning");
    expect(timeline().getByText("no errors", { exact: true }).elements()).toHaveLength(0);
});

test("a claimed job the worker could not start can go back in the queue during a refresh", async () => {
    const claimed = row("first", { started_at: "2026-01-01T00:00:00Z" });
    getJob.mockResolvedValue(claimed);
    show();
    await expect.element(title("first")).toBeVisible();
    const history = Promise.withResolvers();
    listJobEvents.mockReturnValueOnce(history.promise);
    const live = channel.get("first");
    const reading = live.onReady();
    live.onJob(row("first", { status: "queued", started_at: null }));
    history.resolve([]);
    await reading;
    await expect.element(page.getByText(/Waiting for a prover slot/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
});

test("a completed realtime delivery wins even if a running event follows before the first read finishes", async () => {
    const history = Promise.withResolvers();
    listJobEvents.mockReturnValueOnce(history.promise);
    show(); await tick();
    const live = channel.get("first");
    live.onJob(row("first", { status: "verified", finished_at: "2026-01-01T00:01:00Z", proof: fixed }));
    live.onJob(row("first", { status: "running", finished_at: null, proof: null }));
    history.resolve([]);
    await expect.element(page.getByRole("heading", { name: "Proof, checked by Lean" })).toBeVisible();
});

test("a teammate can follow the owner's stop request on a shared proof", async () => {
    getJob.mockResolvedValue(row("first", { user_id: "author" }));
    show();
    await expect.element(title("first")).toBeVisible();
    expect(page.getByRole("button", { name: "Stop", exact: true }).elements()).toHaveLength(0);
    channel.get("first").onJob({ cancel_requested_at: "2026-01-01T00:01:00Z" });
    await expect.element(page.getByText("stopping…", { exact: true })).toBeVisible();
    channel.get("first").onJob({ status: "cancelled", finished_at: "2026-01-01T00:01:02Z" });
    await expect.element(page.getByText("Stopped", { exact: true })).toBeVisible();
    expect(cancelJob).not.toHaveBeenCalled();
});

test("a stop recorded during a reconnect survives the old snapshot and queued events", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    cancelJob.mockResolvedValue("2026-01-01T00:01:00Z");
    const queued = row("first", { status: "queued", cancel_requested_at: null });
    getJob.mockResolvedValue(queued);
    show(); await expect.element(title("first")).toBeVisible();
    const history = Promise.withResolvers();
    listJobEvents.mockReturnValueOnce(history.promise);
    const live = channel.get("first");
    const reading = live.onReady();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    const receipt = page.getByText("stopping…", { exact: true });
    await expect.element(receipt).toBeVisible();
    history.resolve([]);
    await reading; await tick();
    expect(receipt.elements()).toHaveLength(1);
    live.onJob(queued); await tick();
    expect(receipt.elements()).toHaveLength(1);
    live.onJob(row("first", { status: "verified", finished_at: "2026-01-01T00:01:01Z", proof: fixed }));
    await expect.element(page.getByRole("heading", { name: "Proof, checked by Lean" })).toBeVisible();
    expect(receipt.elements()).toHaveLength(0);
});

test("when the worker finishes before Stop reaches it, the reader sees the verified proof", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    cancelJob.mockResolvedValue(null);
    getJob.mockResolvedValueOnce(row("first")).mockResolvedValue(row("first", {
        status: "verified", finished_at: "2026-01-01T00:01:00Z", proof: fixed,
    }));
    show();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.element(page.getByRole("heading", { name: "Proof, checked by Lean" })).toBeVisible();
    expect(toasts.list).toHaveLength(0);
});

test("a failed stop leaves the running proof available for retry", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    cancelJob.mockRejectedValueOnce(new Error("Stop request unavailable")).mockResolvedValueOnce("2026-01-01T00:01:00Z");
    show();
    const button = page.getByRole("button", { name: "Stop", exact: true });
    await button.click();
    expect(cancelJob).not.toHaveBeenCalled();
    await button.click();
    await vi.waitFor(() => expect(toasts.list.at(-1)?.message).toBe("Stop request unavailable"));
    await expect.element(button).toBeEnabled();
    await expect.element(page.getByText("Working on it", { exact: true })).toBeVisible();
    await button.click();
    await expect.element(page.getByText("stopping…", { exact: true })).toBeVisible();
    expect(cancelJob).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledTimes(3);
});
