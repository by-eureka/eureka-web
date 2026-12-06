import assert from "node:assert/strict";
import { test } from "node:test";
import { db, loadPortalModule, transport } from "./portal-data.mjs";

const { submitJob, jobFiles, jobTitle, listJobs, getJob, jobElapsed, listJobEvents, watchJob, progressLine,
    phaseLabel, cancelJob, jobStatus, startError, stoppable, sandboxLabel } = await loadPortalModule("app/data/jobs.js");
const files = [{ path: "Base.lean", content: "def n := 2\n" },
    { path: "Main.lean", content: "import Base\ntheorem double : n = 2 := by sorry\n" }];

test("submission sends the primary source and only the supplied worker options", async t => {
    const requests = transport(t, () => new Response(null, { status: 201 }));
    const job = { workflow: "autoprove", names: ["double"], files };
    await submitJob({ ...job, project: true, prompt: "  prove it  ", paper: { arxiv: "2401.12345", text: "unused" }, refute: "double" });
    await submitJob({ ...job, files: [files[0]], paper: { text: "note", name: "paper.txt" } });
    await submitJob({ ...job, files: [], paper: { text: "note" } });
    await submitJob({ ...job, files: [{ content: "  " }], prompt: "  " });
    assert.ok(requests.every(r => r.path === "/rest/v1/jobs" && r.method === "POST"));
    assert.deepEqual(requests[0].body, { workflow: "autoprove", theorems: ["double"], lean: files[1].content,
        spec: { files, prompt: "prove it", paper: { arxiv: "2401.12345" }, refute: "double" } });
    assert.equal(requests[1].body.lean, files[0].content);
    assert.deepEqual(requests[1].body.spec, { paper: { text: "note", name: "paper.txt" } });
    assert.deepEqual(requests[2].body.spec.paper, { text: "note", name: "pasted text" });
    assert.equal(requests[3].body.lean, "-- (nothing yet)\n");
    assert.equal("spec" in requests[3].body, false);
});

test("personal history scopes rows to the signed-in account and avoids reading pasted papers", async t => {
    const user = t.mock.method(db.auth, "getUser", async () => ({ data: { user: { id: "owner" } } }));
    const sample = { id: "job", spec_files: files, spec_prompt: "help", spec_refute: "claim", paper_arxiv: "2401",
        progress_tools: { lean_check: 4 }, progress_turns: 3 };
    const requests = transport(t, () => Response.json([sample, { id: "short", progress_agents: [] }, { paper_name: "text" }, {}]));
    const [job, short, paper, empty] = await listJobs(4);
    const { query } = requests[0];
    assert.equal(query.get("user_id"), "eq.owner");
    assert.equal(query.get("order"), "created_at.desc");
    assert.equal(query.get("limit"), "4");
    assert.match(query.get("select"), /progress_turns:progress->turns/);
    assert.doesNotMatch(query.get("select"), /(?:^|,)spec(?:,|$)|paper->>?text/);
    assert.deepEqual(job.spec, { files, prompt: "help", refute: "claim", paper: { arxiv: "2401", name: null } });
    assert.deepEqual(job.progress, { tools: { lean_check: 4 }, agents: [], turns: 3 });
    assert.deepEqual(short.progress, { agents: [], tools: {}, turns: 0 });
    assert.deepEqual(paper.spec.paper, { name: "text", arxiv: null });
    assert.deepEqual(empty, { spec: null, progress: null });
    user.mock.mockImplementation(() => ({ data: null }));
    await listJobs();
    assert.equal(requests[1].query.get("user_id"), "eq.00000000-0000-0000-0000-000000000000");
    assert.equal(requests[1].query.get("limit"), "100");
});

test("job details preserve progress, handle missing rows and cancel only the requested job", async t => {
    const progress = { agents: [], files, updated_at: "today" };
    const requests = transport(t, ({ method, query, body }) => method === "PATCH" ? Response.json(
        query.get("id") === "eq.present" ? [{ cancel_requested_at: body.cancel_requested_at }] : [])
        : Response.json(query.get("id") === "eq.present" ? [{ id: "present", progress }] : []));
    assert.deepEqual(await getJob("present"), { id: "present", spec: null, progress });
    assert.equal(await getJob("missing"), null);
    assert.match(requests[0].query.get("select"), /,progress$/);
    assert.ok(requests[0].query.get("select").split(",").includes("user_id"));
    const recorded = await cancelJob("present");
    const cancel = requests.at(-1);
    assert.equal(cancel.query.get("id"), "eq.present");
    assert.equal(cancel.query.get("select"), "cancel_requested_at");
    assert.equal(cancel.query.get("cancel_requested_at"), "is.null");
    assert.equal(cancel.query.get("status"), "in.(queued,running)");
    assert.equal(recorded, cancel.body.cancel_requested_at);
    assert.equal(await cancelJob("finished"), null);
    assert.deepEqual(Object.keys(cancel.body), ["cancel_requested_at"]);
    assert.equal(new Date(cancel.body.cancel_requested_at).toISOString(), cancel.body.cancel_requested_at);
});

test("trace history spans the server row cap, gaps and a concurrent new event", async t => {
    const events = [2, 4, 7, 11, 14].map(seq => ({ seq, event: "model", data: { text: String(seq) } }));
    const requests = transport(t, ({ query }, number) => {
        assert.equal(query.get("job_id"), "eq.job");
        const ascending = query.get("order") === "seq.asc";
        const cursor = query.get("seq");
        const available = number === 1 ? events : [...events, { seq: 19, event: "model" }];
        const rows = available.filter(e => !cursor || e.seq < Number(cursor.slice(3)));
        return Response.json((ascending ? rows : rows.toReversed()).slice(0, 2));
    });
    assert.deepEqual(await listJobEvents("job"), events);
    assert.deepEqual(requests.map(r => r.query.get("seq")), [null, "lt.11", "lt.4", "lt.2"]);
});

test("a failed history page rejects the read and empty jobs have an empty timeline", async t => {
    let fail = false;
    transport(t, (r, n) => {
        if (!fail) return Response.json([]);
        return n === 2 ? Response.json([{ seq: 8 }]) : Response.json({ message: "read unavailable" }, { status: 403 });
    });
    assert.deepEqual(await listJobEvents("empty"), []);
    fail = true;
    await assert.rejects(listJobEvents("failed"), { message: "read unavailable" });
});

test("database errors reach callers of reads, writes and cancellation", async t => {
    t.mock.method(db.auth, "getUser", () => ({ data: { user: { id: "owner" } } }));
    transport(t, () => Response.json({ message: "operation refused", code: "42501" }, { status: 403 }));
    for (const act of [() => listJobs(), () => getJob("id"), () => listJobEvents("id"), () => cancelJob("id"),
        () => submitJob({ files, names: [], workflow: "review" })])
        await assert.rejects(act(), { message: "operation refused", code: "42501" });
});

test("job subscriptions forward scoped updates, omit the bulky spec and unsubscribe", t => {
    const listeners = [];
    let state;
    const channel = { on(event, filter, fn) { listeners.push({ event, filter, fn }); return this; },
        subscribe(fn) { state = fn; return this; } };
    const subscribe = t.mock.method(db, "channel", () => channel);
    const remove = t.mock.method(db, "removeChannel", () => {});
    const onJob = t.mock.fn(), onEvent = t.mock.fn(), onReady = t.mock.fn();
    const stop = watchJob("one", { onJob, onEvent, onReady });
    assert.deepEqual(subscribe.mock.calls[0].arguments, ["job-one"]);
    assert.deepEqual(listeners.map(l => [l.event, l.filter.table, l.filter.event, l.filter.filter]), [
        ["postgres_changes", "jobs", "UPDATE", "id=eq.one"], ["postgres_changes", "job_events", "INSERT", "job_id=eq.one"]]);
    state("CONNECTING"); state("SUBSCRIBED");
    assert.equal(onReady.mock.callCount(), 1);
    listeners[0].fn({ new: { id: "one", spec: { paper: "unused" }, status: "verified" } });
    listeners[0].fn({});
    listeners[1].fn({ new: { seq: 3 } });
    assert.deepEqual(onJob.mock.calls.map(c => c.arguments[0]), [{ id: "one", status: "verified" }, {}]);
    assert.deepEqual(onEvent.mock.calls[0].arguments, [{ seq: 3 }]);
    stop();
    assert.deepEqual(remove.mock.calls[0].arguments, [channel]);
});

test("job labels distinguish workflow verdicts, startup errors and working sandboxes", () => {
    for (const [workflow, status, label] of [["autoprove", "verified", "Proved"], ["golf", "verified", "Improved and checked"],
        ["disprove", "verified", "Refuted"], ["draft", "reported", "Draft ready"], ["review", "failed", "Did not finish"],
        ["refactor", "failed", "No improvement verified"], ["autoprove", "failed", "No proof found"]])
        assert.equal(jobStatus({ workflow, status }).label, label);
    assert.equal(jobStatus({ status: "failed", log: "error: missing toolchain" }).label, "Could not start");
    assert.equal(jobStatus({}).label, "Queued");
    for (const record of [null, { status: "verified" }, { usage: { turns: 1 } }, { usage: { attempts: ["lead"] } }, { log: "pool: ready" }])
        assert.equal(startError(record && { status: "failed", ...record }), null);
    assert.equal(startError({ status: "failed", usage: {}, log: "  unavailable\nextra" }), "unavailable");
    assert.equal(startError({ status: "failed", log: "x".repeat(450) }).length, 400);
    assert.deepEqual(["queued", "running", "verified", "cancelled"].map(status => stoppable({ status })), [true, true, false, false]);
    assert.deepEqual(["tapis", "local", ""].map(pool => sandboxLabel({ pool })), ["TACC pods", "sandboxes on our server", ""]);
});

test("job titles, sources and elapsed times handle old rows and optional inputs", t => {
    assert.deepEqual(jobFiles({ spec: { files } }), files);
    assert.deepEqual(jobFiles({ lean: "example" }), [{ path: "", content: "example" }]);
    assert.deepEqual(jobFiles(null), [{ path: "", content: "" }]);
    assert.equal(jobTitle({ theorems: ["a", "b"] }), "a, b");
    assert.equal(jobTitle({ spec: { paper: { arxiv: "1234" } } }), "arXiv:1234");
    assert.equal(jobTitle({ spec: { paper: { name: "note" } } }), "note");
    assert.equal(jobTitle({ spec: { prompt: " x \n y " } }), "x y");
    assert.equal(jobTitle({ spec: { prompt: "x".repeat(91) } }), "x".repeat(90) + "…");
    assert.equal(jobTitle({ spec: { files } }), "Base.lean, Main.lean");
    assert.equal(jobTitle(null), "Prove");
    t.mock.method(Date, "now", () => 3000);
    assert.equal(jobElapsed({}), null);
    assert.equal(jobElapsed({ started_at: new Date(1000) }), 2000);
    assert.equal(jobElapsed({ started_at: new Date(1000), finished_at: new Date(1500) }), 500);
});

test("progress explains active agents, their tools, sandbox startup and compaction", () => {
    const first = { status: "running", turns: 2, phase: "thinking", since: new Date(1000).toISOString() };
    assert.equal(progressLine(null), "");
    assert.equal(progressLine({}), "");
    const tools = { shell: 3, read: 4, sync: 5, check: 6 };
    assert.equal(progressLine({ agents: [first, first], tools }, 61000),
        "turn 2 · waiting for the model for 1.0 min · 2 agents · 6 check, 5 sync, 4 read");
    assert.equal(progressLine({ agents: [first] }, 17000), "turn 2 · waiting for the model for 16 s");
    assert.equal(progressLine({ agents: [{ status: "running", phase: "starting" }], turns: 3 }), "turn 3 · starting");
    assert.equal(progressLine({ agents: [{ status: "running", phase: "starting" }] }), "turn 0 · starting");
    for (const [phase, label] of Object.entries({ deciding: "deciding the next step", "attaching sandbox": "attaching a sandbox to the Lean pool",
        "handed back": "handed its work back to the lead", reported: "wrote its report", compacting: "summarising a full context to continue",
        submitted: "submitted a candidate", verifying: "verifying with Lean", retrying: "retrying the model request", error: "model error", other: "other" }))
        assert.equal(phaseLabel({ phase }), label);
    for (const [streaming, label] of [["reasoning", "reasoning"], ["answer", "writing its answer"], ["tool call", "preparing a tool call"]])
        assert.equal(phaseLabel({ phase: "thinking", streaming }), label);
    assert.equal(phaseLabel({ phase: "tool", tool: "lean_check" }), "running lean_check");
    assert.equal(phaseLabel({ phase: "tool" }), "running a tool");
    assert.equal(phaseLabel(null), "");
    assert.equal(phaseLabel({}), "");
    const pod = { phase: "starting sandbox", pod: "pod" };
    assert.equal(phaseLabel({ phase: pod.phase }), "starting its sandbox");
    assert.equal(phaseLabel(pod), "starting its TACC pod");
    assert.equal(phaseLabel({ ...pod, pod_status: "queued" }), "starting its TACC pod (queued)");
    assert.match(phaseLabel({ ...pod, pod_ready_s: 17 }), /loading Lean and Mathlib/);
});

test("an empty list response yields no jobs and route changes abort ongoing trace requests", async t => {
    t.mock.method(db.auth, "getUser", () => ({ data: null }));
    const ready = Promise.withResolvers();
    transport(t, ({ path, signal }) => {
        if (path.endsWith("/jobs")) return new Response(null, { status: 204 });
        return new Promise((resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            ready.resolve();
        });
    });
    assert.deepEqual(await listJobs(), []);
    const abort = new AbortController();
    const reading = listJobEvents("job", abort.signal);
    await ready.promise;
    abort.abort();
    await assert.rejects(reading, e => /abort/i.test(e.message));
});
