// A project file checked on its own does not see the project's other modules: the engine
// checks one text at a time. Until it builds whole projects, a file's imports of other
// project modules are inlined before the request: the external imports of everything
// first, then each local dependency's body in dependency order, then the file's own body.
// The body's lines stay as they are, so messages map back to the editor (lib/messages.js
// finds the body in the returned content).
const IMPORT = /^\s*(?:public\s+|private\s+)?import\s+(?:all\s+)?([^\s]+)\s*$/;
export const moduleOfPath = (path) => path.replace(/\.lean$/, "").replaceAll("/", ".");

function split(text) {
    const lines = text.split("\n");
    const imports = [];
    let i = 0;
    for (; i < lines.length; i++) {
        const m = IMPORT.exec(lines[i]);
        if (m) imports.push(m[1]);
        else if (lines[i].trim() !== "" && !/^\s*--/.test(lines[i]) && !/^\s*module\s*$/.test(lines[i])) break;
    }
    return { imports, body: lines.slice(i).join("\n"), firstBodyLine: i + 1 };
}

// Keep the file's own body intact so Lean diagnostics still point into the editor.
// On a cycle, keep the source and return the import path for the Problems panel.
export function flattenImports(text, modules, ownModule) {
    const own = split(text);
    if (!own.imports.some(name => modules?.has(name))) return { content: text, inlined: [] };
    const external = new Set();
    const order = [];
    const complete = new Set();
    const path = ownModule ? [ownModule] : [];

    function visit(imports) {
        for (const name of imports) {
            if (!modules.has(name)) {
                external.add(name);
                continue;
            }
            if (complete.has(name)) continue;
            const start = path.indexOf(name);
            if (start !== -1) return `Circular project import: ${[...path.slice(start), name].join(" → ")}.`;
            const part = split(modules.get(name));
            path.push(name);
            const problem = visit(part.imports);
            if (problem) return problem;
            path.pop();
            complete.add(name);
            order.push([name, part.body]);
        }
    }

    const problem = visit(own.imports);
    if (problem) return { content: text, inlined: [], problem };
    const head = [...external].map((m) => `import ${m}`).join("\n");
    const deps = order.map(([name, body]) => `-- ── ${name} (from the project) ──\n${body.trim()}\n`).join("\n");
    const prefix = `${head}\n\n${deps}\n`;
    return {
        content: prefix + own.body, inlined: order.map(([name]) => name),
        firstBodyLine: own.firstBodyLine, lineOffset: prefix.split("\n").length - own.firstBodyLine,
    };
}
