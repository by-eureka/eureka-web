// cURL, Python and CLI snippets for the current request. Keys are never real:
// the snippets carry a placeholder (or the prefix of one of the user's keys,
// which is not the key either) that the reader replaces.

export const KEY_PLACEHOLDER = "ek_••••••••••••••••••••••••••••••••••••••••";

function shellQuote(text) {
    return "'" + text.replace(/'/g, "'\\''") + "'";
}

export function curlSnippet(origin, tool, body, key = null) {
    const json = JSON.stringify(body, null, 2);
    return [
        `curl -s -X POST ${origin}/api/v1/${tool} \\`,
        `    -H 'Authorization: Bearer ${key || KEY_PLACEHOLDER}' \\`,
        `    -H 'Content-Type: application/json' \\`,
        `    -d ${shellQuote(json)}`,
    ].join("\n");
}

// JSON value → Python literal, indented like black would.
export function toPython(value, indent = "") {
    if (value === null) return "None";
    if (value === true) return "True";
    if (value === false) return "False";
    if (typeof value === "number") return String(value);
    if (typeof value === "string") return pyString(value);
    const inner = indent + "    ";
    if (Array.isArray(value)) {
        if (!value.length) return "[]";
        return "[\n" + value.map((v) => inner + toPython(v, inner) + ",").join("\n") + "\n" + indent + "]";
    }
    const keys = Object.keys(value);
    if (!keys.length) return "{}";
    return "{\n" + keys.map((k) => `${inner}${pyString(k)}: ${toPython(value[k], inner)},`).join("\n") + "\n" + indent + "}";
}

function pyString(text) {
    // JSON string escapes are valid in Python; only the quote style differs.
    return JSON.stringify(text);
}

export function pythonSnippet(origin, tool, body, key = null) {
    const args = Object.entries(body).map(([k, v]) => `            ${k}=${toPython(v, "            ")},`).join("\n");
    return [
        `import asyncio`,
        `from axle import AxleClient  # pip install axiom-axle`,
        ``,
        `# Or set AXLE_API_URL and AXLE_API_KEY and call AxleClient() with no arguments.`,
        `async def main():`,
        `    async with AxleClient(url=${JSON.stringify(origin)}, api_key="${key || KEY_PLACEHOLDER}") as client:`,
        `        result = await client.${tool}(`,
        args,
        `        )`,
        `        print(result)`,
        ``,
        `asyncio.run(main())`,
    ].join("\n");
}

// The axle CLI: content goes to a file, the other arguments become flags.
export function cliSnippet(origin, tool, body, key = null) {
    const lines = [`export AXLE_API_URL=${origin}`, `export AXLE_API_KEY=${key || KEY_PLACEHOLDER}  # optional`, ``];
    const files = [];
    const flags = [];
    const command = tool.replace(/_/g, "-");
    for (const [k, v] of Object.entries(body)) {
        if (k === "content") { lines.push(`cat > file.lean <<'LEAN'`, String(v), `LEAN`); files.push("file.lean"); continue; }
        if (k === "formal_statement") { lines.push(`cat > statement.lean <<'LEAN'`, String(v), `LEAN`); files.unshift("statement.lean"); continue; }
        if (k === "documents" && Array.isArray(v)) {
            v.forEach((doc, i) => { lines.push(`cat > part${i + 1}.lean <<'LEAN'`, String(doc), `LEAN`); files.push(`part${i + 1}.lean`); });
            continue;
        }
        const flag = `--${k.replace(/_/g, "-")}`;
        if (typeof v === "boolean") flags.push(v ? flag : `--no-${k.replace(/_/g, "-")}`);
        else if (Array.isArray(v)) flags.push(`${flag} ${shellQuote(v.join(","))}`);
        else if (v && typeof v === "object") flags.push(`${flag} ${shellQuote(JSON.stringify(v))}`);
        else flags.push(`${flag} ${shellQuote(String(v))}`);
    }
    lines.push(``, `axle ${command} ${[...files, ...flags].join(" ")}`);
    return lines.join("\n");
}
