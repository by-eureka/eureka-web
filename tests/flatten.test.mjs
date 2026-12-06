import test from "node:test";
import assert from "node:assert/strict";
import { flattenImports, moduleOfPath } from "../site/src/app/lib/flatten.js";

test("files without project imports keep their original text and line endings", () => {
    const source = "module\r\n-- core types\r\npublic import Init\r\n\r\nexample : True := by trivial";
    assert.equal(moduleOfPath("Algebra/Base.lean"), "Algebra.Base");
    assert.deepEqual(flattenImports(source, new Map(), "Main"), { content: source, inlined: [] });
});

test("a diamond includes the common dependency once and puts external imports before declarations", () => {
    const modules = new Map([
        ["Lib.Base", "import Std\n\ndef base := 1"],
        ["Lib.Left", "import Lib.Base\nimport Std\n\ndef left := base"],
        ["Lib.Right", "import Lib.Base\n\ndef right := base"],
    ]);
    const body = "example : left = right := by\n  rfl\n";
    const result = flattenImports("import Init\nimport Lib.Left\nimport Lib.Right\nimport Std\n\n" + body, modules, "Main");
    assert.deepEqual(result.inlined, ["Lib.Base", "Lib.Left", "Lib.Right"]);
    assert.deepEqual(result.content.split("\n").filter(line => line.startsWith("import ")), ["import Init", "import Std"]);
    assert.deepEqual(result.content.match(/^def .+$/gm), ["def base := 1", "def left := base", "def right := base"]);
    assert.ok(result.content.endsWith(body));
});

test("a local import cycle is reported even when it starts below the checked file", () => {
    const files = new Map([["A", "import B"], ["B", "import A"]]);
    const result = flattenImports("import A\nexample : True := by trivial", files, "Main");
    assert.equal(result.problem, "Circular project import: A → B → A.");
    assert.deepEqual(result.inlined, []);
});

test("a direct self import identifies the file and preserves its source", () => {
    const source = "import Main\nexample : True := by trivial";
    const result = flattenImports(source, new Map([["Main", source]]), "Main");
    assert.equal(result.problem, "Circular project import: Main → Main.");
    assert.equal(result.content, source);
});

test("a source without a registered module name can still import a project dependency", () => {
    const result = flattenImports("import Helper\nexample : answer = 42 := rfl", new Map([["Helper", "def answer := 42"]]));
    assert.deepEqual(result.inlined, ["Helper"]);
    assert.ok(result.content.includes("def answer := 42"));
    assert.ok(result.content.endsWith("example : answer = 42 := rfl"));
});
