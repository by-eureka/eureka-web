import assert from "node:assert/strict";
import test from "node:test";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, showTooltip } from "@codemirror/view";
import { abbreviations, abbreviationField, cancelAbbreviation, convertAbbreviation, currentAbbreviation } from "../src/app/editor/abbreviation-ext.js";

// Use the input handlers registered on a real EditorState. The browser suite drives the DOM and keyboard.
function editor(doc = "", anchor = doc.length, head = anchor) {
    let state = EditorState.create({ doc, selection: { anchor, head }, extensions: [EditorState.allowMultipleSelections.of(true), abbreviations()] });
    const view = { get state() { return state; }, dispatch(spec) { state = state.update(spec).state; } };
    function type(text) {
        const { from, to } = state.selection.main;
        if (!state.facet(EditorView.inputHandler).some(handler => handler(view, from, to, text))) {
            view.dispatch({ ...state.replaceSelection(text), userEvent: "input.type" });
        }
    }
    return { view, type, text: () => state.doc.toString(), prefix: () => currentAbbreviation(state) };
}

test("typing a backslash over selected proof text starts a new abbreviation at that selection", () => {
    for (const [anchor, head] of [[3, 8], [8, 3]]) {
        const input = editor("by token tail", anchor, head);
        for (const char of "\\alpha") input.type(char);
        assert.equal(input.text(), "by α tail");
        assert.equal(input.view.state.selection.main.head, 4);
        assert.equal(input.prefix(), null);
    }
});

test("a pair leaves the cursor inside and an adjacent abbreviation starts at the leftover backslash", () => {
    const input = editor();
    for (const c of "\\l\\alpha \\<>") input.type(c);
    assert.equal(input.text(), "←α ⟨⟩");
    input.type("h");
    assert.equal(input.text(), "←α ⟨h⟩");
    assert.equal(input.prefix(), null);
});

test("unfinished, unknown and cancelled abbreviations keep their literal text", () => {
    const input = editor();
    assert.equal(convertAbbreviation(input.view), false);
    assert.equal(cancelAbbreviation(input.view), false);
    input.type("\\");
    assert.equal(convertAbbreviation(input.view), true);
    assert.equal(input.text(), "\\");
    for (const c of "\\❄") input.type(c);
    assert.equal(input.prefix(), null);
    input.type("\\"); input.type("l");
    assert.equal(cancelAbbreviation(input.view), true);
    assert.equal(input.text(), "\\\\❄\\l");
    input.type("\\"); input.type("a");
    assert.equal(convertAbbreviation(input.view), true);
    assert.equal(input.text(), "\\\\❄\\lα");
});

test("a tracked range follows earlier edits and is discarded by deletion, a second cursor or multiline paste", () => {
    for (const change of ["delete", "multicursor", "paste", "unknown"]) {
        const input = editor("by ");
        input.type("\\"); input.type("l");
        const { view } = input;
        view.dispatch({ changes: { from: 0, insert: "prefix " } });
        assert.equal(input.prefix(), "l");
        assert.deepEqual(view.state.field(abbreviationField), { from: 10, to: 12 });
        switch (change) {
            case "delete": view.dispatch({ changes: { from: 10, to: 11 } }); break;
            case "multicursor": view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(12)]) }); break;
            case "paste": view.dispatch({ ...view.state.replaceSelection("\nnext"), userEvent: "input.paste" }); break;
            case "unknown": view.dispatch({ ...view.state.replaceSelection("❄"), userEvent: "input.paste" }); break;
        }
        assert.equal(input.prefix(), null);
        assert.ok(view.state.facet(showTooltip).every(t => t === null));
    }
    const pasted = editor();
    pasted.view.dispatch({ ...pasted.view.state.replaceSelection("\\"), userEvent: "input.paste" });
    assert.equal(pasted.prefix(), null);
});

test("the editor publishes the underline and candidate tooltip only for the active prefix", () => {
    const input = editor("by ");
    input.type("\\"); input.type("l");
    const { state } = input.view;
    const ranges = [];
    for (const set of state.facet(EditorView.decorations)) set.between(0, state.doc.length, (from, to) => ranges.push([from, to]));
    assert.deepEqual(ranges, [[3, 5]]);
    assert.deepEqual(state.facet(showTooltip).filter(Boolean).map(t => t.pos), [3]);
    assert.equal(currentAbbreviation(EditorState.create()), null);
});
