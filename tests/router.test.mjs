import assert from "node:assert/strict";
import { test } from "node:test";
import { href, linkHandler, match, navigate, start } from "../site/src/app/lib/router.js";

test("public route names round-trip through deep links and index pages", () => {
    for (const [name, path] of Object.entries({
        workbench: "/", prove: "/prove", signin: "/signin", runs: "/runs", proofs: "/proofs",
        files: "/files", environments: "/environments", docs: "/docs", status: "/status",
        api: "/api", projects: "/projects",
    })) {
        assert.equal(href(name), "/app" + path);
        assert.deepEqual(match(href(name)), { name, path, params: {} });
        assert.equal(match(href(name).replace(/\/$/, "") + "/index.html").name, name);
    }
    const id = "new/α #1";
    for (const [name, parent] of Object.entries({ job: "prove", run: "runs", file: "files", project: "projects", project_public: "p" })) {
        const url = href(name, { id });
        assert.equal(url, `/app/${parent}/new%2F%CE%B1%20%231`);
        assert.deepEqual(match(url + "/").params, { id });
        assert.equal(match(url).name, name);
    }
    const slug = "guides/δ proof";
    assert.equal(href("doc", { slug }), "/app/docs/guides/%CE%B4%20proof");
    assert.deepEqual(match(href("doc", { slug })).params, { slug });
    assert.equal(match(href("doc")).name, "docs");
    assert.equal(match(href("project")).name, "projects");
    for (const path of ["/", "/app", "/app/index.html"]) assert.equal(match(path).name, "workbench");
    assert.equal(href("unknown"), "/app/");
    assert.equal(match("/app/unknown").name, "notfound");
});

test("invalid percent escapes in a copied ID or guide link show the missing page", () => {
    for (const path of ["/p/bad%2", "/docs/a/%FF", "/prove/%E0%A4"]) {
        assert.deepEqual(match("/app" + path), { name: "notfound", params: {}, path });
    }
    assert.deepEqual(match("/app/p/100%25").params, { id: "100%" });
});

// Scope browser globals to one case. URL parsing, event dispatch and subscription lifetimes are real.
function browser(t) {
    const url = new URL("https://portal.test/app/docs?q=1#top");
    const window = new EventTarget();
    const history = { pushState: t.mock.fn((_, __, path) => { url.href = new URL(path, url).href; }),
        replaceState: t.mock.fn((_, __, path) => { url.href = new URL(path, url).href; }) };
    for (const [key, value] of Object.entries({ window, location: url, history })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
    }
    return { window, url, history };
}

test("each subscriber sees current history and unsubscribes independently", t => {
    const { window, url, history } = browser(t);
    const added = t.mock.method(window, "addEventListener");
    const removed = t.mock.method(window, "removeEventListener");
    const a = t.mock.fn(), b = t.mock.fn();
    const stopA = start(a), stopB = start(b);
    assert.deepEqual(a.mock.calls[0].arguments[0], { name: "docs", path: "/docs", params: {}, search: "?q=1", hash: "#top" });
    assert.equal(added.mock.callCount(), 1);
    navigate("/app/docs?q=1#top");
    assert.equal(history.pushState.mock.callCount(), 0);
    navigate("/app/projects/one");
    assert.deepEqual(b.mock.calls[1].arguments[0].params, { id: "one" });
    stopA();
    navigate("/app/files?sort=asc", { replace: true });
    assert.equal(history.replaceState.mock.callCount(), 1);
    url.href = "https://portal.test/app/docs#back";
    window.dispatchEvent(new Event("popstate"));
    assert.equal(b.mock.calls.at(-1).arguments[0].hash, "#back");
    assert.equal(a.mock.callCount(), 2);
    stopB();
    assert.equal(removed.mock.callCount(), 1);
    window.dispatchEvent(new Event("popstate"));
    assert.equal(b.mock.callCount(), 4);
});

test("in-app links preserve search and hash while native browser actions stay native", t => {
    const { history, url } = browser(t);
    const anchor = { href: "/app/docs?view=all#heading", hasAttribute: () => false };
    function click(link, overrides = {}) {
        const preventDefault = t.mock.fn();
        linkHandler({ button: 0, target: { closest: () => link }, preventDefault, ...overrides });
        return preventDefault.mock.callCount();
    }
    for (const override of [{ defaultPrevented: true }, { button: 1 }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { target: {} }])
        assert.equal(click(anchor, override), 0);
    for (const link of [null, { ...anchor, target: "_blank" }, { ...anchor, hasAttribute: key => key === "download" },
        ...["https://another.test/app/docs", "/home", "/apple", "#local"].map(href => ({ ...anchor, href }))])
        assert.equal(click(link), 0);
    assert.equal(history.pushState.mock.callCount(), 0);
    assert.equal(click(anchor), 1);
    assert.equal(url.search + url.hash, "?view=all#heading");
    assert.equal(click({ ...anchor, href: "/app" }), 1);
    assert.equal(url.pathname, "/app");
});
