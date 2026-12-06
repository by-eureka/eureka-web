import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mount, unmount } from "svelte";
import LeanEditor from "../src/app/editor/LeanEditor.svelte";
import { undo } from "@codemirror/commands";
import { startCompletion, currentCompletions, acceptCompletion } from "@codemirror/autocomplete";
import { EditorSelection } from "@codemirror/state";
import { createEditor } from "../src/app/editor/setup.js";
import { currentAbbreviation } from "../src/app/editor/abbreviation-ext.js";

let editor;
function open(doc = "", options = {}) {
    editor = createEditor({ parent: document.body, doc, ...options });
    editor.focus();
    return editor.view;
}
afterEach(() => {
    editor?.destroy();
    document.body.replaceChildren();
});

test("the rendered proof-hole and comment highlights follow the active palette", async () => {
    const source = "example : True := by sorry\n-- sorry";
    const view = open(source);
    view.dom.style.setProperty("--color-rose-300", "rgb(180, 10, 40)");
    view.dom.style.setProperty("--color-zinc-500", "rgb(100, 110, 120)");
    const colorOf = text => {
        const span = [...view.contentDOM.querySelectorAll(".cm-line span")].find(node => node.textContent === text);
        return span && getComputedStyle(span).color;
    };
    await vi.waitFor(() => expect(colorOf("sorry")).toBe("rgb(180, 10, 40)"));
    expect(colorOf("-- sorry")).toBe("rgb(100, 110, 120)");
    editor.goTo(1, source.indexOf("sorry"));
    view.dom.style.setProperty("--color-rose-300", "rgb(122, 32, 58)");
    expect(colorOf("sorry")).toBe("rgb(122, 32, 58)");
    expect(colorOf("-- sorry")).toBe("rgb(100, 110, 120)");
    expect(view.state.selection.main.head).toBe(source.indexOf("sorry"));
    expect(editor.getDoc()).toBe(source);
});

test("typing in the real Lean editor converts symbols, places the cursor inside brackets and respects Escape", async () => {
    const view = open();
    await userEvent.keyboard("\\forall x, \\<>p");
    expect(editor.getDoc()).toBe("∀ x, ⟨p⟩");
    expect(editor.selection().cursorLine).toBe(1);
    await userEvent.keyboard("{End} \\l");
    await expect.element(page.getByRole("status", { name: "Unicode abbreviation candidates" })).toBeVisible();
    await userEvent.keyboard("{Tab}");
    expect(editor.getDoc()).toBe("∀ x, ⟨p⟩ ←");
    await userEvent.keyboard(" \\al");
    expect(currentAbbreviation(view.state)).toBe("al");
    await userEvent.keyboard("{Escape}");
    expect(currentAbbreviation(view.state)).toBeNull();
    expect(editor.getDoc()).toMatch(/\\al$/);
    await userEvent.keyboard(" \\to{Enter}");
    expect(editor.getDoc()).toBe("∀ x, ⟨p⟩ ← \\al →\n");
    expect(currentAbbreviation(view.state)).toBeNull();
});

test("deferring conversion respects a cursor that returns to the abbreviation in the same update cycle", async () => {
    const view = open("prefix ");
    editor.goTo(1, 7);
    await userEvent.keyboard("\\a");
    expect(currentAbbreviation(view.state)).toBe("a");
    view.dispatch({ selection: { anchor: 0 } });
    view.dispatch({ selection: { anchor: 9 } });
    await Promise.resolve();
    expect(editor.getDoc()).toBe("prefix \\a");
    await userEvent.keyboard("lpha");
    expect(editor.getDoc()).toBe("prefix α");
});

test("using two cursors keeps text and selections at both positions", async () => {
    const view = open("left \nright ");
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(5), EditorSelection.cursor(12)], 1) });
    await userEvent.keyboard("\\alpha");
    const lines = editor.getDoc().split("\n");
    expect(lines[0].slice(5)).toBe(lines[1].slice(6));
    expect(lines[0].slice(5)).toBe("\\alpha");
    expect(view.state.selection.ranges).toHaveLength(2);
});

test("the writable selection, undo history and edit commands belong to each document", async () => {
    const onChange = vi.fn(), onCursor = vi.fn();
    const view = open("a\nbeta", { onChange, onCursor });
    view.dispatch({ selection: { anchor: 6, head: 2 } });
    expect(editor.selection()).toEqual({ from: 2, to: 6, fromLine: 2, toLine: 2, text: "beta", cursorLine: 2 });
    expect(onCursor).toHaveBeenLastCalledWith({ line: 2, col: 1, selection: 4 });
    editor.insert("⟨⟩", 1);
    expect(editor.getDoc()).toBe("a\n⟨⟩");
    expect(view.state.selection.main.head).toBe(3);
    const caret = editor.cursorCoords();
    expect(caret.bottom).toBeGreaterThan(caret.top);
    const first = editor.getState();
    editor.setState(editor.createState("read me"));
    editor.setReadOnly(true);
    editor.setReadOnly(true);
    editor.insert("unwanted");
    expect(editor.getDoc()).toBe("read me");
    expect(view.contentDOM.isContentEditable).toBe(false);
    editor.setWrap(false);
    expect(view.contentDOM.classList.contains("cm-lineWrapping")).toBe(false);
    editor.setWrap(true);
    expect(view.contentDOM.classList.contains("cm-lineWrapping")).toBe(true);
    editor.setState(first);
    expect(undo(view)).toBe(true);
    expect(editor.getDoc()).toBe("a\nbeta");
    editor.goTo(99, 99);
    editor.setDoc("one", { keepCursor: true });
    expect(view.state.selection.main.head).toBe(3);
    editor.goTo(-1, -9);
    expect(view.state.selection.main.head).toBe(0);
    onChange.mockClear();
    editor.setDoc("one");
    expect(onChange).not.toHaveBeenCalled();
    editor.setDoc("one\ntwo");
    editor.setGoalLine(2);
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-goal-line")?.textContent).toBe("two"));
    editor.setGoalLine(9);
    expect(view.dom.querySelector(".cm-goal-line")).toBeNull();
    editor.search();
    await expect.element(page.getByRole("textbox", { name: "Find", exact: true })).toBeVisible();
});

test("the completion menu inserts the local declaration and focus follows the editor", async () => {
    const onFocusChange = vi.fn();
    const view = open("theorem nearbyResult : True := trivial\nnearbyRe", { onFocusChange });
    editor.goTo(2, 8);
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => expect(currentCompletions(view.state).some(c => c.label === "nearbyResult")).toBe(true));
    // CodeMirror briefly delays acceptance after displaying a completion.
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
    expect(editor.getDoc().split("\n")[1]).toBe("nearbyResult");
    view.contentDOM.blur();
    await vi.waitFor(() => expect(onFocusChange).toHaveBeenLastCalledWith(false));
});

test("leaving a prefix converts it at its original location and keeps the cursor where it moved", async () => {
    const view = open("prefix ");
    editor.goTo(1, 7);
    await userEvent.keyboard("\\l");
    const tooltip = page.getByRole("status", { name: "Unicode abbreviation candidates" });
    await expect.element(tooltip.getByText(/more$/)).toBeVisible();
    view.dispatch({ selection: { anchor: 0 } });
    await vi.waitFor(() => expect(editor.getDoc()).toBe("prefix ←"));
    expect(view.state.selection.main.head).toBe(0);
    editor.goTo(1, 99);
    await userEvent.keyboard("\\");
    view.dispatch({ selection: { anchor: 0 } });
    await vi.waitFor(() => expect(currentAbbreviation(view.state)).toBeNull());
    expect(editor.getDoc()).toBe("prefix ←\\");
});

test("the editor component forwards the run, goal and save shortcuts to the workbench", async () => {
    const onRun = vi.fn(), onRunGoals = vi.fn(), onSave = vi.fn();
    const component = mount(LeanEditor, { target: document.body, props: { onrun: onRun, onrungoals: onRunGoals, onsave: onSave } });
    try {
        await page.getByRole("textbox", { name: "Lean source", exact: true }).click();
        const mod = /Mac/i.test(navigator.platform) ? "Meta" : "Control";
        await userEvent.keyboard(`{${mod}>}{Enter}{/${mod}}`);
        await userEvent.keyboard(`{${mod}>}{Shift>}{Enter}{/Shift}{/${mod}}`);
        await userEvent.keyboard(`{${mod}>}s{/${mod}}`);
        expect([onRun, onRunGoals, onSave].map(fn => fn.mock.calls.length)).toEqual([1, 1, 1]);
    } finally { await unmount(component); }
});

test("a literal backslash with no completion stays in the document", async () => {
    const view = open();
    await userEvent.keyboard("\\{Tab}");
    expect(editor.getDoc()).toBe("\\");
    expect(currentAbbreviation(view.state)).toBeNull();
    await userEvent.keyboard("\\ ");
    expect(editor.getDoc()).toBe("\\\\ ");
    expect(currentAbbreviation(view.state)).toBeNull();
});
