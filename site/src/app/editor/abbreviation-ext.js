// The CodeMirror side of the unicode abbreviations (see abbreviations.js for
// the rules). A state field tracks the abbreviation being typed (`\alp`, shown
// underlined); an input handler sees each typed character before it is inserted
// and either lets it extend the abbreviation or replaces the whole thing with
// the symbol in one transaction (one undo step); a keymap gives Tab (convert
// now), Escape (leave the text as typed) and Enter (convert, then the newline).
// Moving the cursor out of the abbreviation converts it too. A small tooltip
// lists the abbreviations the typed prefix could still become.
import { StateField, StateEffect, Annotation, Prec, EditorSelection } from "@codemirror/state";
import { EditorView, Decoration, keymap, showTooltip } from "@codemirror/view";
import { decide, replacement, startsNew, prefixMatches, symbolFor, canExtend, CURSOR } from "./abbreviations.js";

const setTracked = StateEffect.define(); // {from, to} | null
const action = Annotation.define(); // "replace" | "drop"

// The tracked range {from, to}: `from` is the backslash, `to` the end of the text
// typed so far. Null when nothing is being typed.
export const abbreviationField = StateField.define({
    create: () => null,
    update(value, tr) {
        // A tracked range belongs to one cursor. Let CodeMirror edit every selection together.
        if (tr.newSelection.ranges.length !== 1) return null;
        for (const effect of tr.effects) if (effect.is(setTracked)) return effect.value;
        if (tr.annotation(action)) return null;
        if (tr.docChanged) {
            // Typing a backslash can insert at a cursor or replace selected text.
            if (tr.isUserEvent("input.type")) {
                let started = null;
                tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
                    if (toB === tr.newSelection.main.head && inserted.toString() === "\\") started = { from: fromB, to: toB };
                });
                if (started) return started;
            }
            if (value) {
                const from = tr.changes.mapPos(value.from, 1);
                const to = tr.changes.mapPos(value.to, 1);
                if (to <= from || tr.newDoc.sliceString(from, from + 1) !== "\\") return null;
                const text = tr.newDoc.sliceString(from, to);
                // A change we did not make (paste, auto-closed bracket) that leaves no
                // possible abbreviation ends the tracking.
                if (/[\n\r]/.test(text) || !canExtend(text.slice(1))) return null;
                return { from, to };
            }
            return value;
        }
        return value;
    },
});

// The text after the backslash of the tracked abbreviation, or null.
export function currentAbbreviation(state) {
    const tracked = state.field(abbreviationField, false);
    if (!tracked) return null;
    return state.doc.sliceString(tracked.from + 1, tracked.to);
}

// The transaction spec that replaces `tracked` (plus `extra` characters already
// inserted after it) with `text`, placing the cursor at `cursor` within it.
function replaceSpec(tracked, extra, { text, cursor }, startNewAt = null) {
    const from = tracked.from;
    const to = tracked.to + extra;
    const effects = [setTracked.of(startNewAt == null ? null : { from: from + startNewAt, to: from + startNewAt + 1 })];
    return {
        changes: { from, to, insert: text },
        selection: EditorSelection.cursor(from + cursor),
        annotations: [action.of("replace")],
        effects,
        userEvent: "input.abbreviation",
    };
}

const abbreviationFilter = EditorView.inputHandler.of((view, from, to, text) => {
    // Typed text arrives here before it becomes a transaction. We only act when a
    // tracked abbreviation ends exactly at `from` (the cursor) and the input is a
    // plain insertion.
    const tracked = view.state.field(abbreviationField, false);
    if (!tracked || from !== to || from !== tracked.to || !text) return false;
    const abbreviation = view.state.doc.sliceString(tracked.from + 1, tracked.to);
    const decision = decide(abbreviation, text);
    if (decision.action === "extend") return false; // let the insertion through; the field maps the range
    if (decision.action === "drop") {
        // Nothing matches: insert the text as typed and stop tracking (unless the
        // typed character is a backslash, which starts a new abbreviation).
        const newStart = startsNew(decision, text) ? from : null;
        view.dispatch({
            changes: { from, to, insert: text },
            selection: EditorSelection.cursor(from + text.length),
            annotations: [action.of("drop")],
            effects: [setTracked.of(newStart == null ? null : { from: newStart, to: newStart + 1 })],
            userEvent: "input.type",
        });
        return true;
    }
    // Replace: the abbreviation (plus the leftover characters) becomes the symbol.
    // If the leftover ends in a backslash, that backslash begins the next one.
    const startNewAt = startsNew(decision, text) ? decision.text.length - 1 : null;
    const spec = replaceSpec({ from: tracked.from, to: tracked.to }, 0, decision, startNewAt);
    // The typed text is included in `decision.text`; replace the tracked range only.
    view.dispatch(spec);
    return true;
});

// Convert the tracked abbreviation right away (Tab), e.g. `\l` → ←.
export function convertAbbreviation(view) {
    const tracked = view.state.field(abbreviationField, false);
    if (!tracked) return false;
    const abbreviation = view.state.doc.sliceString(tracked.from + 1, tracked.to);
    const r = replacement(abbreviation);
    if (!r) {
        view.dispatch({ effects: setTracked.of(null) });
        return true;
    }
    view.dispatch(replaceSpec(tracked, 0, r));
    return true;
}

// Leave the text as typed (Escape).
export function cancelAbbreviation(view) {
    if (!view.state.field(abbreviationField, false)) return false;
    view.dispatch({ effects: setTracked.of(null) });
    return true;
}

// When the cursor leaves the abbreviation, convert what was typed.
const leaveListener = EditorView.updateListener.of((update) => {
    if (!update.selectionSet || update.docChanged) return;
    const tracked = update.state.field(abbreviationField, false);
    if (!tracked) return;
    const head = update.state.selection.main.head;
    if (head >= tracked.from && head <= tracked.to) return;
    const abbreviation = update.state.doc.sliceString(tracked.from + 1, tracked.to);
    const r = replacement(abbreviation);
    // Dispatch after this update finishes.
    queueMicrotask(() => {
        const state = update.view.state;
        if (state.field(abbreviationField, false) !== tracked) return;
        const head = state.selection.main.head;
        if (head >= tracked.from && head <= tracked.to) return;
        if (r) update.view.dispatch({ ...replaceSpec(tracked, 0, r), selection: undefined });
        else update.view.dispatch({ effects: setTracked.of(null) });
    });
});

const underline = Decoration.mark({ class: "cm-abbreviation" });
const decorations = EditorView.decorations.compute([abbreviationField], (state) => {
    const tracked = state.field(abbreviationField);
    return tracked && tracked.to > tracked.from ? Decoration.set([underline.range(tracked.from, tracked.to)]) : Decoration.none;
});

// A tooltip with the candidates for the typed prefix, so people learn them.
const candidatesTooltip = showTooltip.compute([abbreviationField], (state) => {
    const tracked = state.field(abbreviationField);
    if (!tracked) return null;
    const prefix = state.doc.sliceString(tracked.from + 1, tracked.to);
    const matches = prefixMatches(prefix).sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, 8);
    if (!matches.length) return null;
    return {
        pos: tracked.from,
        above: false,
        strictSide: false,
        arrow: false,
        create() {
            const dom = document.createElement("div");
            dom.className = "cm-abbreviation-tooltip";
            dom.setAttribute("role", "status");
            dom.setAttribute("aria-label", "Unicode abbreviation candidates");
            for (const a of matches) {
                const row = document.createElement("div");
                const key = document.createElement("span");
                key.className = "cm-abbreviation-key";
                key.textContent = "\\" + a;
                const sym = document.createElement("span");
                sym.className = "cm-abbreviation-symbol";
                sym.textContent = (symbolFor(a) ?? "").replace(CURSOR, "");
                row.append(key, sym);
                dom.appendChild(row);
            }
            if (prefixMatches(prefix).length > matches.length) {
                const more = document.createElement("div");
                more.className = "cm-abbreviation-more";
                more.textContent = `… ${prefixMatches(prefix).length - matches.length} more`;
                dom.appendChild(more);
            }
            return { dom };
        },
    };
});

// Enter converts what was typed and then inserts the newline (the binding
// returns false so the normal Enter command still runs).
function convertThenContinue(view) {
    convertAbbreviation(view);
    return false;
}

const abbreviationKeymap = Prec.highest(keymap.of([
    { key: "Tab", run: convertAbbreviation },
    { key: "Escape", run: cancelAbbreviation },
    { key: "Enter", run: convertThenContinue },
]));

export function abbreviations() {
    return [abbreviationField, abbreviationFilter, leaveListener, decorations, candidatesTooltip, abbreviationKeymap];
}
