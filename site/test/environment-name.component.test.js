import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { flushSync, mount, unmount } from "svelte";
import EnvName from "../src/app/components/EnvName.svelte";
import { catalog, loadFullCatalog } from "../src/app/lib/stores.svelte.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));

const labels = [];
function show(name) {
    labels.push(mount(EnvName, { target: document.body, props: { name } }));
    flushSync();
}

afterEach(async () => {
    while (labels.length) await unmount(labels.pop());
    catalog.full = null;
    catalog.environments = null;
    vi.unstubAllGlobals();
});

const library = { name: "library", lean_version: "4.35.0" };

test.each([
    ["unavailable", () => new Response("upstream offline", { status: 503 })],
    ["unexpected response", () => Response.json({ message: "maintenance" })],
])("an environment label recovers on the next visit after %s", async (_name, reply) => {
    const request = vi.fn().mockResolvedValueOnce(reply()).mockResolvedValueOnce(Response.json([library]));
    vi.stubGlobal("fetch", request);

    show("library");
    await expect(loadFullCatalog()).resolves.toEqual([]);
    await expect.element(page.getByTitle("library", { exact: true })).toBeVisible();
    expect(request).toHaveBeenCalledTimes(1);

    await unmount(labels.pop());
    show("library");
    await expect.element(page.getByText("· Lean 4.35.0", { exact: true })).toBeVisible();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.map(([url]) => new URL(url, location.href).pathname)).toEqual(["/v1/catalog", "/v1/catalog"]);
});

test("simultaneous lookups share one request and retain a successful empty catalog", async () => {
    const response = Promise.withResolvers();
    const request = vi.fn(() => response.promise);
    vi.stubGlobal("fetch", request);
    show("one");
    show("two");
    const pending = loadFullCatalog();
    expect(loadFullCatalog()).toBe(pending);
    expect(request).toHaveBeenCalledTimes(1);
    response.resolve(Response.json([]));
    await expect(pending).resolves.toEqual([]);
    show("three");
    await expect(loadFullCatalog()).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
});

test("a resident environment can be identified without fetching the full catalog", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    catalog.environments = [library];
    show("library");
    await expect.element(page.getByText("· Lean 4.35.0", { exact: true })).toBeVisible();
    expect(request).not.toHaveBeenCalled();
});

test("a result with no environment renders no label and makes no catalog request", () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    show("");
    expect(document.body.querySelector("span[title]")).toBeNull();
    expect(request).not.toHaveBeenCalled();
});
