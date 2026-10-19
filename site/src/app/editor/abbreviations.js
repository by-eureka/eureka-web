// The unicode abbreviation engine: `\alpha` → α, `\to` → →, `\<` → ⟨, like the
// Lean 4 VS Code extension. The table is the extension's own abbreviations.json
// (lean4-unicode-input, MIT licence, https://github.com/leanprover/vscode-lean4),
// shipped unchanged next to this file. Everything here is pure; the CodeMirror
// extension in abbreviation-ext.js wires it to the editor.
//
// The rules, as the extension implements them:
//   - a `\` starts an abbreviation; the text after it (`alp`) is the abbreviation;
//   - typing a character extends it. If the result is the unique abbreviation with
//     that prefix and is itself complete (`alpha`), it is replaced at once;
//   - if the result can no longer be extended (`alpha1`, `l `), the longest prefix
//     that is an abbreviation is replaced and the rest is kept (`α1`, `← `);
//   - Tab converts the current abbreviation right away; Escape abandons it;
//   - `\\` gives a backslash (`\` is itself an abbreviation for `\`);
//   - `$CURSOR` in a replacement (`\<>` → `⟨⟩`) says where the cursor goes.
import table from "./abbreviations.json" with { type: "json" };

export const CURSOR = "$CURSOR";

const ABBREVIATIONS = Object.keys(table);

// The raw replacement for an exact abbreviation, possibly holding $CURSOR.
export function symbolFor(abbreviation) {
    return Object.prototype.hasOwnProperty.call(table, abbreviation) ? table[abbreviation] : undefined;
}

// Every abbreviation that starts with `prefix` (including `prefix` itself).
export function prefixMatches(prefix) {
    return ABBREVIATIONS.filter((a) => a.startsWith(prefix));
}

export function canExtend(abbreviation) {
    return ABBREVIATIONS.some((a) => a.startsWith(abbreviation));
}

// True when `abbreviation` is the only abbreviation with that prefix, i.e. no
// further character could make a different abbreviation out of it.
export function isUniqueAndComplete(abbreviation) {
    if (symbolFor(abbreviation) === undefined) return false;
    let count = 0;
    for (const a of ABBREVIATIONS) if (a.startsWith(abbreviation) && ++count > 1) return false;
    return count === 1;
}

// The text an abbreviation turns into: the symbol for its longest prefix that is
// an abbreviation, followed by the leftover characters (`alpha1` → `α1`). Returns
// {text, cursor, consumed}: the cursor offset inside `text` and how many characters
// of the abbreviation the symbol stands for; null when no prefix matches at all.
export function replacement(abbreviation) {
    if (!abbreviation) return null;
    for (let end = abbreviation.length; end > 0; end--) {
        const symbol = symbolFor(abbreviation.slice(0, end));
        if (symbol === undefined) continue;
        const rest = abbreviation.slice(end);
        const marker = symbol.indexOf(CURSOR);
        if (marker < 0) {
            const text = symbol + rest;
            return { text, cursor: text.length, consumed: end };
        }
        const text = symbol.slice(0, marker) + symbol.slice(marker + CURSOR.length) + rest;
        return { text, cursor: marker, consumed: end };
    }
    return null;
}

// What to do after `inserted` is typed at the end of the tracked abbreviation
// `abbreviation` (the text after the backslash). One of:
//   {action: "extend", abbreviation}        keep tracking the longer abbreviation
//   {action: "replace", text, cursor}       replace `\` + abbreviation + inserted
//   {action: "drop"}                        nothing matches; stop tracking
export function decide(abbreviation, inserted) {
    const next = abbreviation + inserted;
    if (isUniqueAndComplete(next)) return { action: "replace", ...replacement(next), length: next.length };
    if (canExtend(next)) return { action: "extend", abbreviation: next };
    const r = replacement(next);
    return r ? { action: "replace", ...r, length: next.length } : { action: "drop" };
}

// Abbreviations for a symbol, shortest first: the palette shows these so people
// learn to type them.
const reverse = new Map();
for (const [abbreviation, symbol] of Object.entries(table)) {
    const plain = symbol.replace(CURSOR, "");
    if (!reverse.has(plain)) reverse.set(plain, []);
    reverse.get(plain).push(abbreviation);
}
for (const list of reverse.values()) list.sort((a, b) => a.length - b.length || a.localeCompare(b));

export function abbreviationsFor(symbol) {
    return reverse.get(symbol) ?? [];
}

// After `decide(abbreviation, inserted)`, is the typed character a backslash
// that was left over (not part of the symbol) and so begins a new abbreviation?
export function startsNew(decision, inserted) {
    if (inserted !== "\\") return false;
    if (decision.action === "drop") return true;
    return decision.action === "replace" && decision.consumed < decision.length;
}

// Simulates typing `text` character by character into an empty editor with the
// rules above (used by the tests and nowhere else). Tab is "\t": convert now.
export function simulateTyping(text) {
    let out = "";
    let tracked = null; // {start, abbreviation}
    for (const ch of text) {
        if (ch === "\t") {
            if (tracked) {
                const r = replacement(tracked.abbreviation);
                if (r) out = out.slice(0, tracked.start) + r.text;
                tracked = null;
            } else out += ch;
            continue;
        }
        if (!tracked) {
            if (ch === "\\") tracked = { start: out.length, abbreviation: "" };
            out += ch;
            continue;
        }
        const d = decide(tracked.abbreviation, ch);
        if (d.action === "extend") { out += ch; tracked.abbreviation = d.abbreviation; }
        else if (d.action === "replace") { out = out.slice(0, tracked.start) + d.text; tracked = null; }
        else { out += ch; tracked = null; }
        // A backslash that ended one abbreviation (`\al\` → `αl\`) starts the next;
        // the backslash that `\\` produces does not.
        if (startsNew(d, ch)) tracked = { start: out.length - 1, abbreviation: "" };
    }
    return out;
}
