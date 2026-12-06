import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { EditorSelection } from "@codemirror/state";
import { createEditor } from "../src/app/editor/setup.js";
import { currentAbbreviation } from "../src/app/editor/abbreviation-ext.js";

let editor;
function open(doc = "") {
    editor = createEditor({ parent: document.body, doc });
    editor.focus();
    return editor.view;
}
afterEach(() => {
    editor?.destroy();
    document.body.replaceChildren();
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
