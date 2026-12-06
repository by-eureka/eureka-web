import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import Api from "../src/app/routes/Api.svelte";
import { auth, catalog, prefs } from "../src/app/lib/stores.svelte.js";
import { keyUsage } from "../src/app/data/runs.js";
import { db } from "../src/lib/supabase.js";
import { KEY_PLACEHOLDER } from "../src/app/lib/snippets.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: { from: vi.fn() } }));
vi.mock(import("../src/app/data/runs.js"), () => ({ keyUsage: vi.fn() }));

const account = id => ({ user: { id } });
const row = { id: "one", key_prefix: "ek_012345678", label: "Laptop", revoked: false, created_at: "2026-01-10", last_used_at: null };
const query = { select: vi.fn(), insert: vi.fn(), update: vi.fn(), order: vi.fn(), eq: vi.fn() };
const code = () => document.querySelector('[aria-labelledby="snippets-title"] pre code').textContent;
const show = () => { view = mount(Api, { target: document.body }); };
const button = name => page.getByRole("button", { name, exact: true });
let view;

beforeEach(() => {
    vi.resetAllMocks();
    auth.session = account("reader");
    Object.assign(catalog, { tools: { check: {}, verify_proof: {}, rename: {}, merge: {} }, environments: [{ name: "core" }] });
    prefs.environment = "core";
    db.from.mockReturnValue(query);
    query.select.mockReturnValue(query);
    query.update.mockReturnValue(query);
    query.order.mockResolvedValue({ data: [], error: null });
    keyUsage.mockResolvedValue(new Map());
});
afterEach(async () => {
    if (view) await unmount(view);
    view = null;
    localStorage.removeItem("wb.draft");
    document.body.replaceChildren();
    vi.restoreAllMocks();
});

test("a reader can copy the selected tool and choose one of their active key prefixes", async () => {
    localStorage.setItem("wb.draft", JSON.stringify({ name: "Scratch.lean", text: "example : True := trivial" }));
    const old = { ...row, id: "old", key_prefix: "ek_abcdef012", label: "Retired", revoked: true };
    query.order.mockResolvedValue({ data: [row, old], error: null });
    keyUsage.mockResolvedValue(new Map([["one", { count: 3, errors: 1, byTool: { check: 2, rename: 1 } }]]));
    show();
    await expect.element(page.getByText(/Built from the workbench's current draft \(Scratch.lean\)/)).toBeVisible();
    await expect.element(page.getByRole("cell", { name: "check 2 · rename 1" })).toBeVisible();
    await expect.element(page.getByText("never", { exact: false }).first()).toBeVisible();
    const key = page.getByLabelText("Key", { exact: true });
    await key.selectOptions("one");
    expect([...key.element().options].map(o => o.value)).toEqual(["", "one"]);
    const tool = page.getByLabelText("Tool", { exact: true });
    for (const [name, field] of [["verify_proof", "formal_statement"], ["rename", "declarations"], ["merge", "documents"], ["check", "content"]]) {
        await tool.selectOptions(name);
        const text = code();
        expect(text).toContain("/api/v1/" + name);
        expect(text).toContain('"' + field + '"');
        expect(text).toContain("example : True := trivial");
        expect(text).toContain(row.key_prefix + "…(your full key)");
    }
    await button("Python").click();
    expect(code()).toContain("await client.check(");
    await button("CLI").click();
    expect(code()).toContain("axle check -");
});

test("creating and retiring a key updates the snippet picker on the same page", async () => {
    query.order.mockResolvedValueOnce({ data: [], error: null })
        .mockResolvedValueOnce({ data: [{ ...row, last_used_at: row.created_at }], error: null })
        .mockResolvedValueOnce({ data: [{ ...row, revoked: true }], error: null });
    query.insert.mockResolvedValue({ error: null });
    query.eq.mockResolvedValue({ error: null });
    show();
    await expect.element(page.getByText("No keys yet.", { exact: true })).toBeVisible();
    await page.getByLabelText("Label", { exact: true }).fill("Laptop");
    await button("Create key").click();
    await expect.element(page.getByRole("heading", { name: "Your new key" })).toBeVisible();
    const stored = query.insert.mock.calls[0][0];
    expect(Object.keys(stored).sort()).toEqual(["key_hash", "key_prefix", "label"]);
    expect(stored.key_hash).toMatch(/^[a-f0-9]{64}$/);
    await button("I've saved it").click();
    await page.getByLabelText("Key", { exact: true }).selectOptions("one");
    expect(code()).toContain(row.key_prefix);
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    await button("Revoke").click();
    expect(query.update).not.toHaveBeenCalled();
    await button("Revoke").click();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(query.eq).toHaveBeenCalledWith("id", row.id);
    await vi.waitFor(() => expect(code()).toContain(KEY_PLACEHOLDER));
    expect(code()).not.toContain(row.key_prefix);
});

test("a failed write is reported, and a previous account's delayed reads cannot populate the new account", async () => {
    const pending = Promise.withResolvers();
    const usage = Promise.withResolvers();
    keyUsage.mockReturnValueOnce(usage.promise).mockRejectedValueOnce(new Error("usage unavailable"));
    query.order.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ data: [], error: null });
    query.insert.mockResolvedValueOnce({ error: { message: "Key limit reached" } });
    show();
    await expect.element(page.getByText("Loading…", { exact: true })).toBeVisible();
    auth.session = account("second");
    await expect.element(page.getByText("No keys yet.", { exact: true })).toBeVisible();
    pending.resolve({ data: [row], error: null });
    usage.resolve(new Map());
    await pending.promise;
    await button("Create key").click();
    await expect.element(page.getByText("Key limit reached", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Could not load key usage. Reload to try again.")).toBeVisible();
    expect(page.getByLabelText("Key", { exact: true }).elements()).toHaveLength(0);
    auth.session = null;
    await expect.element(page.getByText("Sign in to see usage.")).toBeVisible();
    expect(code()).toContain(KEY_PLACEHOLDER);
});

test("the portal shows loading, signed-out and query failure states without inventing usage totals", async () => {
    auth.session = undefined;
    query.order.mockResolvedValue({ data: null, error: { message: "Cannot read the key list" } });
    show();
    await expect.element(page.getByRole("heading", { name: "API" })).toBeVisible();
    expect(db.from).not.toHaveBeenCalled();
    auth.session = null;
    await expect.element(page.getByText("API keys belong to an account", { exact: true })).toBeVisible();
    auth.session = account("reader");
    await expect.element(page.getByRole("alert")).toHaveTextContent("Cannot read the key list");
    expect(page.getByRole("cell").elements()).toHaveLength(0);
});
