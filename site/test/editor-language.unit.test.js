import assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { CompletionContext } from "@codemirror/autocomplete";
import { leanCompletions, leanCompletion } from "../src/app/editor/completion.js";
import { foldable, highlightingFor, syntaxTree } from "@codemirror/language";
import { forEachDiagnostic } from "@codemirror/lint";
import { lean } from "../src/app/editor/lean.js";
import { applyDiagnostics, toDiagnostics } from "../src/app/editor/diagnostics.js";

import { getStyleTags, tags } from "@lezer/highlight";
import { leanHighlight, editorTheme } from "../src/app/editor/theme.js";
import { palette } from "../src/app/editor/palette.js";
import { replacement } from "../src/app/editor/abbreviations.js";
import shortcuts from "../src/app/editor/abbreviations.json" with { type: "json" };

test("Lean highlights proof holes distinctly from tactics, identifiers, comments and quoted text", () => {
    const doc = 'theorem sample : True := by sorry\n-- sorry\n#check "sorry"\nexample : True := by trivial';
    const state = EditorState.create({ doc, extensions: [lean(), editorTheme, leanHighlight] });
    const styles = new Map();
    syntaxTree(state).iterate({ enter(node) {
        if (node.node.firstChild) return;
        const rule = getStyleTags(node);
        if (rule) styles.set(doc.slice(node.from, node.to), highlightingFor(state, rule.tags));
    } });
    const hole = styles.get("sorry");
    assert.ok(hole);
    assert.equal(hole, highlightingFor(state, [tags.invalid]));
    for (const token of ["trivial", "sample", "-- sorry", '"sorry"']) {
        assert.ok(styles.get(token), token);
        assert.notEqual(styles.get(token), hole, token);
    }
    assert.equal(styles.get("theorem"), styles.get("example"));
});

test("each symbol-palette hint is a shortest abbreviation that inserts that exact symbol", () => {
    const shortest = new Map();
    for (const [shortcut, value] of Object.entries(shortcuts)) {
        const symbol = value.replace("$CURSOR", "");
        shortest.set(symbol, Math.min(shortest.get(symbol) ?? Infinity, shortcut.length));
    }
    assert.equal(new Set(palette.map(group => group.title)).size, palette.length);
    for (const { title, items } of palette) {
        assert.ok(items.length, title);
        assert.equal(new Set(items.map(item => item.symbol)).size, items.length, title);
        for (const { symbol, abbreviation } of items) {
            if (!shortest.has(symbol)) assert.equal(abbreviation, null, symbol);
            else {
                assert.equal(abbreviation?.length, shortest.get(symbol), symbol);
                assert.equal(replacement(abbreviation).text, symbol);
            }
        }
    }
});

function tokens(source) {
    const state = EditorState.create({ doc: source, extensions: [lean()] });
    const result = [];
    syntaxTree(state).iterate({ enter(node) {
        if (!node.node.firstChild) result.push([source.slice(node.from, node.to), node.name]);
    } });
    return result;
}

test("Lean syntax distinguishes declarations, nested documentation, strings and proof placeholders", () => {
    const source = [
        "/-- outer", "/- inner -/", "", "end -/", "@[simp, nested[x]]", "@[simp,", "  local_attr]",
        "private theorem «my name» (n : Nat) := by", "  -- comment", "  sorry",
        "#check 0xff", '#eval "a\\"b"', "#eval 'q'", "def x := 0b10", "def y := 1.2e-3",
        "def «x.y» := 'λ'", "/- ordinary", "", "comment -/", 'def z := "first', 'second"', "#unknown",
    ].join("\n");
    const parsed = tokens(source);
    for (const [text, tag] of [
        ["end -/", "docComment"], ["@[simp, nested[x]]", "attributeName"], ["  local_attr]", "attributeName"], ["private", "modifier"],
        ["theorem", "declKeyword"], ["«my name»", "definition"], ["(", "bracket"], ["n", "variableName"],
        ["Nat", "typeName"], [":=", "operator"], ["by", "keyword"], ["-- comment", "comment"],
        ["sorry", "sorry"], ["#check", "command"], ["0xff", "number"], ['"a\\"b"', "string"],
        ["'q'", "character"], ["0b10", "number"], ["1.2e-3", "number"], ["«x.y»", "definition"],
        ["'λ'", "character"], ["comment -/", "comment"], ['second"', "string"],
    ]) assert(parsed.some(([value, type]) => value === text && type === tag), text + " should be " + tag);
});

test("the end of a proof resets tactic highlighting for identifiers in the next declaration", () => {
    const source = "theorem p : True := by\n  have h : True := by\n    trivial\n  exact h\n\ndef f :=\n  trivial";
    const oneBlock = "theorem p : True := by\n  trivial\n\ndef f :=\n  trivial";
    assert.deepEqual(tokens(oneBlock).filter(([word]) => word === "trivial").map(([, tag]) => tag), ["tactic", "variableName"]);
    assert.deepEqual(tokens(source).filter(([word]) => word === "trivial" || word === "exact"),
        [["trivial", "tactic"], ["exact", "tactic"], ["trivial", "variableName"]]);
});

test("folding follows a declaration body across blank lines and stops at the next declaration", () => {
    const state = EditorState.create({ doc: "def f :=\n  let x := 2\n\n  x\n\ndef g := 3", extensions: [lean()] });
    const first = state.doc.line(1);
    assert.deepEqual(foldable(state, first.from, first.to), { from: first.to, to: state.doc.line(4).to });
    for (const n of [2, 3, 6]) {
        const line = state.doc.line(n);
        assert.equal(foldable(state, line.from, line.to), null);
    }
});

test("Lean diagnostics keep source ranges inside the document, including an empty last line", () => {
    let state = EditorState.create({ doc: "one\ntwo\n" });
    const messages = [
        { line: null, text: "unlocated" }, { line: 0 }, { line: 4 },
        { line: 1, col: -2, endLine: 2, endCol: 99, severity: "error", text: "range", source: "tool" },
        { line: 2, col: 1, endLine: 1, severity: "warning", text: "reversed" },
        { line: 3, col: 50, text: "end" },
        { line: 1, endLine: 2, text: "from line start" },
    ];
    const expected = [
        { from: 0, to: 7, severity: "error", message: "range", source: "tool" },
        { from: 5, to: 6, severity: "warning", message: "reversed", source: "lean" },
        { from: 8, to: 8, severity: "info", message: "end", source: "lean" },
        { from: 0, to: 4, severity: "info", message: "from line start", source: "lean" },
    ];
    assert.deepEqual(toDiagnostics(state.doc, messages), expected);
    const view = { get state() { return state; }, dispatch(spec) { state = state.update(spec).state; } };
    applyDiagnostics(view, messages);
    const actual = [];
    forEachDiagnostic(state, diagnostic => actual.push(diagnostic));
    const byRange = (a, b) => a.from - b.from || a.to - b.to;
    assert.deepEqual(actual.sort(byRange), [...expected].sort(byRange));
    applyDiagnostics(view, []);
    forEachDiagnostic(state, () => assert.fail("Clearing diagnostics retained a previous marker"));
});

test("Lean diagnostic columns map to UTF-16 offsets", () => {
    const state = EditorState.create({ doc: "𝛼value\n  𝛽result" });
    assert.deepEqual(toDiagnostics(state.doc, [
        { line: 1, col: 1, endLine: 2, endCol: 3, severity: "error", text: "range" },
        { line: 1, col: 0, severity: "warning", text: "one character" },
    ]), [
        { from: 2, to: 12, severity: "error", message: "range", source: "lean" },
        { from: 0, to: 2, severity: "warning", message: "one character", source: "lean" },
    ]);
});

test("Lean completion keeps local declarations, tactics, snippets and qualified names distinct", () => {
    function complete(doc, explicit = false) {
        const state = EditorState.create({ doc, extensions: [leanCompletion()] });
        return leanCompletions(new CompletionContext(state, doc.length, explicit));
    }
    assert.equal(complete(""), null);
    assert.equal(complete("by "), null);
    assert.equal(complete("x"), null);
    assert.ok(complete("x", true));
    assert.equal(complete("by \\al", true), null);
    const code = "theorem local_name : True := trivial\nlemma local_name : True := trivial\ndef helper := Nat.succ 0\nlemma alt := helper\nlocal";
    const result = complete(code);
    assert.equal(result.from, code.lastIndexOf("local"));
    const matching = label => result.options.filter(o => o.label === label);
    assert.deepEqual(matching("local_name"), [{ label: "local_name", type: "property", detail: "theorem", boost: 3 }]);
    assert.equal(matching("helper")[0].detail, "def");
    assert.equal(matching("alt")[0].detail, "lemma");
    assert.equal(matching("Nat.succ")[0].type, "text");
    assert.equal(matching("simp")[0].detail, "tactic");
    assert.ok(matching("theorem").some(o => o.apply?.includes("sorry")));
    assert.deepEqual(matching("local"), []);
    assert.equal(result.validFor.test("α₁.helper'"), true);
    assert.equal(result.validFor.test("α helper"), false);
    const large = complete("def keeps := Other.identifier\n-- " + "x".repeat(200000) + "\nke");
    assert.ok(large.options.some(o => o.label === "keeps"));
    assert.ok(!large.options.some(o => o.label === "Other.identifier"));
});
