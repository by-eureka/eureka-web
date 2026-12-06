import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import AskBox from "../src/app/components/AskBox.svelte";
import { ask } from "../src/app/data/repo.js";
import { toast } from "../src/app/lib/stores.svelte.js";

vi.mock(import("../src/app/data/repo.js"), () => ({ ask: vi.fn() }));
vi.mock(import("../src/app/lib/stores.svelte.js"), () => ({ toast: vi.fn() }));

const proof = "theorem first : True := by sorry\ntheorem second : True := by trivial";
const source = { path: "sources/paper.tex", label: "Lemma", start: 8, end: 19, quote: "A statement" };
const sent = vi.fn(), closed = vi.fn();
let panel;

function show(context = {}) {
    panel = mount(AskBox, { target: document.body, props: {
        context: { project: { id: "project" }, anchor: { x: 20, y: 10 }, path: "Main.lean", text: proof,
            files: [{ path: "Main.lean", content: proof }, { path: "Other.lean", content: "theorem another : True := by sorry" }],
            ...context }, onsent: sent, onclose: closed,
    } });
}
const button = name => page.getByRole("button", { name, exact: true });
const submit = () => page.getByRole("button", { name: /⌘↵/ });
beforeEach(() => { vi.resetAllMocks(); ask.mockResolvedValue({ id: "request" }); });
afterEach(async () => { if (panel) await unmount(panel); panel = null; document.body.replaceChildren(); });

test("a passage opens at the Lean cursor and keeps its own source offsets", async () => {
    show({ source, anchor: { x: -10, y: -40 }, selection: { cursorLine: 7, fromLine: 2, toLine: 3, text: "old Lean selection" } });
    await expect.element(page.getByText(source.quote)).toBeVisible();
    await expect.element(page.getByRole("textbox")).toHaveFocus();
    await expect.element(button("Prove")).not.toBeInTheDocument();
    await submit().click();
    expect(ask).toHaveBeenCalledWith("project", { workflow: "formalize", prompt: "", theorems: [],
        scope: { kind: "selection", path: "Main.lean", name: null, from_line: 7, to_line: 7, quote: null, source } });
    expect(sent).toHaveBeenCalledWith({ id: "request" });
});

test("a long Lean selection keeps a complete mathematical symbol at the worker's quote limit", async () => {
    const prefix = "x".repeat(2999) + "𝔽";
    show({ selection: { fromLine: 4, toLine: 6, cursorLine: 5, text: prefix + "z" } });
    await expect.element(submit()).toBeDisabled();
    await page.getByRole("textbox").fill("State this lemma");
    await submit().click();
    const [, body] = ask.mock.calls[0];
    expect(body.workflow).toBe("draft");
    expect(body.scope).toMatchObject({ kind: "selection", from_line: 4, to_line: 6, quote: prefix, source: null });
});

test("proving uses the chosen file or project, and a failed submission retains its prompt for retry", async () => {
    let reject;
    ask.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    show();
    await page.getByRole("textbox").fill("Use the short proof.");
    await submit().click();
    expect(ask.mock.calls[0][1]).toMatchObject({ workflow: "autoprove", theorems: ["first"], scope: { kind: "file", path: "Main.lean" } });
    await expect.element(submit()).toBeDisabled();
    document.querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    expect(ask).toHaveBeenCalledTimes(1);
    reject(new Error("project unavailable"));
    await expect.poll(() => toast.mock.calls.length).toBe(1);
    expect(sent).not.toHaveBeenCalled();
    await expect.element(page.getByRole("textbox")).toHaveValue("Use the short proof.");
    await button("whole project").click();
    await submit().click();
    expect(ask.mock.calls[1][1]).toMatchObject({ theorems: ["first", "another"], prompt: "Use the short proof.", scope: { kind: "project" } });
    expect(sent).toHaveBeenCalledTimes(1);
});

test("invalid module names offer the suggested rename and missing imports prevent submission", async () => {
    const rename = vi.fn();
    show({ path: "bad file.lean", rename });
    await expect.element(submit()).toBeDisabled();
    await page.getByRole("button", { name: /Rename it to/ }).click();
    expect(rename).toHaveBeenCalledWith("Bad_file.lean");
    await unmount(panel);
    show({ text: "import Missing.Dependency\n" + proof });
    await expect.element(page.getByRole("alert").getByText("Missing/Dependency.lean", { exact: true })).toBeVisible();
    await expect.element(submit()).toBeDisabled();
    await button("Cancel").click();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
});

test("a paper-only project can formalize a passage without inventing a Lean destination", async () => {
    show({ source, path: null, text: "", files: [], selection: null });
    await submit().click();
    expect(ask.mock.calls[0][1].scope).toEqual({
        kind: "selection", path: null, name: null, from_line: null, to_line: null, quote: null, source,
    });
});

test("a declaration keeps its name for golf and an unselected draft uses the insertion line", async () => {
    show({ declaration: { name: "second", line: 2 }, selection: { cursorLine: 3, fromLine: 3, toLine: 3, text: "" } });
    await button("Golf").click();
    await submit().click();
    expect(ask.mock.calls[0][1]).toMatchObject({ workflow: "golf", theorems: ["second"], scope: { kind: "declaration", name: "second", from_line: 2 } });
    await button("this file").click();
    await button("Draft here").click();
    await page.getByRole("textbox").fill("Add a corollary");
    await submit().click();
    expect(ask.mock.calls[1][1]).toMatchObject({ workflow: "draft", scope: { kind: "selection", from_line: 3, to_line: 3, quote: null } });
});
