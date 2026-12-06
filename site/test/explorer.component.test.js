import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import Explorer from "../src/app/components/Explorer.svelte";
import { auth } from "../src/app/lib/stores.svelte.js";
import { loadExplorer } from "../src/app/data/explorer.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));
vi.mock(import("../src/app/data/explorer.js"), async original => ({ ...await original(), loadExplorer: vi.fn() }));

const main = { id: "a", name: "Main.lean", user_id: "owner" };
const helper = { id: "b", name: "Lib/Helper.lean", user_id: "owner" };
const loose = { id: "c", name: "Loose.lean", user_id: "owner" };
const project = { id: "algebra", name: "Algebra", role: "owner", files: [main, helper],
    summary: { proved: 1, theorems: 2, by_file: { "Main.lean": { errors: 1 } } } };
const data = { projects: [project], files: [loose] };
const row = name => page.getByRole("treeitem", { name, exact: true });
const button = name => page.getByRole("button", { name, exact: true });
const menu = name => page.getByRole("menuitem", { name, exact: true });
let explorer;

function show(props = {}) { explorer = mount(Explorer, { target: document.body, props }); }
beforeEach(() => {
    localStorage.removeItem("wb.explorer");
    auth.session = { user: { id: "owner" } };
    loadExplorer.mockReset().mockResolvedValue(data);
});
afterEach(async () => {
    if (explorer) await unmount(explorer);
    explorer = null;
    document.body.replaceChildren();
    localStorage.removeItem("wb.explorer");
});

test("a delayed refresh cannot replace newer files or surface an outdated error", async () => {
    const old = Promise.withResolvers(), failing = Promise.withResolvers(), loaded = vi.fn();
    loadExplorer.mockReturnValueOnce(old.promise);
    show({ onloaded: loaded });
    await tick();
    await explorer.refresh();
    await expect.element(row("Algebra")).toBeVisible();
    old.resolve({ projects: [], files: [] });
    await tick(); await old.promise;
    await expect.element(row("Algebra")).toBeVisible();
    expect(loaded).toHaveBeenCalledTimes(1);
    loadExplorer.mockReturnValueOnce(failing.promise);
    const stale = explorer.refresh();
    await explorer.refresh();
    failing.reject(new Error("superseded request"));
    await stale;
    expect(document.querySelector('[role="alert"]')).toBeNull();
});

test("switching accounts or signing out clears the old tree during pending reads", async () => {
    const second = Promise.withResolvers(), third = Promise.withResolvers();
    const loaded = vi.fn();
    show({ onloaded: loaded });
    await expect.element(row("Algebra")).toBeVisible();
    loadExplorer.mockReturnValueOnce(second.promise);
    auth.session = { user: { id: "another" } };
    await tick();
    expect(document.querySelector('[aria-label="Algebra"]')).toBeNull();
    auth.session = null; await tick();
    await expect.element(page.getByRole("link", { name: "Sign in" })).toBeVisible();
    second.resolve(data); await second.promise; await tick();
    loadExplorer.mockReturnValueOnce(third.promise);
    auth.session = { user: { id: "third" } }; await tick();
    expect(document.querySelector('[aria-label="Algebra"]')).toBeNull();
    expect(loaded.mock.calls.filter(([value]) => value.projects.length)).toHaveLength(1);
    third.resolve({ projects: [], files: [] });
    await expect.element(page.getByRole("link", { name: "Create one" })).toBeVisible();
});

test("rapid clicks on different files preview each and a double click pins only once", async () => {
    const opened = vi.fn();
    show({ onopen: opened, expandProject: project.id });
    const first = row(main.name).getByRole("button", { name: "Main.lean", exact: true });
    const second = row(helper.name).getByRole("button", { name: "Helper.lean", exact: true });
    await expect.element(second).toBeVisible();
    // Native click detail distinguishes a new single click from the second click of a double click.
    for (const target of [first.element(), second.element()]) target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    second.element().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
    second.element().dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    expect(opened.mock.calls.map(([f, opts]) => [f.id, opts.preview])).toEqual([["a", true], ["b", true], ["b", false]]);
});

test("search, nested folders, open editors and file actions use the selected file", async () => {
    const actions = { onrename: vi.fn(), onclose: vi.fn(), onactivate: vi.fn(), onaddtoproject: vi.fn(), onopen: vi.fn(), onnewfile: vi.fn() };
    show({ ...actions, tabs: [{ key: "main", file: main, name: main.name }], activeKey: "main", isDirty: () => true });
    await expect.element(row(project.name)).toBeVisible();
    await button("Algebra 1/2").click();
    await row("Lib").getByRole("button", { name: "Lib", exact: true }).click();
    expect(document.querySelector('[aria-label="Lib/Helper.lean"]')).toBeNull();
    await page.getByRole("searchbox", { name: "Filter the explorer" }).fill("hpr");
    await expect.element(row(helper.name)).toBeVisible();
    await button("Actions for Lib/Helper.lean").click(); await menu("Rename…").click();
    expect(actions.onrename.mock.calls[0][0].id).toBe(helper.id);
    await page.getByRole("searchbox").fill("");
    await button("Actions for Loose.lean").click(); await menu("Algebra").click();
    expect(actions.onaddtoproject.mock.calls[0].map(x => x.id)).toEqual([loose.id, project.id]);
    await button("Actions for project Algebra").click(); await menu("Open all files").click();
    expect(actions.onopen.mock.calls.map(([f, o]) => [f.id, o.activate])).toEqual([["a", true], ["b", false]]);
    await button("Close Main.lean").click(); expect(actions.onclose).toHaveBeenCalledWith("main");
    await button("New file").click(); expect(actions.onnewfile).toHaveBeenCalledWith(null);
    await button("Collapse all").click();
    expect(JSON.parse(localStorage.getItem("wb.explorer")).expanded).toEqual([]);
});

test("a failed refresh can be retried with the same account", async () => {
    loadExplorer.mockRejectedValueOnce(new Error("database unavailable"));
    show();
    await expect.element(page.getByRole("alert")).toHaveTextContent("database unavailable");
    await button("Refresh").click();
    await expect.element(row("Algebra")).toBeVisible();
    expect(document.querySelector('[role="alert"]')).toBeNull();
});
