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
    return { imports, body: lines.slice(i).join("\n") };
}

// `modules`: Map of module name -> text for the project's Lean files. Returns the text to
// send, and the local modules it inlined (empty when the file imports none).
export function flattenImports(text, modules) {
    const own = split(text);
    if (!modules?.size || !own.imports.some((m) => modules.has(m))) return { content: text, inlined: [] };
    const external = [];
    const order = [];
    const seen = new Set();
    const visit = (name) => {
        if (seen.has(name)) return;
        seen.add(name);
        const part = split(modules.get(name));
        for (const m of part.imports) { if (modules.has(m)) visit(m); else if (!external.includes(m)) external.push(m); }
        order.push([name, part.body]);
    };
    for (const m of own.imports) { if (modules.has(m)) visit(m); else if (!external.includes(m)) external.push(m); }
    const head = external.map((m) => `import ${m}`).join("\n");
    const deps = order.map(([name, body]) => `-- ── ${name} (from the project) ──\n${body.trim()}\n`).join("\n");
    return { content: `${head}\n\n${deps}\n${own.body}`, inlined: order.map(([name]) => name) };
}
