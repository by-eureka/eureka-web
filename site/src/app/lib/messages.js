// Lean messages as the tools return them: "-:L:C-L2:C2: severity: text" (or
// "-:L:C: severity: text"), one string each in lean_messages.errors/warnings/infos
// and in tool_messages ("-:3:2: info: unsolved goals at error:\n⊢ 1 = 2").
// Positions are 1-based lines and 0-based columns, and they refer to the
// `content` the tool processed, which may start with a substituted header
// (ignore_imports). `lineOffset` finds how many lines to subtract to land in
// the editor's text. Pure functions, used by the editor and the Problems list.

const HEAD = /^(?:-|<input>|[^\s:]+\.lean)?:(\d+):(\d+)(?:-(\d+):(\d+))?:\s*(error|warning|info|information)\s*:\s*/;

// Parses one message. Returns {line, col, endLine, endCol, severity, text, raw}
// with `line` null when the message has no position (messages about the whole
// request, like the header substitution note).
export function parseMessage(raw, severityHint = "info") {
    const text = String(raw ?? "");
    const m = HEAD.exec(text);
    if (!m) return { line: null, col: null, endLine: null, endCol: null, severity: severityHint, text: text.trimEnd(), raw: text };
    const line = Number(m[1]);
    const col = Number(m[2]);
    const endLine = m[3] != null ? Number(m[3]) : line;
    const endCol = m[4] != null ? Number(m[4]) : col + 1;
    let severity = m[5] === "information" ? "info" : m[5];
    return { line, col, endLine, endCol, severity, text: text.slice(m[0].length).trimEnd(), raw: text };
}

// Every message of a {errors, warnings, infos} object, flattened, in that order.
export function flatten(messages, source = "lean") {
    const out = [];
    if (!messages || typeof messages !== "object") return out;
    for (const [key, severity] of [["errors", "error"], ["warnings", "warning"], ["infos", "info"]]) {
        for (const raw of messages[key] ?? []) out.push({ ...parseMessage(raw, severity), source });
    }
    return out;
}

// Splits a text into lines the way Lean counts them.
function lines(text) {
    return String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
}

// How many lines the processed `content` has in front of the editor's text.
// With ignore_imports the engine drops the editor's import lines and prepends
// the environment's header, so the editor text minus its leading imports is a
// suffix of the returned content. Returns the number to subtract from a message
// line to get an editor line, or 0 when nothing can be inferred.
export function lineOffset(editorText, returnedContent) {
    if (typeof returnedContent !== "string" || returnedContent === editorText) return 0;
    const editor = lines(editorText);
    const returned = lines(returnedContent);
    // Skip the editor's own header: import lines and the blank lines around them.
    let skipped = 0;
    while (skipped < editor.length && (/^\s*import\b/.test(editor[skipped]) || (editor[skipped].trim() === "" && skipped < editor.length - 1))) skipped++;
    const body = editor.slice(skipped);
    if (!body.length || body.every((l) => l.trim() === "")) return 0;
    // Find the body's first non-blank line in the returned content, then check
    // the lines after it agree; take the first position that does.
    const firstIndex = body.findIndex((l) => l.trim() !== "");
    const first = body[firstIndex];
    for (let i = 0; i < returned.length; i++) {
        if (returned[i] !== first) continue;
        let ok = true;
        for (let j = firstIndex; j < body.length && i + j - firstIndex < returned.length; j++) {
            if (returned[i + j - firstIndex] !== body[j]) { ok = false; break; }
        }
        if (ok) return i - firstIndex - skipped;
    }
    return 0;
}

// Map a parsed message into editor coordinates (1-based lines), dropping it
// when it lands outside the editor's text (e.g. inside the substituted header).
export function toEditor(message, offset, lineCount) {
    if (message.line == null) return { ...message };
    const line = message.line - offset;
    const endLine = message.endLine - offset;
    if (line < 1 || line > lineCount) return { ...message, line: null, col: null, endLine: null, endCol: null, outside: true };
    return { ...message, line, endLine: Math.min(Math.max(endLine, line), lineCount) };
}

// The one-line summary of a message: its first line, with "unsolved goals at
// error:" and friends ending in "(no goals)" when nothing follows the colon.
export function summary(text) {
    const lines = String(text ?? "").split("\n");
    const first = lines[0] ?? "";
    const rest = lines.slice(1).some((l) => l.trim());
    return /:\s*$/.test(first) && !rest ? first.replace(/:\s*$/, " (no goals)") : first;
}

// The proof state for a cursor line: the entry on that line, else the nearest
// one before it (with `inferred: true`), else null.
export function stateForLine(states, line) {
    if (!Array.isArray(states) || !states.length) return null;
    let best = null;
    for (const s of states) {
        if (s.line === line) return { ...s, inferred: false };
        if (s.line < line && (!best || s.line > best.line)) best = s;
    }
    return best ? { ...best, inferred: true } : null;
}

// Split a proof state into display lines: {kind: "case"|"hyp"|"goal"|"text", text}.
export function proofStateLines(text) {
    return lines(text).filter((l, i, arr) => !(l.trim() === "" && i === arr.length - 1)).map((l) => {
        if (/^case\s/.test(l)) return { kind: "case", text: l };
        if (/^\s*⊢/.test(l)) return { kind: "goal", text: l };
        if (/^no goals/.test(l)) return { kind: "done", text: l };
        if (/^\S[^:]*\s:\s/.test(l) || /^[^\s:]+(\s[^\s:]+)*\s*:(\s|$)/.test(l)) return { kind: "hyp", text: l };
        return { kind: "text", text: l };
    });
}
