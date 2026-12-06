import assert from "node:assert/strict";
import { test } from "node:test";
import { db, loadPortalModule, transport } from "./portal-data.mjs";

const { GATEWAYS, gatewayOf, hostOf, getProverStatus, watchProverStatus, proverState, getServiceSpend,
    getModelKey, keyCheck, gatewayBase, saveModelKey, removeModelKey, keyBudget, usd, tokens, usageLine,
    providerLabel, getProverAccess, requestProverAccess } = await loadPortalModule("app/data/prover.js");
const now = Date.UTC(2026, 0, 1);
const fresh = { checked_at: new Date(now).toISOString() };
const form = { gateway: "custom", baseUrl: "https://models.example/v1/", model: " proof ", apiKey: "x".repeat(20),
    spendLimit: "5", useWhen: "offline" };

test("a service needs a usable heartbeat before the portal calls it online", () => {
    assert.equal(proverState(null).kind, "unknown");
    for (const row of [{}, { checked_at: "unavailable" }])
        assert.equal(proverState({ ...row, serving: "shared" }, now).kind, "unknown");
    const row = { ...fresh, worker_alive_at: new Date(now - 300_000).toISOString(), serving: "shared" };
    assert.equal(proverState(row, now).kind, "online");
    assert.equal(proverState(row, now + 1).kind, "down");
});

test("personal model limits below one cent fail before writing the account setting", async t => {
    const requests = transport(t, () => new Response(null, { status: 201 }));
    await assert.rejects(saveModelKey({ ...form, spendLimit: "0.001" }), /spend limit/);
    assert.deepEqual(requests, []);
});

test("worker capabilities distinguish available sandboxes, model routes, retrieval and shared credit", () => {
    const shared = proverState({ ...fresh, pool: "local", serving: "shared", model: "proof", retrieval: true,
        retrieval_detail: "ready", harness: "dev", lean: "Lean 4", user_credit_usd: "4.50" }, now);
    assert.deepEqual([shared.kind, shared.fallback, shared.runtime, shared.sandboxes, shared.credit],
        ["online", true, "harness dev · Lean 4", "on our server", 4.5]);
    assert.match(shared.credentials, /proof/);
    assert.deepEqual(shared.search, { on: true, detail: "ready" });
    assert.match(proverState({ ...fresh, serving: "shared" }, now).credentials, /the model/);
    for (const status of [{ vista_via: "litellm", model: "math", endpoint: "cluster" }, { serving_detail: "available" }, {}]) {
        const via = proverState({ ...fresh, ...status, pool: "tapis", serving: "vista" }, now);
        assert.equal(via.kind, "online");
        assert.match(via.sandboxes, /TACC/);
        assert.equal(via.credentials.includes("gateway"), status.vista_via === "litellm");
        assert.match(via.detail, /cluster|available|VISTA/);
    }
    for (const detail of ["unavailable", ""]) {
        const offline = proverState({ ...fresh, pool_detail: detail, pool_online: false, serving: "shared" }, now);
        assert.equal(offline.kind, "pool");
        assert.equal(offline.detail, detail || "Neither TACC pods nor the server's containers can start.");
        const personal = proverState({ ...fresh, serving_detail: detail }, now);
        assert.equal(personal.kind, "own");
        assert.ok(personal.detail);
    }
});

test("the account reads the public status, key metadata, aggregate spend and own access result", async t => {
    const calls = transport(t, ({ path, method, query, body }) => {
        if (path.endsWith("/prover_status")) {
            assert.equal(query.get("id"), "eq.1");
            return Response.json([fresh]);
        }
        if (path.endsWith("/model_keys")) {
            const fields = query.get("select").split(/,\s*/);
            assert.ok(fields.includes("key_hint") && fields.includes("checked_at") && fields.includes("spent_usd"));
            assert.ok(!fields.includes("api_key") && !fields.includes("*"));
            return Response.json([{ key_hint: "last" }]);
        }
        if (path.endsWith("/shared_model_spend")) return Response.json("0.25");
        if (path.endsWith("/prover_access")) return Response.json([]);
        assert.ok(path.endsWith("/rpc/request_prover_access"));
        assert.equal(method, "POST");
        assert.ok(["", "Lean project"].includes(body.note));
        return Response.json("requested");
    });
    assert.deepEqual(await getProverStatus(), fresh);
    assert.deepEqual(await getModelKey(), { key_hint: "last" });
    assert.equal(await getServiceSpend(), 0.25);
    assert.equal(await getProverAccess(), null);
    assert.equal(await requestProverAccess(), "requested");
    assert.equal(await requestProverAccess("Lean project"), "requested");
    assert.equal(calls.length, 6);
});

test("approved status survives readback and failures reach the calling form", async t => {
    const calls = transport(t, (_, n) => n === 1 ? Response.json([{ status: "approved" }]) :
        Response.json({ message: "service unavailable" }, { status: 403 }));
    assert.equal(await getProverAccess(), "approved");
    for (const read of [getProverStatus, getModelKey, getServiceSpend, getProverAccess, requestProverAccess,
        removeModelKey, () => saveModelKey(form)])
        await assert.rejects(read(), error => error.message === "service unavailable");
    assert.equal(calls.length, 8);
});

test("prover status subscribes once and unsubscribes the same channel", t => {
    const onChange = t.mock.fn();
    const channel = { on: t.mock.fn(() => channel), subscribe: t.mock.fn(() => channel) };
    const open = t.mock.method(db, "channel", () => channel);
    const remove = t.mock.method(db, "removeChannel", async () => "ok");
    const stop = watchProverStatus(onChange);
    assert.deepEqual(open.mock.calls[0].arguments, ["prover_status"]);
    assert.deepEqual(channel.on.mock.calls[0].arguments, ["postgres_changes", { event: "*", schema: "public", table: "prover_status" }, onChange]);
    assert.equal(channel.subscribe.mock.callCount(), 1);
    stop();
    assert.deepEqual(remove.mock.calls[0].arguments, [channel]);
});

test("creating, editing, rotating and removing a model setting send only the intended fields", async t => {
    const calls = transport(t, () => new Response(null, { status: 204 }));
    await saveModelKey(form);
    const first = calls[0];
    assert.equal(first.path, "/rest/v1/model_keys");
    assert.equal(first.method, "POST");
    assert.deepEqual(first.body, { gateway: "custom", base_url: "https://models.example/v1", model: "proof",
        api_key: form.apiKey, key_hint: "xxxx", spend_limit_usd: 5, use_when: "offline",
        price_input: null, price_cached: null, price_output: null });
    const existing = { user_id: "owner", base_url: first.body.base_url };
    await saveModelKey({ ...form, existing, apiKey: undefined, spendLimit: "0.01", useWhen: "always",
        priceInput: "2", priceCached: "0", priceOutput: "10" });
    const edit = calls[1];
    assert.equal(edit.method, "PATCH");
    assert.equal(edit.query.get("user_id"), "eq.owner");
    assert.ok(!("api_key" in edit.body) && !("key_hint" in edit.body));
    assert.deepEqual([edit.body.spend_limit_usd, edit.body.price_input, edit.body.price_cached, edit.body.price_output], [0.01, 2, 0, 10]);
    await saveModelKey({ ...form, existing, gateway: "openai", spendLimit: "1000", apiKey: "y".repeat(20) });
    assert.equal(calls[2].body.base_url, gatewayOf("openai").base);
    assert.equal(calls[2].body.key_hint, "yyyy");
    await removeModelKey();
    assert.equal(calls[3].method, "DELETE");
    assert.equal(calls[3].query.get("user_id"), "not.is.null");
});

test("invalid routes, prices and incomplete credentials never reach the database", async t => {
    const requests = transport(t, () => new Response(null, { status: 204 }));
    assert.equal(gatewayOf("new-provider").id, "custom");
    assert.deepEqual(GATEWAYS.map(g => g.id), ["openrouter", "openai", "custom"]);
    assert.equal(hostOf("https://models.example:8443/v1"), "models.example:8443");
    assert.equal(hostOf("unfinished"), "");
    assert.equal(gatewayBase("  https://models.example:443/v1///  "), "https://models.example:443/v1");
    for (const baseUrl of [undefined, "http://models.example", "https://person@models.example", "https://models.example?q=1", "https://models.example#item", "https://models.example/%20"])
        assert.throws(() => gatewayBase(baseUrl), /gateway/);
    for (const [patch, expected] of [
        [{ model: null }, /model's id/], [{ model: "two words" }, /model's id/], [{ model: "a".repeat(201) }, /model's id/],
        [{ spendLimit: "bad" }, /spend limit/], [{ spendLimit: 1001 }, /spend limit/], [{ useWhen: "sometimes" }, /when/],
        [{ apiKey: "short" }, /Paste/], [{ apiKey: "a ".repeat(21) }, /API key/], [{ apiKey: "a".repeat(401) }, /API key/],
        [{ existing: { user_id: "owner", base_url: "https://elsewhere.example/v1" }, apiKey: "" }, /changed the gateway/],
        [{ priceInput: "2" }, /both/], [{ priceOutput: "2" }, /both/], [{ priceInput: -1 }, /input price/],
        [{ priceCached: "bad" }, /cached-input price/], [{ priceOutput: 100000 }, /output price/],
    ]) await assert.rejects(saveModelKey({ ...form, ...patch }), expected);
    assert.deepEqual(requests, []);
});

test("usage and gateway indicators show waiting, failed, healthy and exhausted account settings", () => {
    assert.equal(keyCheck(null), null);
    assert.equal(keyCheck({}).state, "checking");
    assert.deepEqual(keyCheck({ checked_at: "today", check_error: "model unavailable" }), { state: "failed", text: "model unavailable" });
    assert.equal(keyCheck({ checked_at: "today" }).state, "ok");
    assert.equal(keyBudget(null), null);
    assert.deepEqual(keyBudget({}), { spent: 0, limit: 0, remaining: 0, exhausted: true, fraction: 0 });
    assert.deepEqual(keyBudget({ spent_usd: "1", spend_limit_usd: "4" }), { spent: 1, limit: 4, remaining: 3, exhausted: false, fraction: 0.25 });
    assert.deepEqual(keyBudget({ spent_usd: 5, spend_limit_usd: 3 }), { spent: 5, limit: 3, remaining: 0, exhausted: true, fraction: 1 });
    assert.deepEqual([usd(null), usd(0.001), usd(12.125, 3)], ["$0.00", "<$0.01", "$12.125"]);
    assert.deepEqual([tokens(null), tokens(999), tokens(1250), tokens(12345), tokens(4200000)], ["0", "999", "1.3k", "12k", "4.2M"]);
    assert.equal(usageLine(null), "");
    assert.equal(usageLine({}), "0 in · 0 out");
    assert.equal(usageLine({ input_tokens: 100, cached_input_tokens: 10, output_tokens: 80, reasoning_tokens: 20, turns: 1 }),
        "100 in (10 cached) · 80 out (20 reasoning) · 1 turn");
    assert.equal(usageLine({ turns: 2 }), "0 in · 0 out · 2 turns");
    assert.deepEqual(["shared", "own", "vista", null].map(provider => providerLabel(provider ? { provider } : null)),
        ["a model Eureka provides", "your own model key", "Eureka on VISTA", ""]);
});
