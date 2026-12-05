import test from "node:test";
import assert from "node:assert/strict";
import { flatten, lineOffset, stateForLine, toEditor, proofStateLines } from "../site/src/app/lib/messages.js";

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

test("the goal panel distinguishes an exact proof state from the nearest earlier one", () => {
    const states = [{ line: 6, proof_state: "no goals" }, { line: 3, proof_state: "case base\nh : True\n⊢ True\n" }];
    assert.equal(stateForLine(states, 2), null);
    assert.deepEqual(stateForLine(states, 5), { ...states[1], inferred: true });
    assert.deepEqual(stateForLine(states, 6), { ...states[0], inferred: false });
    assert.deepEqual(proofStateLines(states[1].proof_state).map(line => line.kind), ["case", "hyp", "goal"]);
    assert.deepEqual(proofStateLines(states[0].proof_state), [{ kind: "done", text: "no goals" }]);
});
