import assert from "node:assert/strict";
import test from "node:test";
import { changedStatements, declarationAt, declarations, passageLinks, statements, trustOf } from "../site/src/app/lib/trust.js";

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

test("linked declarations retain the qualified name and the source line the reviewer saw", () => {
    const lines = ["namespace A", "theorem bound' : True := trivial", "end A", "",
        "namespace B", "namespace C", "@[simp] theorem bound':True := trivial", "end C", "end B",
        "noncomputable def value (x : Nat)", "  : Nat := x"];
    const source = lines.join("\r\n");
    assert.deepEqual([...declarations(source)].map(([name, item]) => [name, item.line]), [
        ["A.bound'", 2], ["B.C.bound'", 7], ["value", 10],
    ]);
    assert.equal(statements(source).get("value"), "noncomputable def value (x : Nat) : Nat");
    assert.deepEqual([...declarations(null)], []);
});

test("a partial acceptance links new Lean names and retains the original passage offsets", () => {
    const quote = "x".repeat(3999) + "🧮y";
    const source = { path: "sources/paper.tex", start: 50, end: 50 + quote.length, quote, label: "Bound" };
    const request = { id: "r", scope: { source } };
    const changes = [
        { path: "Main.lean", before: "theorem old : True := sorry", after: "theorem old : True := trivial" },
        { path: "Added.lean", before: null, after: "namespace P\nlemma kept : True := trivial\nend P" },
        { path: "Gone.lean", before: "theorem removed : True := sorry", after: null },
        { path: "notes.md", before: "", after: "theorem example : True := trivial" },
    ];
    assert.deepEqual(passageLinks("p", request, changes), [{ project_id: "p", request_id: "r", source_path: source.path,
        start_offset: 50, end_offset: source.end, quote: "x".repeat(3999) + "🧮", label: "Bound", decl: "P.kept", path: "Added.lean" }]);
    assert.deepEqual(passageLinks("p", { id: "r" }, changes), []);
    const [legacy] = passageLinks("p", { id: "r", scope: { source: { path: source.path } } }, changes);
    assert.deepEqual([legacy.start_offset, legacy.end_offset, legacy.quote, legacy.label], [0, 0, "", ""]);
});

test("Ask stops selecting the previous theorem when the cursor leaves its namespace or enters a definition", () => {
    const source = ["namespace A", "lemma bound : True := by", "  trivial", "end A", "",
        "namespace B", "theorem second : True := by trivial", "def n := 1", "end B", "section S", "end S"].join("\n");
    assert.deepEqual(declarationAt(source, 3), { name: "A.bound", line: 2 });
    for (const line of [4, 5, 6, 8, 9, 11]) assert.equal(declarationAt(source, line), null);
    assert.deepEqual(declarationAt(source, 7), { name: "B.second", line: 7 });
    assert.equal(declarationAt(null, 1), null);
});

test("named and anonymous sections preserve namespace-qualified links through anonymous ends", () => {
    const source = ["namespace A", "section Local", "namespace B", "@[simp] protected lemma bound':True := trivial",
        "end", "end Local", "noncomputable section", "theorem other : True := by trivial", "end", "end A",
        "structure Outside where", "  n : Nat", "instance : Inhabited Outside := ⟨⟨0⟩⟩", "example (n : Nat) : n = n := rfl",
        "end Missing", "axiom last : True"].join("\n");
    assert.deepEqual([...declarations(source).keys()], ["A.B.bound'", "A.other", "Outside", "last"]);
    assert.equal(statements(source).get("Outside"), "structure Outside where");
    assert.deepEqual(declarationAt(source, 4), { name: "A.B.bound'", line: 4 });
    assert.equal(declarationAt(source, 13), null);
});

test("commented examples and multiline Lean strings cannot add passage links", () => {
    const before = 'def text := "example\n';
    const source = [before, 'theorem fake : True := trivial', '\\"quote\\""',
        '/-- An example in a docstring:', '  /- " nested -/', '  theorem doc : True := trivial', '-/',
        'def quote := \'"\'', '-- namespace FalseScope',
        'theorem real : ":=" = ":=" := rfl', 'theorem another : True := trivial -- /-'].join("\n");
    assert.deepEqual([...declarations(source).keys()], ["text", "quote", "real", "another"]);
    assert.deepEqual([...declarations("lemma x'a' : True := trivial").keys()], ["x'a'"]);
    assert.equal(statements(source).get("real"), 'theorem real : ":=" = ":="');
    assert.deepEqual(passageLinks("p", { id: "r", scope: { source: { path: "paper.tex" } } },
        [{ path: "A.lean", before: source.replace("theorem another : True := trivial", ""), after: source }]).map(l => l.decl), ["another"]);
});
