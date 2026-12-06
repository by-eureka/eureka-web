import assert from "node:assert/strict";
import test from "node:test";
import { fileVersions } from "../src/app/data/job-history.js";

const main = "Main.lean";
const helper = "Helper.lean";
const edit = (seq, changed, attempt = "lead") => ({ seq, attempt, event: "tool", data: { name: "apply_patch", changed } });
const check = (seq, path, errors, attempt = "lead", fields = {}) => ({ seq, attempt, event: "tool",
    data: { name: "lean_sync", summary: { path, errors }, ...fields } });
const legacy = (seq, fields) => ({ seq, attempt: "lead", event: "tool_start", data: { name: "write_file", ...fields } });

test("interleaved file edits attach only the first subsequent file check from the same attempt", () => {
    const versions = fileVersions([
        edit(1, [{ path: main, content: "sorry" }, { path: helper, content: "def x := 1", sorries: 0 }]),
        check(2, main, 8, "helper"), check(3, null, 5), check(4, helper, 2), check(5, helper, 3),
        edit(6, [{ path: main, content: "sorryAx sorry" }]), check(7, main, 1),
        edit(8, [{ path: main, content: "def y := 2" }]), { seq: 9, attempt: "lead", event: "attempt_end" },
        check(10, main, 0),
    ], null);
    assert.deepEqual(versions.map(v => [v.seq, v.path, v.sorries, v.verdict?.errors]), [
        [1, main, 1, undefined], [1, helper, 0, 2], [6, main, 1, 1], [8, main, 0, undefined],
    ]);
});

test("a pathless single-file sync needs a diagnostic count and cannot certify a later edit", () => {
    const versions = fileVersions([
        edit(1, [{ path: main, content: "first" }]),
        { seq: 2, attempt: "lead", event: "tool_start", data: { name: "lean_sync", call_id: "checking" } },
        edit(3, [{ path: main, content: "second" }]),
        check(4, null, 7, "lead", { call_id: "checking" }),
        check(5, null, undefined), check(6, null, 8, "lead", { error: true }),
        check(7, null, 0),
    ], main);
    assert.deepEqual(versions.map(v => v.verdict?.errors), [undefined, 0]);
});

test("a successful patch the worker could not reconstruct retires only its affected paths", () => {
    const versions = fileVersions([
        edit(1, [{ path: main, content: "one" }, { path: helper, content: "two" }]),
        { seq: 2, attempt: "lead", event: "tool", data: { name: "apply_patch", summary: { paths: [main] } } },
        { seq: 3, attempt: "lead", event: "tool_start", data: { name: "write_file", summary: { path: helper } } },
        { seq: 4, attempt: "lead", event: "tool", data: { name: "write_file", summary: { path: helper }, error: true } },
        check(5, main, 3), check(6, helper, 1),
        edit(7, [{ path: main, content: "three" }]),
        { seq: 8, attempt: "lead", event: "tool", data: { name: "write_file", summary: { path: main } } },
        check(9, main, 0),
    ], null);
    assert.deepEqual(versions.map(v => v.verdict?.errors), [undefined, 1, undefined]);
});

test("archived single-file writes retain the recorded source when arguments are missing or trimmed", () => {
    const events = [
        { seq: 1, event: "attempt_start", data: {} }, { seq: 2, event: "tool", data: { name: "read_file" } },
        legacy(3, { content: "one", arguments: '{"path":"Other.lean"}' }),
        legacy(4, { content: "two", arguments: "{", call_id: "old" }),
        { seq: 5, attempt: "lead", event: "tool", data: { name: "write_file", call_id: "old", summary: { path: main } } },
        check(6, main, 1), legacy(7, { content: "three", summary: { path: helper } }),
    ];
    assert.deepEqual(fileVersions(events, main).map(v => [v.path, v.content, v.verdict?.errors]), [
        ["Other.lean", "one", undefined], [main, "two", 1], [helper, "three", undefined],
    ]);
    assert.deepEqual(fileVersions([legacy(1, { content: "no path" })], null), []);
});

test("failed writes and duplicates from mixed-format archives do not become selectable revisions", () => {
    const versions = fileVersions([
        legacy(1, { content: "unconfirmed", call_id: "a" }),
        edit(2, [{ path: main, content: "later" }]),
        { seq: 3, attempt: "lead", event: "tool", data: { name: "write_file", call_id: "a", error: true } },
        check(4, main, 2), legacy(5, { content: "early", call_id: "b" }),
        { seq: 6, attempt: "lead", event: "tool", data: { name: "write_file", call_id: "b", changed: [{ path: main, content: "saved" }] } },
        legacy(7, { content: "failed", call_id: "c" }),
        { seq: 8, attempt: "lead", event: "tool", data: { name: "write_file", call_id: "c", error: true } },
        check(9, main, 0),
    ], main);
    assert.deepEqual(versions.map(v => [v.seq, v.content, v.verdict?.errors]), [[2, "later", 2], [6, "saved", 0]]);
});

test("incomplete archived events leave the remaining proof history readable", () => {
    const versions = fileVersions([
        { seq: 1, event: "tool", attempt: "lead", data: null },
        edit(2, { path: main }), edit(3, [null, { content: "lost path" }, { path: helper }, { path: main, content: "" }]),
        check(4, main, 0),
    ], main);
    assert.deepEqual(versions.map(v => [v.path, v.content, v.verdict.errors]), [[main, "", 0]]);
});
