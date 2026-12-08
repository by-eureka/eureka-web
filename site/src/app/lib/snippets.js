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
        `curl --fail-with-body -sS -X POST ${shellQuote(origin + "/api/v1/" + tool)} \\`,
        `    -H ${shellQuote("Authorization: Bearer " + (key || KEY_PLACEHOLDER))} \\`,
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
    // The typed verify_proof method drops the Eureka-specific comparator result.
    const call = Object.hasOwn(body, "use_comparator")
        ? [`        result = await client.run_one(${pyString(tool)}, ${toPython(body, "        ")})`]
        : [`        result = await client.${tool}(`,
            ...Object.entries(body).map(([k, v]) => `            ${k}=${toPython(v, "            ")},`),
            "        )"];
    return [
        `import asyncio`,
        `from axle import AxleClient  # pip install axiom-axle`,
        ``,
        `# Or set AXLE_API_URL and AXLE_API_KEY and call AxleClient() with no arguments.`,
        `async def main():`,
        `    async with AxleClient(url=${pyString(origin)}, api_key=${pyString(key || KEY_PLACEHOLDER)}) as client:`,
        ...call,
        `        print(result)`,
        ``,
        `asyncio.run(main())`,
    ].join("\n");
}

// The CLI reads one document from stdin. Multi-file commands need separate paths.
export function cliSnippet(origin, tool, body, key = null) {
    if (Object.hasOwn(body, "use_comparator")) {
        return "# The axle CLI has no comparator flag. Use curl for this request.\n" + curlSnippet(origin, tool, body, key);
    }
    const { content, formal_statement, documents, ...options } = body;
    const flags = [];
    for (const [name, value] of Object.entries(options)) {
        const flag = name.replace(/_/g, "-");
        if (typeof value === "boolean") flags.push(value ? `--${flag}` : `--no-${flag}`);
        else {
            const argument = Array.isArray(value) ? value.join(",")
                : typeof value === "object" ? JSON.stringify(value) : String(value);
            const separator = argument.startsWith("-") ? "=" : " ";
            flags.push(`--${flag}${separator}${shellQuote(argument)}`);
        }
    }
    const command = `axle ${tool.replace(/_/g, "-")}`;
    const lines = [`export AXLE_API_URL=${shellQuote(origin)}`, `export AXLE_API_KEY=${shellQuote(key || KEY_PLACEHOLDER)}`, ""];
    if (documents || formal_statement !== undefined) {
        const inputs = documents
            ? documents.map((doc, i) => [`part${i + 1}.lean`, doc])
            : [["statement.lean", formal_statement], ["file.lean", content ?? ""]];
        const paths = inputs.map(([name]) => `"$inputs/${name}"`);
        lines.push("(", "    set -e", "    inputs=$(mktemp -d)",
            `    trap 'rm -f ${paths.join(" ")}; rmdir "$inputs"' 0`);
        inputs.forEach(([, source], i) => lines.push(`    printf '%s' ${shellQuote(source)} > ${paths[i]}`));
        lines.push(`    ${[command, ...paths, ...flags].join(" ")}`, ")");
    } else {
        lines.push(`printf '%s' ${shellQuote(content ?? "")} | ${[command, "-", ...flags].join(" ")}`);
    }
    return lines.join("\n");
}
