// Pure helpers for projects: turning extract_decls/check responses into the
// declarations a snapshot stores, docstring extraction, status, the Markdown
// blueprint export and a small layered layout for the dependency graph.
import { flatten, responseCoordinates, parseMessage } from "./messages.js";

// The `/-- … -/` doc comment immediately before line `line` (1-based) in `source`,
// with the comment markers removed and common indentation trimmed. Blank lines
// and attributes (`@[simp]`) between the comment and the declaration are skipped.
export function docstringBefore(source, line) {
    const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
    let i = Math.min(line - 2, lines.length - 1);
    while (i >= 0 && (lines[i].trim() === "" || /^\s*@\[/.test(lines[i]) || /^\s*(private|protected|noncomputable|partial|unsafe)\s*$/.test(lines[i]))) i--;
    if (i < 0 || !/-\/\s*$/.test(lines[i])) return "";
    // Match the final closer to its opener. Ordinary and nested comments can
    // follow an older docstring, which belongs to a different declaration.
    let depth = 0;
    for (let start = i; start >= 0; start--) {
        for (const mark of [...lines[start].matchAll(/\/-|-\//g)].reverse()) {
            if (mark[0] === "-/") depth++;
            else if (--depth === 0) {
                if (!lines[start].startsWith("/--", mark.index)) return "";
                const block = lines.slice(start, i + 1).join("\n").slice(mark.index + 3);
                return cleanDocstring(block);
            }
        }
    }
    return "";
}

function cleanDocstring(text) {
    const body = text.replace(/^\s?/, "").replace(/\s*-\/\s*$/, "").split("\n");
    // The first line follows `/-- ` directly; the others share the indentation to trim.
    const rest = body.slice(1).filter((l) => l.trim());
    const indent = rest.length ? Math.min(...rest.map((l) => /^\s*/.exec(l)[0].length)) : 0;
    return [body[0], ...body.slice(1).map((l) => l.slice(indent))].join("\n").trim();
}

// The compiled worker can report the opening doc comment as the declaration's first line.
function leadingDoc(doc) {
    const declaration = doc.declaration;
    if (!declaration?.startsWith("/--")) return null;
    let depth = 0;
    for (const marker of declaration.matchAll(/\/-|-\//g)) {
        if (marker[0] === "/-") depth++;
        else if (--depth === 0) {
            const end = marker.index + 2;
            const signature = doc.signature ? declaration.indexOf(doc.signature, end) : -1;
            const lines = signature < 0 ? 0 : declaration.slice(0, signature).split("\n").length - 1;
            return { lines, text: cleanDocstring(declaration.slice(3, end)) };
        }
    }
    return null;
}

// proved | sorry | error, from the extract_decls document and the messages.
export function declarationStatus(doc) {
    const errors = doc.declaration_messages?.errors?.length ?? 0;
    if (errors > 0 || (doc.theorem_messages?.errors?.length ?? 0) > 0) return "error";
    if (doc.is_sorry) return "sorry";
    return "proved";
}

// Build the snapshot's declarations for one file from the tool responses.
// `decls` is the extract_decls response, `check` the check response (may be null).
export function declarationsFromResponses(file, source, decls, check, expanded) {
    const out = [];
    const sourceLines = String(source ?? "").split(/\r\n?|\n/);
    const documents = decls?.documents && typeof decls.documents === "object" ? decls.documents : {};
    // Lean may prepend the environment header after the local imports were expanded.
    const requestSource = expanded?.content ?? source;
    const expansionOffset = expanded?.lineOffset ?? 0;
    const offset = expansionOffset + responseCoordinates(requestSource, decls).offset;
    // Messages from check, per declaration, by line ranges.
    const checkOffset = expansionOffset + responseCoordinates(requestSource, check).offset;
    const checkMessages = check ? flatten(check.lean_messages, "lean").map((m) => ({ ...m, line: m.line == null ? null : m.line - checkOffset })) : [];
    const axiomWarnings = check ? flatten(check.tool_messages, "tool").filter((m) => /axiom/i.test(m.text)) : [];
    for (const [name, doc] of Object.entries(documents)) {
        const line = doc.line_pos != null ? doc.line_pos - offset : null;
        // Each dependency has its own analysis and must appear only under its original file.
        if (expanded?.firstBodyLine && (line == null || line < expanded.firstBodyLine)) continue;
        const comment = leadingDoc(doc);
        const startsAtDoc = comment && line != null && sourceLines[line - 1]?.trimStart().startsWith("/--");
        const signatureLine = startsAtDoc ? line + comment.lines : line;
        const endLine = doc.end_line_pos != null ? doc.end_line_pos - offset : signatureLine;
        const own = checkMessages.filter((m) => m.line != null && line != null && m.line >= line && m.line <= endLine);
        const errors = (doc.declaration_messages?.errors?.length ?? 0) + (doc.theorem_messages?.errors?.length ?? 0) || own.filter((m) => m.severity === "error").length;
        const warnings = (doc.declaration_messages?.warnings?.length ?? 0) + (doc.theorem_messages?.warnings?.length ?? 0) || own.filter((m) => m.severity === "warning").length;
        const axioms = axiomWarnings.find((m) => m.text.includes(`'${name}'`))?.text ?? null;
        out.push({
            name,
            kind: doc.kind ?? "def",
            file: file.name,
            file_id: file.id,
            line: signatureLine,
            end_line: endLine,
            signature: doc.signature ?? "",
            type: doc.type ?? "",
            declaration: doc.declaration ?? "",
            is_sorry: !!doc.is_sorry,
            docstring: comment?.text ?? (line != null ? docstringBefore(source, line) : ""),
            local_type_dependencies: doc.local_type_dependencies ?? [],
            local_value_dependencies: doc.local_value_dependencies ?? [],
            errors,
            warnings,
            messages: [
                ...(doc.declaration_messages?.errors ?? []).map((t) => ({ severity: "error", text: parseMessage(t, "error").text })),
                ...(doc.declaration_messages?.warnings ?? []).map((t) => ({ severity: "warning", text: parseMessage(t, "warning").text })),
            ].slice(0, 20),
            axioms: axioms ? "flagged" : "unknown",
            axiom_note: axioms,
            status: errors > 0 ? "error" : doc.is_sorry ? "sorry" : "proved",
            index: doc.index ?? out.length,
        });
    }
    out.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || a.index - b.index);
    return out;
}

const THEOREM_KINDS = new Set(["theorem", "lemma"]);

// Counts for a snapshot summary.
export function summarize(declarations, files, environment, taken_at = new Date().toISOString()) {
    const summary = { taken_at, environment, declarations: declarations.length, theorems: 0, proved: 0, sorries: 0, errors: 0, by_kind: {}, by_file: {} };
    for (const f of files) summary.by_file[f.name] = { declarations: 0, theorems: 0, proved: 0, sorries: 0, errors: 0 };
    for (const d of declarations) {
        const isTheorem = THEOREM_KINDS.has(d.kind);
        const bucket = summary.by_file[d.file] ?? (summary.by_file[d.file] = { declarations: 0, theorems: 0, proved: 0, sorries: 0, errors: 0 });
        bucket.declarations++;
        if (isTheorem) { summary.theorems++; bucket.theorems++; }
        if (d.status === "error") { summary.errors++; bucket.errors++; }
        else if (d.status === "sorry") { summary.sorries++; bucket.sorries++; }
        else if (isTheorem) { summary.proved++; bucket.proved++; }
        const k = summary.by_kind[d.kind] ?? (summary.by_kind[d.kind] = { total: 0, proved: 0, sorry: 0, error: 0 });
        k.total++;
        k[d.status]++;
    }
    return summary;
}

// Dependents: name -> [names that depend on it] (local value or type deps).
export function dependents(declarations) {
    const map = new Map();
    for (const d of declarations) {
        for (const dep of new Set([...(d.local_value_dependencies ?? []), ...(d.local_type_dependencies ?? [])])) {
            if (!map.has(dep)) map.set(dep, []);
            map.get(dep).push(d.name);
        }
    }
    return map;
}

// Markdown blueprint: docstring + signature + status per declaration, in file order.
export function blueprintMarkdown(project, snapshot) {
    const s = snapshot.summary ?? {};
    const lines = [`# ${project.name}`, ""];
    if (project.description) lines.push(project.description, "");
    lines.push(`_${s.declarations ?? 0} declarations · ${s.proved ?? 0} proved · ${s.sorries ?? 0} sorry · ${s.errors ?? 0} with errors · environment ${s.environment ?? project.environment ?? ""} · ${s.taken_at ?? ""}_`, "");
    const byFile = new Map();
    for (const d of snapshot.declarations ?? []) {
        if (!byFile.has(d.file)) byFile.set(d.file, []);
        byFile.get(d.file).push(d);
    }
    const mark = { proved: "✓", sorry: "⚠", error: "✗" };
    for (const [file, decls] of byFile) {
        lines.push(`## ${file}`, "");
        for (const d of decls) {
            lines.push(`### ${mark[d.status] ?? "·"} \`${d.name}\` <sub>${d.kind}${d.line ? ` · line ${d.line}` : ""}</sub>`, "");
            if (d.docstring) lines.push(d.docstring, "");
            lines.push("```lean", d.signature || d.declaration?.split("\n")[0] || "", "```", "");
            const deps = [...new Set([...(d.local_value_dependencies ?? []), ...(d.local_type_dependencies ?? [])])];
            if (deps.length) lines.push(`Depends on: ${deps.map((x) => `\`${x}\``).join(", ")}`, "");
            if (d.status === "error" && d.messages?.length) lines.push(...d.messages.slice(0, 3).map((m) => `> ${m.severity}: ${m.text.split("\n")[0]}`), "");
        }
    }
    return lines.join("\n");
}

// A layered layout for the dependency graph: nodes = declarations, edges =
// local dependencies. Layers come from the longest path from a source (a
// declaration with no local dependencies); nodes in a layer are ordered by the
// mean x of their dependencies to reduce crossings. Returns {nodes: [{name, x, y,
// layer}], edges: [{from, to}], width, height} in abstract units.
export function layoutGraph(declarations, { nodeWidth = 160, nodeHeight = 28, gapX = 24, gapY = 56 } = {}) {
    const names = new Set(declarations.map((d) => d.name));
    const deps = new Map(declarations.map((d) => [d.name, [...new Set([...(d.local_value_dependencies ?? []), ...(d.local_type_dependencies ?? [])])].filter((x) => names.has(x) && x !== d.name)]));
    const layer = new Map();
    const visiting = new Set();
    const depth = (name) => {
        if (layer.has(name)) return layer.get(name);
        if (visiting.has(name)) return -1; // A back edge does not add another layer.
        visiting.add(name);
        const d = Math.max(-1, ...deps.get(name).map(depth)) + 1;
        visiting.delete(name);
        layer.set(name, d);
        return d;
    };
    for (const d of declarations) depth(d.name);
    const layers = [];
    for (const d of declarations) {
        const l = layer.get(d.name);
        (layers[l] ??= []).push(d.name);
    }
    const pos = new Map();
    // Nodes above layer zero have dependencies. A back edge can point to a node we have yet to place.
    function dependencyCenter(name) {
        const dependencies = deps.get(name);
        return dependencies.reduce((total, dep) => total + (pos.get(dep)?.x ?? 0), 0) / dependencies.length;
    }
    layers.forEach((row, li) => {
        if (li > 0) {
            row.sort((a, b) => dependencyCenter(a) - dependencyCenter(b) || a.localeCompare(b));
        } else row.sort((a, b) => a.localeCompare(b));
        row.forEach((name, i) => pos.set(name, { x: i * (nodeWidth + gapX), y: li * (nodeHeight + gapY), layer: li }));
    });
    const widest = Math.max(1, ...layers.map((r) => r.length));
    const width = widest * (nodeWidth + gapX) - gapX;
    // centre each layer
    layers.forEach((row) => {
        const rowWidth = row.length * (nodeWidth + gapX) - gapX;
        const shift = (width - rowWidth) / 2;
        for (const name of row) pos.get(name).x += shift;
    });
    const nodes = declarations.map((d) => ({ name: d.name, status: d.status, kind: d.kind, ...pos.get(d.name) }));
    const edges = [];
    for (const [to, from] of deps) for (const f of from) edges.push({ from: f, to });
    return { nodes, edges, width: Math.max(width, nodeWidth), height: Math.max(0, layers.length * (nodeHeight + gapY) - gapY), nodeWidth, nodeHeight };
}

// What changed between two snapshots: declarations newly proved, newly broken, added, removed.
export function diffSnapshots(older, newer) {
    const a = new Map((older?.declarations ?? []).map((d) => [`${d.file}::${d.name}`, d]));
    const b = new Map((newer?.declarations ?? []).map((d) => [`${d.file}::${d.name}`, d]));
    const out = { proved: [], broken: [], added: [], removed: [], sorried: [] };
    for (const [key, d] of b) {
        const prev = a.get(key);
        if (!prev) { out.added.push(d); continue; }
        if (prev.status !== "proved" && d.status === "proved") out.proved.push(d);
        else if (prev.status !== "error" && d.status === "error") out.broken.push(d);
        else if (prev.status === "proved" && d.status === "sorry") out.sorried.push(d);
    }
    for (const [key, d] of a) if (!b.has(key)) out.removed.push(d);
    return out;
}
