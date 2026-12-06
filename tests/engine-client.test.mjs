import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { beforeEach, mock, test } from "node:test";

const sessionModule = 'data:text/javascript,export const db = {auth: {getSession() {}}}';
const session = await import(sessionModule);
const hooks = registerHooks({
    resolve(specifier, context, next) {
        if (specifier === "./supabase.js" && context.parentURL.endsWith("/src/lib/engine.js"))
            return { url: sessionModule, shortCircuit: true };
        return next(specifier, context);
    },
});
const { base, origin, getJSON, runTool, fatal, EngineError } = await import("../site/src/lib/engine.js");
hooks.deregister();

let fetchRequest, getSession, storage;
beforeEach(t => {
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    storage = mock.fn(() => null);
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: storage } });
    Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "https://portal.example" } });
    t.after(() => {
        for (const [name, original] of [["location", originalLocation], ["localStorage", originalStorage]]) {
            if (original) Object.defineProperty(globalThis, name, original);
            else delete globalThis[name];
        }
    });
    fetchRequest = t.mock.method(globalThis, "fetch", async () => Response.json({ okay: true }));
    getSession = t.mock.method(session.db.auth, "getSession", async () => ({ data: { session: null } }));
});

test("catalog requests use the configured origin and carry through cancellation without consulting the session", async () => {
    const controller = new AbortController();
    assert.equal(base(), "");
    assert.equal(origin(), "https://portal.example");
    storage.mock.mockImplementation(() => "http://127.0.0.1:8420///");
    assert.equal(origin(), "http://127.0.0.1:8420");
    assert.deepEqual(await getJSON("/v1/tools", { signal: controller.signal }), { okay: true });
    assert.deepEqual(fetchRequest.mock.calls[0].arguments, ["http://127.0.0.1:8420/v1/tools",
        { headers: { Accept: "application/json" }, signal: controller.signal }]);
    assert.equal(getSession.mock.callCount(), 0);
    storage.mock.mockImplementation(() => { throw Error("no browser storage"); });
    assert.equal(base(), "");
});

test("tool calls send the current user's JSON request and recover from an unavailable session", async () => {
    const submitted = { content: "theorem check : True := by trivial" };
    const controller = new AbortController();
    getSession.mock.mockImplementationOnce(async () => ({ data: { session: { access_token: "fixture" } } }));
    await runTool("verify proof", submitted, { signal: controller.signal });
    const [url, init] = fetchRequest.mock.calls[0].arguments;
    assert.equal(url, "/api/v1/verify%20proof");
    assert.deepEqual(init, { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json",
        Authorization: "Bearer fixture" }, body: JSON.stringify(submitted), signal: controller.signal });
    await runTool("check", submitted);
    getSession.mock.mockImplementationOnce(async () => { throw Error("signed out"); });
    await runTool("check", submitted);
    for (const call of fetchRequest.mock.calls.slice(1))
        assert.equal(call.arguments[1].headers.Authorization, undefined);
});

test("busy and unsuccessful HTTP responses retain the gateway detail and status", async () => {
    const cases = [
        [429, { detail: "pool occupied" }, "", "busy", "pool occupied"],
        [429, null, "", "busy", "Too many active requests. Wait a moment and try again."],
        [401, { detail: "sign in", user_error: "other" }, "", "http", "sign in (HTTP 401)"],
        [400, { user_error: "bad import" }, "", "http", "bad import (HTTP 400)"],
        [500, { error: "worker exited" }, "", "http", "worker exited (HTTP 500)"],
        [502, "not JSON", "Bad Gateway", "http", "Bad Gateway (HTTP 502)"],
        [503, null, "", "http", "HTTP 503"],
    ];
    for (const [status, body, statusText, kind, message] of cases) {
        fetchRequest.mock.mockImplementationOnce(async () =>
            new Response(typeof body === "string" ? body : JSON.stringify(body), { status, statusText }));
        await assert.rejects(getJSON("/v1/status"), err =>
            err instanceof EngineError && err.kind === kind && err.status === status && err.message === message);
    }
});

test("cancelling before headers or during the response body has the same user-visible outcome", async () => {
    const abort = new DOMException("request aborted", "AbortError");
    fetchRequest.mock.mockImplementationOnce(async () => { throw abort; });
    await assert.rejects(getJSON("/v1/tools"), { kind: "aborted", message: "Cancelled." });
    fetchRequest.mock.mockImplementationOnce(async () => ({ status: 200, ok: true, async json() { throw abort; } }));
    await assert.rejects(getJSON("/v1/tools"), { kind: "aborted", message: "Cancelled." });
});

test("transport failure and an invalid success payload produce distinct error messages", async () => {
    fetchRequest.mock.mockImplementationOnce(async () => { throw TypeError("disconnected"); });
    await assert.rejects(getJSON("/v1/environments"), { kind: "network" });
    fetchRequest.mock.mockImplementationOnce(async () => new Response("<html>maintenance</html>"));
    await assert.rejects(getJSON("/v1/environments"), { kind: "http", status: 200, message: /wasn't JSON/ });
});

test("successful HTTP envelopes preserve proof verdicts and identify tool errors", () => {
    for (const normal of [undefined, "text", { okay: false, lean_messages: [] }]) assert.equal(fatal(normal), null);
    assert.deepEqual(fatal({ user_error: "invalid imports", internal_error: "other" }),
        { kind: "user", title: "Request problem", message: "invalid imports" });
    assert.deepEqual(fatal({ internal_error: "worker exited" }),
        { kind: "internal", title: "Internal error", message: "worker exited" });
    for (const [type, title] of [["LeanTimeout", "Timed out"], ["LeanResourceExceeded", "Out of resources"], ["Other", "Error"]])
        assert.deepEqual(fatal({ error: "details", error_type: type }), { kind: "error", title, type, message: "details" });
});
