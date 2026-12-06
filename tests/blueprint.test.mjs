import test from "node:test";
import assert from "node:assert/strict";
import {
    blueprintMarkdown, declarationStatus, declarationsFromResponses, dependents,
    diffSnapshots, docstringBefore, layoutGraph, summarize,
} from "../site/src/app/lib/blueprint.js";

test("docstrings belong to the adjacent declaration across attributes and line endings", () => {
    const source = ["/-- A lemma", "    with two lines. -/", "@[simp]", "private", "", "theorem a : True := trivial"].join("\r\n");
    assert.equal(docstringBefore(source, 6), "A lemma\nwith two lines.");
    assert.equal(docstringBefore("def a := 1", 1), "");
    assert.equal(docstringBefore("/-- Earlier docs. -/\ndef a := 1\n/- implementation note -/\ndef b := 2", 4), "");
    assert.equal(docstringBefore("/-- Outer /- nested -/ text. -/\ndef c := 3", 2), "Outer /- nested -/ text.");
    assert.equal(docstringBefore("def a := 1\n-- no doc\ndef b := 2", 3), "");
    assert.equal(docstringBefore(null, 1), "");
    assert.equal(docstringBefore("stray closing marker -/\ndef b := 2", 2), "");
});

test("compiled declaration ranges can start at the doc comment or at the signature", () => {
    const signature = "theorem a : True";
    const declaration = "/-- Read ‘theorem a : True’ here.\n    Also /- nested -/ text. -/\n@[simp]\n" + signature + " := trivial";
    const source = "-- introduction\n" + declaration;
    function read(doc, input = source) {
        return declarationsFromResponses({ name: "Main.lean" }, input, { documents: { a: doc } }, null)[0];
    }
    for (const start of [2, 5]) {
        const d = read({ declaration, signature, line_pos: start, end_line_pos: 5 });
        assert.equal(d.line, 5);
        assert.equal(d.end_line, 5);
        assert.equal(d.docstring, "Read ‘theorem a : True’ here.\nAlso /- nested -/ text.");
    }
    assert.equal(read({ declaration, line_pos: 2 }).line, 2);
    assert.equal(read({ declaration, signature, line_pos: 2 }).end_line, 5);
    assert.equal(read({ declaration, signature: "missing", line_pos: 2 }).line, 2);
    assert.equal(read({ declaration, signature }).line, null);
    assert.equal(read({ declaration, line_pos: 8 }, null).line, 8);
    assert.equal(read({ declaration: "/-- unfinished", line_pos: 2 }).docstring, "");
});

test("compiler reports become ordered source declarations with the right diagnostics and axiom owner", () => {
    const source = "/-- First. -/\nlemma first : True := by\n  sorry\n\ndef second := 2";
    const file = { name: "Proof.lean", id: "proof" };
    const extract = {
        content: "import Init\n" + source,
        documents: {
            second: { line_pos: 6, declaration: "def second := 2", declaration_messages: {
                warnings: ["-:6:0: warning: explicit warning"], errors: ["-:6:1: error: explicit error"],
            }, theorem_messages: { warnings: ["another warning"] } },
            first: { kind: "lemma", line_pos: 3, end_line_pos: 4, is_sorry: true, signature: "lemma first : True" },
            unknown: {},
        },
    };
    const check = { content: "import Init\nimport Std\n" + source,
        lean_messages: { errors: ["-:5:0: error: unresolved goal", "file-wide error"], warnings: ["-:4:0: warning: first warning"] },
        tool_messages: { warnings: ["axioms used by 'first'", "unrelated notice"] },
    };
    const [unknown, first, second] = declarationsFromResponses(file, source, extract, check);
    assert.deepEqual([unknown.name, unknown.line, unknown.docstring, unknown.status], ["unknown", null, "", "proved"]);
    assert.deepEqual([first.name, first.line, first.end_line, first.file_id, first.docstring, first.status, first.errors, first.warnings],
        ["first", 2, 3, "proof", "First.", "error", 1, 1]);
    assert.equal(first.axiom_note, "axioms used by 'first'");
    assert.deepEqual([second.name, second.line, second.end_line, second.axioms, second.errors, second.warnings], ["second", 5, 5, "unknown", 1, 2]);
    assert.deepEqual(second.messages, [{ severity: "error", text: "explicit error" }, { severity: "warning", text: "explicit warning" }]);
    assert.equal(declarationsFromResponses(file, source, extract, null)[1].status, "sorry");
    assert.deepEqual(declarationsFromResponses(file, source, null, null), []);
    assert.deepEqual([{}, { is_sorry: true }, { theorem_messages: { errors: ["bad"] } }].map(declarationStatus), ["proved", "sorry", "error"]);
    assert.equal(declarationStatus({ is_sorry: true, declaration_messages: { errors: ["broken statement"] } }), "error");
});

test("declarations missing source positions retain Engine index order and theorem diagnostics", () => {
    const docs = { z: { index: 2 }, b: { index: 1, theorem_messages: { errors: ["bad theorem"] } }, a: { index: 0 } };
    const snapshot = declarationsFromResponses({ name: "Main.lean" }, "", { documents: docs });
    assert.deepEqual(snapshot.map(d => [d.name, d.status]), [["a", "proved"], ["b", "error"], ["z", "proved"]]);
});

const declaration = (name, kind, status, file = "Main.lean") => ({ name, kind, status, file });

test("the snapshot counts definitions, proofs and failed declarations per file and kind", () => {
    const ds = [declaration("a", "def", "proved"), declaration("b", "lemma", "proved"), declaration("c", "theorem", "sorry"),
        declaration("d", "def", "error", "Lib.lean")];
    const s = summarize(ds, [{ name: "Main.lean" }, { name: "Empty.lean" }], "lean", "today");
    assert.deepEqual([s.declarations, s.theorems, s.proved, s.sorries, s.errors, s.environment, s.taken_at], [4, 2, 1, 1, 1, "lean", "today"]);
    assert.deepEqual(s.by_file["Empty.lean"], { declarations: 0, theorems: 0, proved: 0, sorries: 0, errors: 0 });
    assert.deepEqual(s.by_file["Lib.lean"], { declarations: 1, theorems: 0, proved: 0, sorries: 0, errors: 1 });
    assert.deepEqual(s.by_kind.def, { total: 2, proved: 1, sorry: 0, error: 1 });
});

test("export retains the declaration order, source and dependencies alongside bounded diagnostics", () => {
    const bad = { ...declaration("broken", "lemma", "error"), line: 5, docstring: "A failing lemma.", signature: "lemma broken : True",
        local_value_dependencies: ["base"], local_type_dependencies: ["base", "T"],
        messages: ["first\nmore", "second", "third", "fourth"].map(text => ({ severity: "error", text })) };
    const def = { ...declaration("base", "def", "proved", "Other.lean"), declaration: "def base := 1\n-- hidden" };
    const md = blueprintMarkdown({ name: "Book", description: "My proofs" }, { declarations: [bad, def], summary: { declarations: 2 } });
    assert.match(md, /^# Book\n\nMy proofs/);
    assert.ok(md.indexOf("## Main.lean") < md.indexOf("## Other.lean"));
    assert.match(md, /✗ `broken` <sub>lemma · line 5<\/sub>[\s\S]*A failing lemma\.[\s\S]*lemma broken : True/);
    assert.match(md, /Depends on: `base`, `T`/);
    assert.match(md, /> error: first\n> error: second\n> error: third/);
    assert.ok(!md.includes("fourth") && !md.includes("more") && !md.includes("-- hidden"));
    assert.match(md, /✓ `base`[\s\S]*def base := 1/);
    assert.match(blueprintMarkdown({ name: "New", environment: "Lean" }, {}), /0 declarations.*environment Lean/);
    const older = blueprintMarkdown({ name: "Older" }, { declarations: [declaration("unclassified", "def", "unknown")] });
    assert.match(older, /· `unclassified` <sub>def<\/sub>/);
    assert.ok(older.includes("```lean\n\n```"));
});

test("graphs orient and deduplicate local edges and centre each layer within the canvas", () => {
    const ds = [{ name: "right", local_type_dependencies: ["base"] }, { name: "unused" },
        { name: "left", local_value_dependencies: ["base", "external", "left"], local_type_dependencies: ["base"] },
        { name: "base" }, { name: "end", local_value_dependencies: ["right", "left"] }];
    assert.deepEqual(dependents(ds).get("base"), ["right", "left"]);
    const g = layoutGraph(ds, { nodeWidth: 10, nodeHeight: 4, gapX: 2, gapY: 6 });
    const byName = Object.fromEntries(g.nodes.map(n => [n.name, n]));
    assert.deepEqual(g.edges, [{ from: "base", to: "right" }, { from: "base", to: "left" }, { from: "right", to: "end" }, { from: "left", to: "end" }]);
    assert.deepEqual([byName.base.layer, byName.left.layer, byName.right.layer, byName.end.layer, byName.end.x], [0, 1, 1, 2, 6]);
    for (const n of g.nodes) assert.ok(n.x >= 0 && n.x + 10 <= g.width && n.y >= 0 && n.y + 4 <= g.height);
});

test("cyclic declaration dependencies still produce finite drawable coordinates", () => {
    const g = layoutGraph([{ name: "even", local_value_dependencies: ["odd"] }, { name: "odd", local_value_dependencies: ["even"] }]);
    assert.equal(g.edges.length, 2);
    assert.ok(Number.isFinite(g.width) && g.width > 0 && g.height > 0);
    for (const n of g.nodes) assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y));
    const empty = layoutGraph([]);
    assert.deepEqual(empty.nodes, []);
    assert.ok(empty.height >= 0);
    const sharedLayer = layoutGraph([
        { name: "a", local_value_dependencies: ["b"] }, { name: "b", local_value_dependencies: ["c"] },
        { name: "c", local_value_dependencies: ["a", "root"] }, { name: "peer", local_value_dependencies: ["root"] },
        { name: "root" },
    ]);
    const positions = new Map(sharedLayer.nodes.map(node => [node.name, node]));
    assert.equal(positions.get("peer").layer, positions.get("c").layer);
    assert.ok(positions.get("peer").x > positions.get("c").x);
    assert.ok(sharedLayer.edges.some(edge => edge.from === "a" && edge.to === "c"));
});

test("snapshot comparisons distinguish status changes and same-named declarations in separate files", () => {
    const previous = ["sorry", "proved", "proved", "error"].map((status, i) => declaration("x" + i, "lemma", status));
    const current = ["proved", "error", "sorry", "error"].map((status, i) => declaration("x" + i, "lemma", status));
    const moved = declaration("x0", "lemma", "proved", "Lib.lean");
    const gone = declaration("gone", "def", "proved");
    const diff = diffSnapshots({ declarations: [...previous, gone] }, { declarations: [...current, moved] });
    assert.deepEqual(diff, { proved: [current[0]], broken: [current[1]], sorried: [current[2]], removed: [gone], added: [moved] });
    assert.deepEqual(diffSnapshots(null, null), { proved: [], broken: [], sorried: [], removed: [], added: [] });
});
