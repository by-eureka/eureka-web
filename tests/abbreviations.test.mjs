import assert from "node:assert/strict";
import test from "node:test";
import table from "../site/src/app/editor/abbreviations.json" with { type: "json" };
import {
    abbreviationsFor, canExtend, CURSOR, decide, isUniqueAndComplete,
    prefixMatches, replacement, simulateTyping, startsNew, symbolFor,
} from "../site/src/app/editor/abbreviations.js";

test("each shipped Lean abbreviation converts to its exact symbol and appears in the reverse lookup", () => {
    for (const [key, raw] of Object.entries(table)) {
        const symbol = raw.replace(CURSOR, "");
        const marker = raw.indexOf(CURSOR);
        assert.deepEqual(replacement(key), {
            text: symbol, cursor: marker < 0 ? symbol.length : marker, consumed: key.length,
        }, key);
        assert(abbreviationsFor(symbol).includes(key), key);
    }
    const arrows = abbreviationsFor("→");
    assert.equal(arrows[0], "r");
    assert.deepEqual([...arrows].sort((a, b) => a.length - b.length || a.localeCompare(b)), arrows);
    assert.deepEqual(abbreviationsFor("absent abbreviation"), []);
    assert.equal(symbolFor("constructor"), undefined);
});

test("typing waits on ambiguous prefixes and converts the longest complete prefix at a boundary", () => {
    assert(prefixMatches("al").includes("alpha"));
    assert(canExtend("al"));
    assert.equal(isUniqueAndComplete("al"), false);
    assert.equal(isUniqueAndComplete("a"), false);
    assert.equal(isUniqueAndComplete("alpha"), true);
    assert.deepEqual(decide("al", "p"), { action: "extend", abbreviation: "alp" });
    assert.deepEqual(decide("alph", "a"), { action: "replace", text: "α", cursor: 1, consumed: 5, length: 5 });
    assert.deepEqual(replacement("alpha1"), { text: "α1", cursor: 2, consumed: 5 });
    assert.deepEqual(replacement("<>x"), { text: "⟨⟩x", cursor: 1, consumed: 2 });
    assert.equal(replacement(""), null);
    assert.equal(replacement("🌱"), null);
    assert.deepEqual(decide("", "🌱"), { action: "drop" });
    assert(startsNew({ action: "drop" }, "\\"));
    assert.equal(startsNew(decide("", "\\"), "\\"), false);
    assert.equal(startsNew(decide("al", "\\"), "\\"), true);
});

test("typing consecutive and escaped abbreviations preserves the surrounding Lean source", () => {
    assert.equal(simulateTyping("example \\forall x, x \\to\t x"), "example ∀ x, x → x");
    assert.equal(simulateTyping("\\al\\beta"), "αlβ");
    assert.equal(simulateTyping("\\\\alpha"), "\\alpha");
    assert.equal(simulateTyping("a\tb\\\t\\🌱"), "a\tb\\\\🌱");
});
