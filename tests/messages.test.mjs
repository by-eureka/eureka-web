import test from "node:test";
import assert from "node:assert/strict";
import { flatten, lineOffset, parseMessage, stateForLine, summary, toEditor, proofStateLines } from "../site/src/app/lib/messages.js";

test("compiler ranges map through an expanded import header to the original editor lines", () => {
    const editor = "import Init\r\n\r\nexample : True := by\r\n  trivial";
    const compiled = "import Init\nimport Lean\nimport Std\n\nexample : True := by\n  trivial";
    const offset = lineOffset(editor, compiled);
    assert.equal(offset, 2);
    const [body, header, general] = flatten({
        errors: ["-:6:2-6:8: error: failed", "-:1:1: error: import failed"],
        infos: ["compiler notice"],
    });
    assert.deepEqual(toEditor(body, offset, 4), {
        line: 4, col: 2, endLine: 4, endCol: 8, severity: "error", text: "failed",
        raw: "-:6:2-6:8: error: failed", source: "lean",
    });
    assert.equal(toEditor(header, offset, 4).outside, true);
    assert.equal(toEditor(general, offset, 4).line, null);
});

test("diagnostic lines survive replacement of a module header and leading comments", () => {
    const body = "namespace Demo\ntheorem ok : True := trivial\nend Demo";
    const source = ["module", "-- package documentation", "public import Lib.Helpers", "", body].join("\r\n");
    assert.equal(lineOffset(source, "import Init\n" + body + "\n"), -3);
});

test("diagnostics attach to the final complete copy of the active file, including when a dependency has the same text", () => {
    const source = "import X\nexample : True := by\n  trivial\n\n";
    const twice = "import Init\nexample : True := by\n  trivial\n-- active file\nexample : True := by\n  trivial";
    assert.equal(lineOffset(source, twice), 3);
    assert.equal(lineOffset(source, "import Init\n-- truncated\nexample : True := by"), 0);
    assert.equal(lineOffset("module\npublic import Init\n-- just imports", "import Init"), 0);
    assert.equal(lineOffset(null, "import Init"), 0);
});

test("positionless and multiline tool output preserves severity, context and empty goals", () => {
    assert.equal(parseMessage(null).text, "");
    assert.equal(parseMessage("<input>:2:1: information: elaborating").severity, "info");
    assert.equal(summary("unsolved goals at error:\n "), "unsolved goals at error (no goals)");
    assert.equal(summary("unsolved goals:\n⊢ True"), "unsolved goals:");
    assert.equal(summary("ordinary message\nsecond line"), "ordinary message");
    assert.equal(summary(null), "");
    assert.equal(stateForLine([], 4), null);
    assert.equal(stateForLine(null, 4), null);
    const states = [{ line: 5 }, { line: 1 }, { line: 3 }];
    assert.deepEqual(stateForLine(states, 4), { line: 3, inferred: true });
    assert.deepEqual(stateForLine(states, 6), { line: 5, inferred: true });
    assert.deepEqual(proofStateLines("x y : Nat\nunclassified output\n").map(row => row.kind), ["hyp", "text"]);
});

test("the goal panel distinguishes an exact proof state from the nearest earlier one", () => {
    const states = [{ line: 6, proof_state: "no goals" }, { line: 3, proof_state: "case base\nh : True\n⊢ True\n" }];
    assert.equal(stateForLine(states, 2), null);
    assert.deepEqual(stateForLine(states, 5), { ...states[1], inferred: true });
    assert.deepEqual(stateForLine(states, 6), { ...states[0], inferred: false });
    assert.deepEqual(proofStateLines(states[1].proof_state).map(line => line.kind), ["case", "hyp", "goal"]);
    assert.deepEqual(proofStateLines(states[0].proof_state), [{ kind: "done", text: "no goals" }]);
});
