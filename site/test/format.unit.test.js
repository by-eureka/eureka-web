import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { createHash } from "node:crypto";
import test from "node:test";
import { ago, bytes, byteLength, copyText, declaredNames, download, fingerprint, headline, ms, outcome,
    percent, plural, timeOnly, toCSV, when } from "../src/app/lib/format.js";

test("file sizes count UTF-8 bytes and durations keep the displayed precision at unit boundaries", () => {
    assert.equal(byteLength("∀ 𝔸"), 8);
    assert.equal(byteLength(null), 0);
    for (const [value, expected] of [[null, ""], [0, "0 B"], [1023, "1023 B"], [1024, "1.0 kB"], [1048576, "1.00 MB"]]) {
        assert.equal(bytes(value), expected);
    }
    for (const [value, expected] of [[null, ""], [Infinity, ""], ["not a time", ""], [1.8, "2 ms"],
        ["1000", "1.0 s"], [10000, "10 s"], [60000, "1.0 min"]]) assert.equal(ms(value), expected);
    assert.equal(percent(1, 3), 33);
    assert.equal(percent(1, 0), 0);
    assert.equal(plural(1, "file"), "1 file");
    assert.equal(plural(0, "file"), "0 files");
    assert.equal(plural(2, "entry", "entries"), "2 entries");
});

test("file history shows recent changes relative to now and older dates in the reader's locale", () => {
    const recent = new Date("2026-03-08T14:30:25Z");
    assert.equal(when(null), "never");
    assert.equal(when("invalid"), "invalid");
    assert.equal(when(recent), recent.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));
    assert.equal(when(recent, { time: false }), recent.toLocaleString(undefined, { dateStyle: "medium" }));
    assert.equal(timeOnly(recent), recent.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
    assert.equal(ago(null), "never");
    assert.equal(ago("invalid"), "invalid");
    for (const [seconds, expected] of [[0, "just now"], [5, "5 s ago"], [60, "1 min ago"], [3600, "1 h ago"],
        [86400, "yesterday"], [2 * 86400, "2 days ago"], [14 * 86400, recent.toLocaleDateString(undefined, { day: "numeric", month: "short" })],
        [365 * 86400, recent.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })]]) {
        assert.equal(ago(recent, recent.valueOf() + seconds * 1000), expected);
    }
});

test("Lean previews identify the first declaration and completion skips anonymous examples", () => {
    const proof = "import Init\n  theorem α : True := trivial\nprivate unsafe def compute := 1\n@[simp] protected lemma ns.x : True := trivial\nexample : True := trivial";
    assert.equal(headline(proof), "theorem α : True := trivial");
    assert.equal(headline("\n\n  import Init", 7), "import…");
    assert.equal(headline(null), "");
    assert.deepEqual(declaredNames(proof), [{ kind: "theorem", name: "α" }, { kind: "def", name: "compute" }, { kind: "lemma", name: "ns.x" }]);
    assert.deepEqual(declaredNames(undefined), []);
    assert.deepEqual(declaredNames("example (n : Nat) := n\nexample 2 = 2 := rfl"), []);
});

test("statement fingerprints match SHA-256 across whitespace and retain Unicode identifiers", async () => {
    const hash = value => createHash("sha256").update(value).digest("hex");
    assert.equal(await fingerprint("  theorem\n α\t: True  "), hash("theorem α : True").slice(0, 10));
    assert.equal(await fingerprint(null, 64), hash(""));
});

test("run history distinguishes proof verdicts, infrastructure errors and unfinished rows", () => {
    for (const [row, label, tone, glyph] of [
        [{ status: "user_error", okay: true }, "user error", "amber", "!"], [{ status: "internal_error" }, "internal error", "rose", "✗"],
        [{ status: "error", error_type: "LeanTimeout" }, "timeout", "rose", "✗"], [{ status: "error", error_type: "LeanResourceExceeded" }, "out of resources", "rose", "✗"],
        [{ status: "error" }, "error", "rose", "✗"], [{ okay: true }, "okay", "emerald", "✓"],
        [{ okay: false }, "not okay", "rose", "✗"], [undefined, "done", "zinc", "·"],
    ]) assert.deepEqual(outcome(row), { label, tone, glyph });
});

test("CSV exports preserve quote marks, Unicode, newlines, missing values and structured proof data", () => {
    const columns = ["name", "result", "note"];
    assert.equal(toCSV([], columns), '"name","result","note"');
    assert.equal(toCSV([{ name: 'α,"b"', result: { okay: false }, note: "first\nnext" }, { name: null, result: 0 }], columns),
        '"name","result","note"\n"α,""b""","{""okay"":false}","first\nnext"\n"","0",""');
});

test("copying a link reports clipboard denial and retains the original address", async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const link = "https://example.test/app/files/alpha";
    let copied;
    try {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText(value) { copied = value; } } });
        assert.equal(await copyText(link), true);
        assert.equal(copied, link);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText() { throw new Error("Permission denied"); } } });
        assert.equal(await copyText(link), false);
    } finally {
        if (original) Object.defineProperty(navigator, "clipboard", original);
        else delete navigator.clipboard;
    }
});

test("downloads retain the filename, content and MIME type until the temporary URL is released", async t => {
    const doc = Object.getOwnPropertyDescriptor(globalThis, "document");
    t.after(() => { if (doc) Object.defineProperty(globalThis, "document", doc); else delete globalThis.document; });
    const events = [];
    const anchor = { click() { events.push("click"); }, remove() { events.push("remove"); } };
    globalThis.document = { createElement(tag) { assert.equal(tag, "a"); return anchor; },
        body: { appendChild(element) { assert.equal(element, anchor); events.push("append"); } } };
    let revoke;
    t.mock.method(globalThis, "setTimeout", callback => { revoke = callback; });
    for (const [args, mime] of [[["proof.lean", "theorem α"], "text/plain"], [["runs.csv", "α,1", "text/csv"], "text/csv"]]) {
        events.length = 0;
        download(...args);
        assert.deepEqual(events, ["append", "click", "remove"]);
        assert.equal(anchor.download, args[0]);
        const blob = resolveObjectURL(anchor.href);
        assert.equal(blob.type, mime + ";charset=utf-8");
        assert.equal(await blob.text(), args[1]);
        revoke();
        assert.equal(resolveObjectURL(anchor.href), undefined);
    }
});
