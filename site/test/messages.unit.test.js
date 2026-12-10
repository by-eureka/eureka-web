import assert from "node:assert/strict";
import test from "node:test";
import { parseMessage, responseCoordinates, toEditor } from "../src/app/lib/messages.js";

test("Engine body coordinates point past a replaced block-comment header", () => {
    const editor = "/- License\n   /- nested note -/\n-/\nimport Init.Data.Nat.Basic\n\nexample : False := by\n  skip";
    const sourceMap = { input: { line: 6, column: 0 }, content: { line: 2, column: 0 } };
    const result = { content: "import Init\nexample : False := by\n  skip\n", source_map: sourceMap };
    const { offset } = responseCoordinates(editor, result);
    assert.equal(offset, -4);
    const error = parseMessage("-:2:19-3:6: error: unsolved goals");
    assert.deepEqual(toEditor(error, offset, 7, sourceMap), { ...error, line: 6, endLine: 7 });
    const header = toEditor(parseMessage("-:1:0: error: missing import"), offset, 7, sourceMap);
    assert.equal(header.line, null);
    assert.equal(header.outside, true);
});

test("only the first line of a preserved body needs a column correction", () => {
    const sourceMap = { input: { line: 1, column: 35 }, content: { line: 2, column: 0 } };
    const error = parseMessage("-:2:37-3:4: error: unsolved goals");
    assert.deepEqual(toEditor(error, 1, 3, sourceMap), { ...error, line: 1, col: 72, endLine: 2 });
    const inline = parseMessage("-:2:37: warning: unused");
    assert.deepEqual(toEditor(inline, 1, 3, sourceMap), { ...inline, line: 1, col: 72, endLine: 1, endCol: 73 });
    const later = parseMessage("-:3:4: error: type mismatch");
    assert.deepEqual(toEditor(later, 1, 3, sourceMap), { ...later, line: 2, endLine: 2 });
});

test("Engine coordinates compose with inlined project imports", () => {
    const editor = "import Project.Helper\n\nexample : True := by\n  exact helper";
    const request = "import Init\n\ntheorem helper : True := trivial\n\nexample : True := by\n  exact helper";
    const sourceMap = { input: { line: 3, column: 0 }, content: { line: 2, column: 0 } };
    assert.deepEqual(responseCoordinates(editor, { source_map: sourceMap }, request), { offset: 1, sourceMap });
});

test("legacy responses use the existing text alignment", () => {
    const editor = "example : True := trivial";
    const content = "import Init\nexample : True := trivial\n";
    assert.deepEqual(responseCoordinates(editor, { content }), { offset: 1, sourceMap: null });
    assert.deepEqual(responseCoordinates(editor, { content, source_map: { input: { line: 0, column: 0 } } }),
        { offset: 1, sourceMap: null });
    assert.deepEqual(responseCoordinates(editor, undefined), { offset: 0, sourceMap: null });
});
