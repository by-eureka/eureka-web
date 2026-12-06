// A unified diff of two texts in a CodeMirror view (the review of a suggestion, a commit in
// the history). With `decide`, every change carries Accept and Reject; the document that is
// left is what the reader wants: rejected changes are back to the original.
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { unifiedMergeView, getChunks } from "@codemirror/merge";
import { lean } from "./lean.js";
import { editorTheme, leanHighlight } from "./theme.js";

function reviewButton(kind, apply) {
    const button = document.createElement("button");
    button.type = "button";
    button.name = kind;
    button.textContent = kind === "accept" ? "Accept" : "Reject";
    button.onclick = apply;
    return button;
}

export function createDiff({ parent, before = "", after = "", decide = false, isLean = true, onChange }) {
    const view = new EditorView({
        parent,
        state: EditorState.create({
            doc: after,
            extensions: [
                lineNumbers(), editorTheme, leanHighlight, ...(isLean ? [lean()] : []), EditorView.lineWrapping,
                EditorState.readOnly.of(true), EditorView.editable.of(false),
                unifiedMergeView({ original: before, mergeControls: decide && reviewButton, highlightChanges: true, gutter: true, collapseUnchanged: { margin: 3, minSize: 6 } }),
                EditorView.updateListener.of((u) => { if (u.docChanged || u.transactions.some((t) => t.effects.length)) onChange?.(); }),
            ],
        }),
    });
    return {
        text: () => view.state.doc.toString(),
        // Changes still undecided (neither accepted nor rejected).
        pending: () => getChunks(view.state)?.chunks.length ?? 0,
        destroy: () => view.destroy(),
    };
}
