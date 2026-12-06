import test from "node:test";
import assert from "node:assert/strict";
import {
    mathlibLabel, mathlibUrl, libraryName, libraryUrl, leanLabel, describeEnvironment,
    environmentSuffix, optionLabel, excludedModules, excludedCount, packages,
} from "../src/app/lib/environment.js";

const rev = "d0a9".repeat(10);
const library = { name: "example", repo_url: "https://github.com/example/library.git/",
    revision: rev, subdir: "lean", lean_toolchain: "leanprover/lean4:v4.22.0",
    lean_version: "4.23.0", mathlib: { rev, input_rev: "v4.23.0" } };

test("a catalog entry without recorded contents keeps its toolchain and unqualified name", () => {
    assert.equal(describeEnvironment(null), "");
    assert.equal(environmentSuffix(null), "");
    assert.equal(leanLabel({ lean_toolchain: "unknown" }), null);
    assert.equal(libraryName({}), null);
    assert.equal(libraryUrl({}), null);
    assert.equal(mathlibUrl({}), "https://github.com/leanprover-community/mathlib4");
    const pending = { name: "pending", lean_toolchain: "leanprover/lean4:v4.22.0" };
    assert.equal(optionLabel(pending), "pending");
    assert.equal(describeEnvironment(pending), "Lean 4.22.0 · contents recorded after the first build");
    assert.deepEqual(excludedModules({}), []);
    assert.deepEqual(packages({}), []);
});

test("the workbench and the guide use the recorded compiler, tag and source revision", () => {
    assert.equal(optionLabel(library), "example — Lean 4.23.0, Mathlib v4.23.0");
    assert.equal(describeEnvironment(library), "Lean 4.23.0 · Mathlib v4.23.0 · library @ " + rev.slice(0, 7));
    assert.equal(libraryUrl(library), "https://github.com/example/library/tree/" + rev + "/lean");
    assert.equal(libraryUrl({ ...library, subdir: null }), "https://github.com/example/library/tree/" + rev);
    assert.equal(libraryUrl({ ...library, revision: null }), "https://github.com/example/library");
    assert.equal(mathlibUrl(library), "https://github.com/leanprover-community/mathlib4/tree/" + rev);
    for (const input_rev of [undefined, rev]) {
        assert.equal(mathlibLabel({ mathlib: { rev, input_rev } }), rev.slice(0, 10));
    }
    assert.equal(environmentSuffix({ mathlib: library.mathlib }), "Mathlib v4.23.0");
    assert.equal(environmentSuffix({ lean_version: "4.23.0" }), "Lean 4.23.0");
    assert.equal(describeEnvironment({ repo_url: library.repo_url, lean_version: "4.23.0" }), "Lean 4.23.0 · library");
});

test("package listing preserves the published manifest and counts dependent exclusions", () => {
    const dependencies = ["Zeta", "Batteries", "mathlib", "Aesop"].map(name => ({ name, rev }));
    assert.deepEqual(packages({ dependencies }).map(p => p.name), ["mathlib", "Aesop", "Batteries", "Zeta"]);
    assert.deepEqual(dependencies.map(p => p.name), ["Zeta", "Batteries", "mathlib", "Aesop"]);
    assert.equal(excludedCount({ excluded_modules: [{ module: "A", dependents: ["B", "C"] }, { module: "D" }] }), 4);
});
