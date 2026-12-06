import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import { fromStore, writable } from "svelte/store";
import Docs from "../src/app/routes/Docs.svelte";
import { getJSON } from "../src/lib/engine.js";
import { catalog } from "../src/app/lib/stores.svelte.js";
import { decodeShare } from "../src/app/lib/form.js";
import { navigate } from "../src/app/lib/router.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));
vi.mock(import("../src/lib/engine.js"), async original => ({ ...await original(), base: () => "", getJSON: vi.fn() }));
vi.mock(import("../src/app/lib/router.js"), async original => ({ ...await original(), navigate: vi.fn() }));

const source = "example : 1 + 1 = 2 := by decide";
const example = { environment: "core", content: source };
const entries = [
    ["index", "Start"], ["environments/index", "Environment catalog"], ["environments/core", "Core"],
    ["guides/proofs", "Proofs"], ["guides/next", "Next"], ["setup/configuration", "Configuration"],
    ["tools/check", "Check"], ["troubleshooting", "Troubleshooting"], ["changelog", "Release notes"],
].map(([slug, title]) => ({ slug, title }));
const guide = "# Proofs\n## Addition identity\nUse the [tool](../tools/check.md#usage).\n## Second\nRead [the list](/v1/docs/pages.json).";
const pages = {
    "environments/core": "# Core\n## Proof\n```lean\n" + source + "\n```",
    "guides/proofs": guide, "tools/check": "# Check\n## Usage\nSend the request.", "index": "# Start",
};
let view, routes, raw, manifest, search, savedURL;
const route = slug => ({ name: "doc", params: slug ? { slug } : {} });
function show(slug) {
    routes = writable(route(slug));
    const current = fromStore(routes);
    view = mount(Docs, { target: document.body, props: { get route() { return current.current; } } });
}
beforeEach(() => {
    savedURL = location.href;
    Object.assign(catalog, { environments: [{ name: "core" }], tools: { check: { http_example: "curl -d '" + JSON.stringify(example) + "'" } }, error: "" });
    manifest = vi.fn(async () => ({ pages: entries }));
    search = vi.fn(async () => ({ pages: entries.map(entry => ({ ...entry, markdown: pages[entry.slug] ?? "" })) }));
    getJSON.mockImplementation(url => {
        if (url === "/v1/docs/pages.json") return manifest();
        if (url === "/v1/docs/all.json") return search();
        throw new Error("Unexpected Engine request " + url);
    });
    raw = vi.spyOn(window, "fetch").mockImplementation(async (url) => {
        const slug = String(url).slice("/v1/docs/raw/".length, -3);
        return Object.hasOwn(pages, slug) ? new Response(pages[slug]) : new Response("", { status: 404 });
    });
});
afterEach(async () => {
    await unmount(view);
    document.body.replaceChildren();
    history.replaceState(null, "", savedURL);
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

test("readers can select a guide, follow a section, and bookmark the raw source", async () => {
    show("guides/proofs");
    await expect.element(page.getByRole("heading", { name: "Proofs", exact: true })).toBeVisible();
    const article = page.getByRole("article");
    await expect.element(article.getByRole("link", { name: "tool", exact: true })).toHaveAttribute("href", "/app/docs/tools/check#usage");
    await expect.element(article.getByRole("link", { name: "the list" })).toHaveAttribute("href", "/v1/docs/pages.json");
    await expect.element(article.getByRole("link", { name: "View Markdown" })).toHaveAttribute("href", "/v1/docs/raw/guides/proofs.md");
    const adjacent = page.getByRole("navigation", { name: "Adjacent pages" });
    expect(adjacent.getByRole("link").elements().length).toBe(2);
    await page.getByRole("complementary", { name: "On this page" }).getByRole("link", { name: "Second" }).click();
    expect(location.hash).toBe("#second");
    await page.getByLabelText("Environment guide").selectOptions("environments/core");
    expect(navigate).toHaveBeenLastCalledWith("/app/docs/environments/core");
    await page.getByLabelText("Browse documentation").selectOptions("tools/check");
    expect(navigate).toHaveBeenLastCalledWith("/app/docs/tools/check");
});

test("a tool or version guide opens exactly the displayed request in an available environment", async () => {
    show("tools/check");
    const open = page.getByRole("link", { name: "Try this tool" });
    await expect.element(open).toBeVisible();
    const decode = link => decodeShare(new URL(link.element().href).search.replace("?", "#"));
    expect(decode(open)).toEqual({ tool: "check", ...example });
    routes.set(route("environments/core"));
    const proof = page.getByRole("link", { name: "Open this proof in the workbench" });
    await expect.element(proof).toBeVisible();
    expect(decode(proof)).toEqual({ tool: "check", ...example });
    const copy = page.getByRole("button", { name: "Copy", exact: true });
    const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValueOnce();
    await copy.click();
    expect(clipboard).toHaveBeenCalledWith(source);
    await expect.element(page.getByRole("button", { name: "Copied" })).toBeVisible();
    catalog.environments = [];
    await expect.element(proof).not.toBeInTheDocument();
    routes.set(route("tools/check"));
    await expect.element(page.getByRole("link", { name: /Example worker unavailable/ })).toHaveAttribute("href", "/app/docs/environments/index");
    await expect.element(open).not.toBeInTheDocument();
});

test("search falls back to titles, retries full text and supports keyboard selection", async () => {
    search.mockResolvedValueOnce({ pages: null });
    show();
    const box = page.getByRole("searchbox", { name: "Search the docs" });
    await box.fill("Proofs");
    await expect.element(page.getByText("Page text unavailable. Showing title matches.")).toBeVisible();
    const results = page.getByRole("list", { name: "Search results" });
    await expect.element(results.getByRole("link", { name: "Proofs", exact: true })).toHaveAttribute("href", "/app/docs/guides/proofs");
    await page.getByRole("button", { name: "Retry search" }).click();
    await box.fill("Addition identity");
    const hit = results.getByRole("link");
    await expect.element(hit).toHaveAttribute("href", "/app/docs/guides/proofs#addition-identity");
    await box.click();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(hit).toHaveFocus();
    const click = vi.fn(event => event.preventDefault());
    hit.element().addEventListener("click", click, { once: true });
    await box.click();
    await userEvent.keyboard("{Enter}");
    expect(click).toHaveBeenCalledOnce();
    await expect.element(box).toHaveValue("");
    await box.fill("no-such-word");
    await expect.element(page.getByText("No matching pages.")).toBeVisible();
    await box.click();
    await userEvent.keyboard("{Escape}");
    await expect.element(box).toHaveValue("");
    expect(search).toHaveBeenCalledTimes(2);
});

test("an old guide response and a failed lookup leave the selected guide in control", async () => {
    const pending = Promise.withResolvers();
    raw.mockImplementationOnce(() => pending.promise);
    show("guides/slow");
    await vi.waitFor(() => expect(raw).toHaveBeenCalled());
    const signal = raw.mock.calls[0][1].signal;
    routes.set(route("guides/missing"));
    await expect.element(page.getByText("There is no page with this address.")).toBeVisible();
    expect(signal.aborted).toBe(true);
    pending.resolve(new Response("# Obsolete"));
    await tick();
    await expect.element(page.getByRole("heading", { name: "Page not available" })).toBeVisible();
    raw.mockResolvedValueOnce(new Response("", { status: 503 }));
    routes.set(route("guides/offline"));
    await expect.element(page.getByText("HTTP 503")).toBeVisible();
    routes.set(route("guides/proofs"));
    await expect.element(page.getByRole("heading", { name: "Proofs", exact: true })).toBeVisible();
});

test("the bundled portal guide stays readable while the page manifest is offline", async () => {
    manifest.mockRejectedValueOnce(new Error("maintenance"));
    show("portal");
    await expect.element(page.getByRole("alert")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Check a theorem" })).toBeVisible();
    const rawLink = page.getByRole("link", { name: "View Markdown" });
    expect(rawLink.element().getAttribute("href")).toMatch(/portal.*\.md/);
    expect(raw).not.toHaveBeenCalled();
});
