import assert from "node:assert/strict";
import { test } from "node:test";
import { db, loadPortalModule } from "./portal-data.mjs";

const { rememberReturn, takeReturnTo, finishTapisSignIn } = await loadPortalModule("app/lib/auth.js");

function browser(t, path) {
    const location = new URL(path, "https://portal.test");
    const values = new Map();
    const sessionStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
        removeItem: key => values.delete(key) };
    const history = { replaceState: (_, __, next) => { location.href = new URL(next, location).href; } };
    for (const [key, value] of Object.entries({ location, sessionStorage, history })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
    }
    return location;
}

test("sign-in returns once to the complete shared proof or line and keeps it across the callback", t => {
    const location = browser(t, "/app/");
    for (const path of ["/app/?project=algebra#L17", "/app/#req=proof", "/app/docs/portal#review-project-changes"]) {
        location.href = new URL(path, location).href;
        rememberReturn();
        location.href = new URL("/app/signin#tapis=fixture", location).href;
        rememberReturn();
        assert.equal(takeReturnTo(), path);
        assert.equal(takeReturnTo(), null);
    }
});

test("a reader without session storage can still use the sign-in page", t => {
    browser(t, "/app/runs");
    for (const method of ["setItem", "getItem"]) t.mock.method(sessionStorage, method, () => { throw new Error("unavailable"); });
    rememberReturn();
    assert.equal(takeReturnTo(), null);
});

test("redemption consumes the callback fragment and preserves the query on success or expiry", async t => {
    const location = browser(t, "/app/signin?from=project#tapis=fixture");
    const verify = t.mock.method(db.auth, "verifyOtp", async () => ({ error: null }));
    assert.deepEqual(await finishTapisSignIn(), { error: null });
    assert.deepEqual(verify.mock.calls[0].arguments, [{ token_hash: "fixture", type: "magiclink" }]);
    assert.equal(location.search, "?from=project");
    assert.equal(location.hash, "");
    assert.equal(await finishTapisSignIn(), null);
    verify.mock.mockImplementation(async () => ({ error: { message: "Expired link" } }));
    location.hash = "tapis=expired";
    assert.deepEqual(await finishTapisSignIn(), { error: "Expired link" });
    location.hash = "tapis_error=Cancelled";
    assert.deepEqual(await finishTapisSignIn(), { error: "Cancelled" });
    assert.equal(location.hash, "");
    assert.equal(verify.mock.callCount(), 2);
});

test("a failed redemption can be retried with a new token and the original return path", async t => {
    const path = "/app/projects/demo?file=Main.lean#L12";
    const location = browser(t, path);
    rememberReturn();
    location.href = new URL("/app/signin?from=project#tapis=first-token", location).href;
    const verify = t.mock.method(db.auth, "verifyOtp", async () => { throw new TypeError("Failed to fetch"); });
    assert.deepEqual(await finishTapisSignIn(), {
        error: "Could not finish signing in. Use the TACC sign-in link to try again.",
    });
    assert.equal(location.hash, "");
    assert.equal(location.search, "?from=project");
    assert.equal(await finishTapisSignIn(), null);
    assert.equal(verify.mock.callCount(), 1);

    verify.mock.mockImplementation(async () => ({ error: null }));
    location.hash = "tapis=second-token";
    assert.deepEqual(await finishTapisSignIn(), { error: null });
    assert.deepEqual(verify.mock.calls.map(call => call.arguments[0].token_hash), ["first-token", "second-token"]);
    assert.equal(takeReturnTo(), path);
});
