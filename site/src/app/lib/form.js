// Pure helpers for the tools page: the tool groups, the form's values and
// their conversion to and from a request body, share links and the example
// data in tools.json. Nothing here touches the DOM.

// The sidebar order. Tools the engine reports that aren't listed here end up
// in "Other", so a new tool shows up without a site change.
export const GROUPS = [
    { title: "Verify", tools: ["verify_proof", "check"] },
    { title: "Extract", tools: ["extract_decls", "extract_theorems", "extract_proof_states"] },
    { title: "Transform", tools: ["theorem2lemma", "theorem2sorry", "have2sorry", "have2lemma", "sorry2lemma", "rename", "merge", "normalize"] },
    { title: "Repair", tools: ["repair_proofs", "simplify_theorems"] },
    { title: "Disprove", tools: ["disprove"] },
];

export function groupTools(tools) {
    const seen = new Set();
    const groups = GROUPS.map((g) => ({ title: g.title, tools: g.tools.filter((t) => tools[t] && seen.add(t)) }));
    const rest = Object.keys(tools).filter((t) => !seen.has(t));
    if (rest.length) groups.push({ title: "Other", tools: rest });
    return groups.filter((g) => g.tools.length);
}

// `environment` is a dropdown of its own, not a form field.
export function formInputs(tool) {
    return (tool?.inputs ?? []).filter((i) => i.name !== "environment");
}

// The form keeps every value in the shape its control edits: strings for
// text, textarea, list (comma-separated) and dict (JSON text), a string
// array for textarea_list, a boolean for checkbox, a string for number.
export function defaultValues(tool) {
    const values = {};
    for (const input of formInputs(tool)) values[input.name] = defaultValue(input);
    return values;
}

function defaultValue(input) {
    const d = input.default;
    switch (input.type) {
        case "checkbox": return d === true;
        case "textarea_list": return Array.isArray(d) && d.length ? [...d] : ["", ""];
        case "list": return Array.isArray(d) ? d.join(", ") : "";
        case "dict": return d && typeof d === "object" ? JSON.stringify(d) : "";
        case "number": return d == null ? "" : String(d);
        default: return d == null ? "" : String(d);
    }
}

// Lists whose items are integers (`indices`) are marked in tools.json.
function listOf(input, text) {
    const items = String(text).split(",").map((s) => s.trim()).filter(Boolean);
    if (input.cli_list_type !== "int") return items;
    if (!items.every(s => /^-?\d+$/.test(s) && Number.isSafeInteger(Number(s)))) return null;
    return items.map(Number);
}

// Build the request body. Optional fields that are empty or still at their
// default are left out, so the body (and the share link and snippets made
// from it) stays short. Returns {body, problems}; problems are messages for
// the user and the body should not be sent while there are any.
export function toBody(tool, values, environment) {
    const body = {};
    const problems = [];
    for (const input of formInputs(tool)) {
        const name = input.name;
        const value = values[name];
        const required = !!input.required;
        switch (input.type) {
            case "text":
            case "textarea": {
                const text = value ?? "";
                if (text.trim() === "") {
                    if (required) problems.push(`${name} is required.`);
                } else if (input.default == null || text !== String(input.default)) body[name] = text;
                break;
            }
            case "textarea_list": {
                const items = (value ?? []).filter((s) => s.trim() !== "");
                if (!items.length) { if (required) problems.push(`${name} needs at least one document.`); }
                else body[name] = items;
                break;
            }
            case "list": {
                const items = listOf(input, value ?? "");
                if (!items) problems.push(`${name} must contain comma-separated safe integers.`);
                else if (!items.length) { if (required) problems.push(`${name} is required.`); }
                else if (!Array.isArray(input.default) || JSON.stringify(items) !== JSON.stringify(input.default)) body[name] = items;
                break;
            }
            case "dict": {
                const text = (value ?? "").trim();
                if (!text) { if (required) problems.push(`${name} is required.`); break; }
                try {
                    const parsed = JSON.parse(text);
                    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) problems.push(`${name} must be a JSON object, like {"a": 1}.`);
                    else body[name] = parsed;
                } catch {
                    problems.push(`${name} is not valid JSON.`);
                }
                break;
            }
            case "number": {
                const text = String(value ?? "").trim();
                if (!text) { if (required) problems.push(`${name} is required.`); break; }
                const n = Number(text);
                if (!Number.isFinite(n)) problems.push(`${name} must be a number.`);
                else if (input.default == null || n !== Number(input.default)) body[name] = n;
                break;
            }
            case "checkbox": {
                const on = !!value;
                if (on !== (input.default === true)) body[name] = on;
                break;
            }
            default:
                if (value != null && value !== "") body[name] = value;
        }
    }
    body.environment = environment;
    return { body, problems };
}

// The reverse: fill the form from a body (a share link or an example). Keys
// the tool doesn't have are ignored; missing keys get their defaults.
export function fromBody(tool, body) {
    const values = defaultValues(tool);
    for (const input of formInputs(tool)) {
        const v = body?.[input.name];
        if (v === undefined || v === null) continue;
        switch (input.type) {
            case "checkbox": values[input.name] = !!v; break;
            case "textarea_list": values[input.name] = Array.isArray(v) ? v.map(String) : [String(v)]; break;
            case "list": values[input.name] = Array.isArray(v) ? v.join(", ") : String(v); break;
            case "dict": values[input.name] = typeof v === "string" ? v : JSON.stringify(v); break;
            default: values[input.name] = typeof v === "string" ? v : String(v);
        }
    }
    return values;
}

// -- base64 share links ----------------------------------------------------------------------

function toBase64(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
}

function fromBase64(encoded) {
    let s = encoded.trim();
    if (/%[0-9a-f]{2}/i.test(s)) s = decodeURIComponent(s);
    s = s.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
    s += "=".repeat((4 - (s.length % 4)) % 4);
    const binary = atob(s);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
}

// `#data=<base64 json>` with {tool, environment, ...inputs}, as AXLE does.
export function encodeShare(tool, body) {
    return "#data=" + toBase64(JSON.stringify({ tool, ...body }));
}

export function decodeShare(hash) {
    const m = /[#&]data=([^&]+)/.exec(hash || "");
    if (!m) return null;
    try {
        const data = JSON.parse(fromBase64(m[1]));
        return data && typeof data === "object" ? data : null;
    } catch {
        return null;
    }
}

// The example request for a tool: `web_ui_example_data` (base64 JSON, possibly
// URL-encoded) if present, else the JSON after -d in the curl example.
export function exampleBody(tool) {
    if (tool?.web_ui_example_data) {
        try {
            const data = JSON.parse(fromBase64(tool.web_ui_example_data));
            if (data && typeof data === "object") return data;
        } catch { /* fall through to the curl example */ }
    }
    return httpExampleBody(tool);
}

// The documentation shows the HTTP request and its corresponding worker result.
export function httpExampleBody(tool) {
    const m = /-d\s+'((?:[^'\\]|\\.)*)'/s.exec(tool?.http_example || "");
    if (m) {
        try { return JSON.parse(m[1].replace(/\\'/g, "'")); } catch { /* ignore */ }
    }
    return null;
}
