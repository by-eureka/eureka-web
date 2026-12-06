import assert from "node:assert/strict";
import { test } from "node:test";
import { db, loadPortalModule, transport } from "./portal-data.mjs";

const { listRuns, getRun, allRuns, clearRuns, deleteRuns, runFacets, verifiedProofs, proofCounts, keyUsage, subscribeRuns, matchingRun, completeRunRequest }
    = await loadPortalModule("app/data/runs.js");
const stamp = "2026-01-01T12:30:00+00:00";

test("run pages retain ties, intersect the filters and use an inclusive UTC end date", async t => {
    const requests = transport(t, () => Response.json([]));
    const filters = { tool: "verify_proof", environment: "lean", source: "web", keyId: "key", from: "2026-03-08", to: "2026-03-08" };
    const row = { created_at: stamp, id: "a" };
    assert.deepEqual(await listRuns(filters, row, 2), []);
    const q = requests[0].query;
    assert.equal(q.get("order"), "created_at.desc,id.desc");
    assert.equal(q.get("or"), "(created_at.lt." + stamp + ",and(created_at.eq." + stamp + ",id.lt.a))");
    assert.deepEqual(q.getAll("created_at"), ["gte.2026-03-08T00:00:00.000Z", "lt.2026-03-09T00:00:00.000Z"]);
    for (const [col, value] of Object.entries({ tool: "eq.verify_proof", environment: "eq.lean", source: "eq.web", key_id: "eq.key", limit: "2" }))
        assert.equal(q.get(col), value);
    await listRuns({}, stamp);
    assert.equal(requests.at(-1).query.get("created_at"), "lt." + stamp);
    for (const [outcome, field, value] of [["okay", "okay", true], ["not_okay", "okay", false], ["user_error", "status", "user_error"],
        ["internal_error", "status", "internal_error"], ["error", "status", "error"], ["timeout", "error_type", "LeanTimeout"]]) {
        await listRuns({ outcome });
        assert.equal(requests.at(-1).query.get(field), "eq." + value);
    }
    await listRuns({ q: "my_term (x, y)" }, row);
    const ors = requests.at(-1).query.getAll("or");
    assert.equal(ors.length, 2);
    const needle = JSON.stringify("%my\\_term (x, y)%");
    assert.ok(ors.includes(`(request->>content.ilike.${needle},request->>formal_statement.ilike.${needle})`));
});

test("export follows the compound cursor through a server-limited page and respects its own cap", async t => {
    const rows = ["d", "c", "b", "a"].map(id => ({ id, created_at: stamp }));
    const requests = transport(t, ({ query }) => {
        const last = query.get("or")?.match(/id\.lt\.([a-d])/)?.[1];
        const eligible = rows.filter(row => !last || row.id < last);
        return Response.json(eligible.slice(0, Math.min(2, Number(query.get("limit")))));
    });
    assert.deepEqual(await allRuns({}, 3, true), rows.slice(0, 3));
    assert.deepEqual(requests.map(r => r.query.get("select")), ["*", "*"]);
    assert.deepEqual(requests.map(r => r.query.get("limit")), ["3", "1"]);
    assert.deepEqual(await allRuns(), rows);
    assert.ok(requests.slice(2).every(r => !r.query.get("select").includes("request,")));
    assert.deepEqual(await allRuns({}, 0), []);
});

test("facets, verified proof counts and per-key totals reflect the stored run outcomes", async t => {
    const sample = [{ tool: "check", key_id: "a", status: "ok", created_at: "today", environment: "two" },
        { tool: "check", key_id: "a", status: "user_error", created_at: "yesterday", environment: "one" },
        { tool: "verify_proof", key_id: "b", status: "ok", created_at: "today", environment: "one" }];
    const requests = transport(t, ({ query, method }) => {
        if (method === "HEAD") {
            const count = query.has("created_at") ? (query.has("okay") ? 0 : 1) : (query.has("okay") ? 4 : 10);
            return new Response(null, { headers: { "content-range": "*/" + count } });
        }
        return Response.json(query.has("okay") ? [sample[2]] : query.has("source") ? sample : [...sample, {}]);
    });
    assert.deepEqual(await runFacets(), { tools: ["check", "verify_proof"], environments: ["one", "two"] });
    assert.deepEqual(await verifiedProofs(9), [sample[2]]);
    const proof = requests.at(-1).query;
    assert.deepEqual([proof.get("limit"), proof.get("tool"), proof.get("okay")], ["9", "eq.verify_proof", "eq.true"]);
    assert.ok(proof.get("select").split(",").includes("truncated"));
    assert.deepEqual(await proofCounts(), { all: 10, okay: 4, week: 1, okayWeek: 0 });
    assert.ok(requests.filter(r => r.method === "HEAD").every(r => r.query.get("tool") === "eq.verify_proof"));
    const usage = await keyUsage();
    assert.deepEqual(usage.get("a"), { count: 2, errors: 1, last: "today", byTool: { check: 2 } });
    assert.deepEqual(usage.get("b"), { count: 1, errors: 0, last: "today", byTool: { verify_proof: 1 } });
    assert.equal(requests.at(-1).query.get("source"), "eq.api_key");
});

test("history reads, deletes and empty responses preserve the account and run boundaries", async t => {
    let respond = () => new Response(null, { status: 204 });
    const requests = transport(t, () => respond());
    assert.equal(await getRun("missing"), null);
    assert.equal(await matchingRun("missing", { tool: "check" }), null);
    assert.deepEqual(["id", "tool"].map(k => requests.at(-1).query.get(k)), ["eq.missing", "eq.check"]);
    assert.deepEqual(await listRuns(), []);
    assert.deepEqual(await verifiedProofs(), []);
    assert.deepEqual(await runFacets(), { tools: [], environments: [] });
    assert.deepEqual(await proofCounts(), { all: 0, okay: 0, week: 0, okayWeek: 0 });
    assert.equal((await keyUsage()).size, 0);
    await deleteRuns(["a", "b"]);
    assert.equal(requests.at(-1).query.get("id"), "in.(a,b)");
    await clearRuns("reader");
    assert.equal(requests.at(-1).query.get("user_id"), "eq.reader");
    assert.equal(requests.at(-1).method, "DELETE");
    respond = () => Response.json([{ id: "a", request: { content: "theorem" } }]);
    assert.equal((await getRun("a")).request.content, "theorem");
    assert.equal(requests.at(-1).query.get("id"), "eq.a");
    respond = () => Response.json({ message: "unavailable" }, { status: 400 });
    for (const operation of [() => listRuns(), () => getRun("a"), () => allRuns(), () => clearRuns("reader"),
        () => deleteRuns(["a"]), () => verifiedProofs(), () => keyUsage(), () => matchingRun("a", {}), () => proofCounts()])
        await assert.rejects(operation, e => e.message === "unavailable");
});

test("only complete Engine requests can be re-run, including when just the response was shortened", () => {
    for (const request of [undefined, null, "cut", []]) assert.equal(completeRunRequest({ request }), false);
    assert.equal(completeRunRequest(null), false);
    const request = { formal_statement: "theorem p : True := sorry", content: "theorem p : True := trivial", options: null };
    assert.equal(completeRunRequest({ request, truncated: true }), true);
    for (const partial of [{ _truncated: true, _bytes: 300000 }, { documents: { _truncated: true, _bytes: 600000 } },
        { content: "prefix… [2300 more characters]" }, { content: "legacy… [-874 more characters]" }])
        assert.equal(completeRunRequest({ request: partial, truncated: true }), false);
    assert.equal(completeRunRequest({ request: { content: "… [10 more characters]" }, truncated: false }), true);
});

test("live history observes only inserts for the subscribed account and releases the channel", t => {
    const on = t.mock.fn(() => channel), subscribe = t.mock.fn(() => channel);
    const channel = { on, subscribe };
    const create = t.mock.method(db, "channel", () => channel);
    const remove = t.mock.method(db, "removeChannel", () => {});
    const received = [];
    const stop = subscribeRuns("account", row => received.push(row));
    assert.deepEqual(create.mock.calls[0].arguments, ["engine_runs:account"]);
    const [kind, filter, deliver] = on.mock.calls[0].arguments;
    assert.equal(kind, "postgres_changes");
    assert.deepEqual(filter, { event: "INSERT", schema: "public", table: "engine_runs", filter: "user_id=eq.account" });
    deliver({ new: { id: "run" } });
    assert.deepEqual(received, [{ id: "run" }]);
    stop();
    assert.equal(remove.mock.calls[0].arguments[0], channel);
});
