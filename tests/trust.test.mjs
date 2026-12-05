import assert from "node:assert/strict";
import test from "node:test";
import { changedStatements, declarationAt, trustOf } from "../site/src/app/lib/trust.js";

test("the reader distinguishes a verified proof, a report, a draft and an unfinished run", () => {
    const examples = [
        [{ workflow: "autoprove", verified: true, result_commit: "proof" }, "Checked by Lean's kernel"],
        [{ workflow: "explain", report: "Analysis" }, "Report only"],
        [{ workflow: "autoformalize", result_commit: "draft" }, "Not certified"],
        [{ workflow: "autoprove" }, "Unfinished"],
        [undefined, "Unfinished"],
    ];
    for (const [request, label] of examples) assert.equal(trustOf(request).label, label);
});

test("review highlights changed and removed statements and ignores a proof-body edit", () => {
    const original = [
        "namespace Demo",
        "theorem keep : True := trivial",
        "lemma alter (x : Nat)",
        "    : x = x := by rfl",
        "theorem remove : True := trivial",
        "end Demo",
    ].join("\n");
    const edited = original.replace(":= trivial", ":= by trivial")
        .replace("x = x", "x + 0 = x").replace("theorem remove : True := trivial\n", "");
    assert.deepEqual(changedStatements(original, edited), ["Demo.alter", "Demo.remove"]);
    assert.deepEqual(declarationAt(original, 4), { name: "Demo.alter", line: 3 });
    assert.equal(declarationAt(original, 1), null);
});
