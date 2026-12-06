import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONTENT, EXAMPLES } from "../src/app/lib/examples.js";
import { statements } from "../src/app/lib/trust.js";
import fixture from "../../tests/contracts/proof-input.json" with { type: "json" };
import { MAX_FILE, MAX_PROJECT, MAX_PROMPT, MAX_PAPER, arxivId, checkedDeclaration, declaredTheorems, fileProblem, hiddenTheorems,
    jobProblems, parseNames, problems, projectPath, projectTheorems, theoremsWithSorry, workflowOf } from "../src/lib/lean.js";

test("proof submissions use the same qualified names as the worker for compact binders and colons", () => {
    const names = fixture.project.flatMap(file => file.names);
    assert.deepEqual(projectTheorems(fixture.project), names);
    for (const file of fixture.project) {
        assert.deepEqual(declaredTheorems(file.content), file.names);
        assert.deepEqual(theoremsWithSorry(file.content), file.names);
    }
    assert.deepEqual(jobProblems({ files: fixture.project, project: true, names }), []);
    assert.deepEqual(problems(fixture.project[0].content, fixture.project[0].names), []);
});

test("source limits count Unicode code points and sum submitted files without inventing separators", () => {
    assert.deepEqual({ file: MAX_FILE, project: MAX_PROJECT, prompt: MAX_PROMPT, paper: MAX_PAPER }, fixture.limits);
    const full = "𝔸".repeat(MAX_FILE);
    const files = Array.from({ length: MAX_PROJECT / MAX_FILE }, (_, i) => ({ path: "M" + i + ".lean", content: full }));
    const validate = (entries, project) => jobProblems({ workflow: "review", files: entries, project });
    assert.deepEqual(validate(files.slice(0, 1), false), []);
    assert.deepEqual(validate(files, true), []);
    assert.match(validate([{ ...files[0], content: full + "x" }], false).join(), /file is over/i);
    assert.match(validate([...files, { path: "Extra.lean", content: "x" }], true).join(), /project is over/i);
    const tooBig = validate([{ ...files[0], content: full + "x" }], true);
    assert.match(tooBig.join(), /M0.lean is over/);
    const draft = (prompt, text) => jobProblems({ workflow: "formalize", prompt, paper: { text } });
    assert.deepEqual(draft("𝔸".repeat(MAX_PROMPT), "𝔸".repeat(MAX_PAPER)), []);
    assert.match(draft("x".repeat(MAX_PROMPT + 1), "").join(), /description is over/);
    assert.match(draft("", "x".repeat(MAX_PAPER + 1)).join(), /paper's text is over/);
});

test("the form explains hidden, missing, repeated and invalid inputs before a proof is queued", () => {
    const source = "namespace D\n@[simp] private theorem hidden: True := by sorry\nlemma visible : True := by sorry\nend D";
    assert.deepEqual(hiddenTheorems(source), [{ name: "D.hidden", line: 2, prefix: "@[simp] private" }]);
    assert.deepEqual(parseNames("D.hidden,  D.visible\nother"), ["D.hidden", "D.visible", "other"]);
    const files = [{ path: "A.lean", content: source }, { path: "a.lean", content: "" }, { path: "Proofs/A.lean", content: "" }, { path: "", content: "" }];
    const issues = jobProblems({ files, project: true, names: ["D.hidden", "other", "invalid name"] }).join("\n");
    for (const expected of [/line 2/, /other is not declared/, /Not a plain Lean name/, /Two files are named/, /reserved/, /no name/]) assert.match(issues, expected);
    assert.match(jobProblems({ workflow: "disprove", files, names: ["a", "b"] }).join(), /one theorem/);
    assert.match(jobProblems({ workflow: "golf", files, names: [] }).join(), /still has a sorry/);
    assert.match(jobProblems({ workflow: "formalize", paper: { arxivInput: "invalid" } }).join(), /arXiv identifier/);
    assert.equal(arxivId("https://arxiv.org/pdf/2401.01234v2.pdf"), "2401.01234v2");
    assert.equal(arxivId("invalid"), "");
});

test("suggested project paths can be submitted and dependencies resolve against the project and runtime", () => {
    for (const original of ["Proofs.lean", "Proofs/Legacy.lean", "2 labs/3 trials.lean", "my notes.lean"]) {
        const suggested = fileProblem(original, "", []);
        assert.equal(suggested.kind, "name");
        assert.equal(fileProblem(suggested.suggestion, "", []), null, suggested.suggestion);
        assert.deepEqual(jobProblems({ workflow: "review", project: true, files: [{ path: suggested.suggestion, content: "-- note" }] }), []);
    }
    for (const path of ["algebra/Helper.lean", "helper.lean", "proofs/lemma.lean"]) assert.equal(projectPath(path), path);
    assert.equal(projectPath(null), "File.lean");
    const imports = "-- dependencies\nmodule\nprivate import all Data.Basic\npublic import Mathlib.Data.Nat.Basic\nimport Missing.One\n\nexample : True := trivial\nimport Not.A.Header";
    assert.deepEqual(fileProblem("Main.lean", imports, ["Data/Basic.lean", "my notes.lean"]), { kind: "imports", missing: ["Missing.One"] });
    assert.equal(fileProblem("README.md", imports, []), null);
    assert.equal(fileProblem("Main.lean", "", []), null);
});

test("empty proofs, excessive theorem and file counts, and completed proofs get workflow-specific feedback", () => {
    assert.ok(jobProblems({}).includes("Paste a Lean file."));
    assert.match(jobProblems({ project: true }).join(), /files are empty/);
    const done = { path: "A.lean", content: "theorem done : True := trivial" };
    for (const project of [true, false]) {
        assert.match(jobProblems({ files: [done], names: ["done"], project }).join(), /no (file has a )?sorry/i);
    }
    assert.match(jobProblems({ workflow: "golf", files: [done] }).join(), /Name the theorems whose statements/);
    assert.match(jobProblems({ workflow: "obsolete", files: [done] }).join(), /Name at least one theorem/);
    assert.match(jobProblems({ project: true, files: Array.from({ length: 201 }, (_, i) => ({ path: "P" + i + ".lean", content: "" })) }).join(), /at most 200 files/);
    assert.match(jobProblems({ files: [done], names: Array(201).fill("done") }).join(), /At most 200 theorems/);
    assert.equal(arxivId(null), "");
    assert.equal(workflowOf({ workflow: "archived-workflow" }).id, "autoprove");
    assert.deepEqual(theoremsWithSorry("namespace A\nlemma first : True := by sorry\nend A\ndef other := 0\nexample : True := by sorry"), ["A.first"]);
    assert.equal(fileProblem("Main.lean", null, []), null);
});

test("Workbench examples can be saved together and the opening draft is a complete proof", () => {
    const paths = EXAMPLES.map(example => example.name);
    assert.equal(new Set(paths).size, paths.length);
    for (const { name, content } of EXAMPLES) {
        assert.equal(projectPath(name), name);
        assert.equal(fileProblem(name, content, paths), null);
    }
    assert.equal(DEFAULT_CONTENT, EXAMPLES.find(example => example.tool === "check").content);
    assert.deepEqual(declaredTheorems(DEFAULT_CONTENT), ["sum_odd"]);
    assert.deepEqual(theoremsWithSorry(DEFAULT_CONTENT), []);
});

test("the answer exercise keeps the same declarations when the user fills in the proof", () => {
    const { content, formal_statement } = EXAMPLES.find(example => example.tool === "verify_proof");
    const original = statements(formal_statement);
    assert.deepEqual([...original.keys()], ["answer", "question"]);
    assert.deepEqual(statements(content), original);
    assert.deepEqual(theoremsWithSorry(formal_statement), ["question"]);
    assert.deepEqual(theoremsWithSorry(content), []);
});

test("only a single checked declaration contributes a name to a proof job", () => {
    for (const [command, name] of [
        ["#check Nat", "Nat"], ["  #check @Algebra.α₁", "Algebra.α₁"],
        ["#check A.«two -- words».x' -- saved trace", "A.«two -- words».x'"],
        ["#check α\n", "α"], ["#check Nat.succ 1", null], ["#check (Nat)", null],
        ["#check @", null], ["#check Nat.α + 1", null], ["#check Nat -- note\n#check Int", null],
        ["#check 42", null], ["#print Nat", null], [null, null],
    ]) assert.equal(checkedDeclaration(command), name, command);
});
