// Lean messages as CodeMirror diagnostics: gutter markers, squiggles and the
// hover tooltip come from @codemirror/lint; this module only converts
// positions. Messages are already parsed and mapped to editor lines (see
// lib/messages.js); here they become {from, to} offsets in the document.
import { setDiagnostics, lintGutter } from "@codemirror/lint";

// Lean counts Unicode characters while CodeMirror indexes UTF-16 code units.
export function offsetAtColumn(line, column) {
    let remaining = Math.max(0, column);
    let offset = line.from;
    for (const character of line.text) {
        if (remaining === 0) break;
        offset += character.length;
        remaining--;
    }
    return offset;
}

// messages: [{line, col, endLine, endCol, severity, text}] in editor coordinates
// (1-based lines, 0-based columns). Messages without a line are skipped.
export function toDiagnostics(doc, messages) {
    const out = [];
    for (const m of messages) {
        if (m.line == null || m.line < 1 || m.line > doc.lines) continue;
        const line = doc.line(m.line);
        const column = Math.max(0, m.col ?? 0);
        const from = offsetAtColumn(line, column);
        let to = from;
        if (m.endLine != null && m.endLine >= m.line && m.endLine <= doc.lines) {
            const endLine = doc.line(m.endLine);
            to = offsetAtColumn(endLine, m.endCol ?? 0);
        }
        if (to <= from) to = offsetAtColumn(line, column + 1);
        out.push({
            from,
            to: Math.max(from, to),
            severity: m.severity === "error" ? "error" : m.severity === "warning" ? "warning" : "info",
            message: m.text,
            source: m.source === "tool" ? "tool" : "lean",
        });
    }
    return out;
}

export function applyDiagnostics(view, messages) {
    view.dispatch(setDiagnostics(view.state, toDiagnostics(view.state.doc, messages)));
}

export { lintGutter };
