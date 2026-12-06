// How sure can one be of what Eureka handed back? Three states that must never look alike.
import { workflowOf } from "../../lib/lean.js";

export const TRUST = {
    checked: { label: "Checked by Lean's kernel", tone: "emerald", text: "Lean's kernel accepted this against your statements, with no new axioms and no sorry in the named theorems." },
    uncertified: { label: "Not certified", tone: "amber", text: "Nothing certifies that these statements say what you meant. Read them before you rely on them." },
    unfinished: { label: "Unfinished", tone: "rose", text: "The run ended before a result could be verified. This is how far it got." },
    report: { label: "Report only", tone: "sky", text: "The agent's findings. No file was changed." },
};
export function trustOf(request) {
    if (!request?.result_commit && request?.report) return TRUST.report;
    if (request?.verified) return TRUST.checked;
    const group = workflowOf(request).group;
    if (group === "Formalize" || group === "Understand") return TRUST.uncertified;
    return TRUST.unfinished;
}

// Mask comments and string literals without changing Lean source columns.
function commandLines(lines) {
    let depth = 0, quoted = false;
    const commentToken = /\/-|-\//g, stringToken = /\\.|"/g, codeToken = /--|\/-|(?<![\p{L}\p{M}\p{N}_'!?])'(?:\\.|[^'\\])'|"/gu;
    return lines.map(raw => {
        let text = "", pos = 0;
        while (pos < raw.length) {
            const pattern = depth ? commentToken : quoted ? stringToken : codeToken;
            pattern.lastIndex = pos;
            const match = pattern.exec(raw);
            const start = match?.index ?? raw.length;
            const mark = match?.[0];
            const end = match ? pattern.lastIndex : raw.length;
            if (depth || quoted) {
                text += " ".repeat(end - pos);
                if (depth && mark === "/-") depth++;
                else if (depth && mark === "-/") depth--;
                else if (quoted && mark === '"') quoted = false;
            } else {
                text += raw.slice(pos, start);
                if (mark === "--") break;
                text += " ".repeat(end - start);
                if (mark === "/-") depth++;
                if (mark === '"') quoted = true;
            }
            pos = end;
        }
        return text;
    });
}

// Keep namespace and section boundaries for both source links and the Ask cursor.
function* declarationLines(lines) {
    const scopes = [];
    const start = /^(?:@\[[^\]]*\]\s*|(?:private|protected|noncomputable|partial|unsafe|nonrec)\s+)*(theorem|lemma|def|abbrev|structure|inductive|class|instance|axiom|opaque|example)\b(?:\s+([^\s:({\[]+))?/u;
    for (const [index, raw] of lines.entries()) {
        const text = raw.trim();
        const boundary = /^(?:noncomputable\s+)?(section|namespace|end)(?:\s+(\S+))?$/.exec(text);
        if (boundary) {
            const [, kind, name] = boundary;
            if (kind === "end") {
                if (!name || name === scopes.at(-1)?.name) scopes.pop();
            } else scopes.push({ kind, name });
            yield { line: index + 1 };
            continue;
        }
        const match = start.exec(text);
        if (!match) continue;
        const [, kind, local] = match;
        const prefix = scopes.filter(scope => scope.kind === "namespace").map(scope => scope.name);
        const name = local && kind !== "example" ? [...prefix, local].join(".") : null;
        yield { kind, name, line: index + 1 };
    }
}

export function declarations(text) {
    const out = new Map();
    const lines = (text ?? "").split("\n");
    const code = commandLines(lines);
    for (const { name, line } of declarationLines(code)) {
        if (!name) continue;
        let header = "";
        for (let i = line - 1; i < Math.min(lines.length, line + 39); i++) {
            const cut = code[i].indexOf(":=");
            header += " " + (cut >= 0 ? lines[i].slice(0, cut) : lines[i]);
            if (cut >= 0 || /\bwhere\s*$/.test(code[i])) break;
        }
        out.set(name, { header: header.replace(/\s+/g, " ").trim(), line });
    }
    return out;
}
export function statements(text) {
    return new Map([...declarations(text)].map(([name, d]) => [name, d.header]));
}
// Only files the reader kept can contribute new declarations to the source passage.
export function passageLinks(projectId, request, changes) {
    const source = request.scope?.source;
    if (!source?.path) return [];
    const fields = { project_id: projectId, request_id: request.id, source_path: source.path,
        start_offset: source.start ?? 0, end_offset: source.end ?? 0,
        quote: Array.from(source.quote ?? "").slice(0, 4000).join(""), label: source.label ?? "" };
    const links = [];
    for (const { path, before, after } of changes) {
        if (!path.endsWith(".lean") || after == null) continue;
        const previous = declarations(before);
        for (const name of declarations(after).keys()) {
            if (!previous.has(name)) links.push({ ...fields, decl: name, path });
        }
    }
    return links;
}

// Names whose statement differs between two versions of a file (changed or removed).
export function changedStatements(before, after) {
    const a = statements(before), b = statements(after);
    return [...a].filter(([name, header]) => b.get(name) !== header).map(([name]) => name);
}
// The declaration a line (1-based) is in.
export function declarationAt(text, line) {
    let found = null;
    const lines = (text ?? "").split("\n").slice(0, Math.max(0, line));
    for (const entry of declarationLines(commandLines(lines))) {
        found = entry.name && (entry.kind === "theorem" || entry.kind === "lemma") ? { name: entry.name, line: entry.line } : null;
    }
    return found;
}
