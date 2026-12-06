// Builds the Lean editor: CodeMirror 6 with the Lean mode, unicode
// abbreviations, diagnostics, completion, search, folding, bracket matching
// and the workbench's shortcuts. Loaded with a dynamic import so routes
// without an editor stay light. `createEditor` returns a small handle the
// Svelte component drives; nothing else in the app touches CodeMirror.
import { EditorState, Compartment, EditorSelection, StateField, StateEffect } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightSpecialChars, placeholder as placeholderExt, Decoration, scrollPastEnd } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, toggleComment, indentMore, indentLess } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { searchKeymap, highlightSelectionMatches, openSearchPanel } from "@codemirror/search";
import { lintKeymap } from "@codemirror/lint";
import { lean } from "./lean.js";
import { editorTheme, leanHighlight } from "./theme.js";
import { abbreviations, currentAbbreviation } from "./abbreviation-ext.js";
import { leanCompletion } from "./completion.js";
import { applyDiagnostics, lintGutter } from "./diagnostics.js";

// A highlighted line (the one whose goal is shown).
const setGoalLine = StateEffect.define();
const goalLineField = StateField.define({
    create: () => Decoration.none,
    update(deco, tr) {
        deco = deco.map(tr.changes);
        for (const e of tr.effects) {
            if (!e.is(setGoalLine)) continue;
            if (e.value == null || e.value < 1 || e.value > tr.state.doc.lines) return Decoration.none;
            const line = tr.state.doc.line(e.value);
            return Decoration.set([Decoration.line({ class: "cm-goal-line" }).range(line.from)]);
        }
        return deco;
    },
    provide: (f) => EditorView.decorations.from(f),
});

export function createEditor({
    parent, doc = "", readOnly = false, wrap = true, placeholder = "",
    onChange, onCursor, onAbbreviation, onRun, onRunGoals, onSave, onFocusChange,
}) {
    const wrapComp = new Compartment();
    const readOnlyComp = new Compartment();

    const shortcuts = keymap.of([
        { key: "Mod-Enter", run: () => { onRun?.(); return true; }, preventDefault: true },
        { key: "Mod-Shift-Enter", run: () => { onRunGoals?.(); return true; }, preventDefault: true },
        { key: "Mod-s", run: () => { onSave?.(); return true; }, preventDefault: true },
        { key: "Mod-/", run: toggleComment },
        { key: "Tab", run: indentMore, shift: indentLess },
    ]);

    const listener = EditorView.updateListener.of((update) => {
        if (update.docChanged) onChange?.(update.state.doc.toString());
        if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head;
            const line = update.state.doc.lineAt(head);
            onCursor?.({ line: line.number, col: head - line.from + 1, selection: update.state.selection.main.empty ? 0 : Math.abs(update.state.selection.main.to - update.state.selection.main.from) });
        }
        if (update.docChanged || update.selectionSet || update.transactions.some((t) => t.effects.length)) {
            onAbbreviation?.(currentAbbreviation(update.state));
        }
        if (update.focusChanged) onFocusChange?.(update.view.hasFocus);
    });

    // Every document (tab) gets its own EditorState built from the same extensions,
    // so compartments and listeners keep working after view.setState().
    const extensions = [
            lineNumbers(),
            highlightActiveLineGutter(),
            highlightSpecialChars(),
            history(),
            foldGutter({ openText: "▾", closedText: "▸" }),
            drawSelection(),
            dropCursor(),
            EditorState.allowMultipleSelections.of(true),
            indentOnInput(),
            bracketMatching({ brackets: "()[]{}⟨⟩⦃⦄" }),
            closeBrackets(),
            abbreviations(), // active Unicode input gets Tab, Escape and Enter before completion
            leanCompletion(),
            rectangularSelection(),
            crosshairCursor(),
            highlightActiveLine(),
            highlightSelectionMatches(),
            lintGutter(),
            goalLineField,
            shortcuts,
            keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, ...lintKeymap]),
            lean(),
            editorTheme,
            leanHighlight,
            wrapComp.of(wrap ? EditorView.lineWrapping : []),
            readOnlyComp.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
            placeholder ? placeholderExt(placeholder) : [],
            scrollPastEnd(),
            EditorView.contentAttributes.of({ "aria-label": "Lean source", spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
            listener,
    ];
    const createState = (text) => EditorState.create({ doc: text, extensions });
    const view = new EditorView({ state: createState(doc), parent });

    return {
        view,
        // Tabs: a fresh state for a document, and swapping states in and out of the view.
        createState,
        getState: () => view.state,
        setState(state) { view.setState(state); },
        getScroll: () => view.scrollDOM.scrollTop,
        setScroll(top) { view.scrollDOM.scrollTop = top; },
        getDoc: () => view.state.doc.toString(),
        // Replace the whole text (keeping the cursor if `keepCursor`).
        setDoc(text, { keepCursor = false } = {}) {
            if (text === view.state.doc.toString()) return;
            const head = Math.min(view.state.selection.main.head, text.length);
            view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: keepCursor ? { anchor: head } : { anchor: 0 } });
        },
        setWrap(on) {
            if ((wrapComp.get(view.state) === EditorView.lineWrapping) !== on)
                view.dispatch({ effects: wrapComp.reconfigure(on ? EditorView.lineWrapping : []) });
        },
        setReadOnly(on) {
            if (view.state.readOnly !== on)
                view.dispatch({ effects: readOnlyComp.reconfigure([EditorState.readOnly.of(on), EditorView.editable.of(!on)]) });
        },
        setDiagnostics(messages) { applyDiagnostics(view, messages); },
        setGoalLine(line) { view.dispatch({ effects: setGoalLine.of(line) }); },
        // Insert text at the cursor (replacing a selection), optionally placing the cursor `cursorOffset` into it.
        insert(text, cursorOffset = text.length) {
            if (view.state.readOnly) return;
            const { from, to } = view.state.selection.main;
            view.dispatch({ changes: { from, to, insert: text }, selection: EditorSelection.cursor(from + cursorOffset), userEvent: "input.palette" });
            view.focus();
        },
        goTo(line, col = 0) {
            const n = Math.max(1, Math.min(line, view.state.doc.lines));
            const l = view.state.doc.line(n);
            const pos = Math.min(l.from + Math.max(0, col), l.to);
            view.dispatch({ selection: EditorSelection.cursor(pos), scrollIntoView: true });
            view.focus();
        },
        // The selection in lines (1-based) with its text, and where the cursor is on screen.
        selection() {
            const { from, to, head } = view.state.selection.main;
            const a = view.state.doc.lineAt(from), b = view.state.doc.lineAt(to);
            return { from, to, fromLine: a.number, toLine: b.number, text: view.state.sliceDoc(from, to), cursorLine: view.state.doc.lineAt(head).number };
        },
        cursorCoords() { return view.coordsAtPos(view.state.selection.main.head); },
        search() { openSearchPanel(view); },
        focus() { view.focus(); },
        requestMeasure() { view.requestMeasure(); },
        destroy() { view.destroy(); },
    };
}
