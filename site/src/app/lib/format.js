// Formatting helpers shared by the pages. Pure.

export function ms(n) {
    if (n == null || !Number.isFinite(Number(n))) return "";
    n = Number(n);
    if (n >= 60000) return `${(n / 60000).toFixed(1)} min`;
    return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)} s` : `${Math.round(n)} ms`;
}

export function when(iso, { time = true } = {}) {
    if (!iso) return "never";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString(undefined, time ? { dateStyle: "medium", timeStyle: "short" } : { dateStyle: "medium" });
}

export function timeOnly(iso) {
    const d = new Date(iso);
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

// "3 min ago", "yesterday", "12 Mar". `now` is injectable for tests.
export function ago(iso, now = Date.now()) {
    if (!iso) return "never";
    const t = new Date(iso).getTime();
    if (Number.isNaN(t)) return String(iso);
    const s = Math.round((now - t) / 1000);
    if (s < 5) return "just now";
    if (s < 60) return `${s} s ago`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} h ago`;
    const d = Math.round(h / 24);
    if (d === 1) return "yesterday";
    if (d < 14) return `${d} days ago`;
    return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: d > 300 ? "numeric" : undefined });
}

export function bytes(n) {
    if (n == null) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

// UTF-8 length of a string, for sizes.
export function byteLength(text) {
    return new TextEncoder().encode(text ?? "").length;
}

export function plural(n, word, pluralWord = word + "s") {
    return `${n} ${n === 1 ? word : pluralWord}`;
}

export function percent(part, total) {
    if (!total) return 0;
    return Math.round((100 * part) / total);
}

// The first line of a Lean text that declares something, for summaries.
export function headline(text, max = 90) {
    const line = String(text ?? "").split("\n").find((l) => /^\s*(theorem|lemma|def|example|abbrev|instance|structure|class|inductive)\b/.test(l)) ?? String(text ?? "").split("\n").find((l) => l.trim()) ?? "";
    const t = line.trim();
    return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

// Theorem names declared in a Lean text, in order (for completion and summaries).
export function declaredNames(text) {
    const names = [];
    const re = /^\s*(?:@\[[^\]]*\]\s*)?(?:private\s+|protected\s+|noncomputable\s+|partial\s+|unsafe\s+|nonrec\s+)*(theorem|lemma|def|abbrev|instance|structure|class|inductive|axiom|opaque|example)\s+([^\s:({\[]+)/gmu;
    let m;
    while ((m = re.exec(text ?? ""))) if (m[1] !== "example") names.push({ kind: m[1], name: m[2] });
    return names;
}

// Short sha-256 hex for a text (statement fingerprints). Whitespace-normalised.
export async function fingerprint(text, length = 10) {
    const normalised = String(text ?? "").replace(/\s+/g, " ").trim();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalised));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, length);
}

export function download(filename, text, type = "text/plain") {
    const blob = new Blob([text], { type: `${type};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

// Rows -> CSV with a header. Values are stringified and quoted.
export function toCSV(rows, columns) {
    const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    return [columns.map(q).join(","), ...rows.map((r) => columns.map((c) => q(typeof r[c] === "object" && r[c] !== null ? JSON.stringify(r[c]) : r[c])).join(","))].join("\n");
}

// Outcome of a run row (engine_runs) or a result: {label, tone, glyph}.
export function outcome(row) {
    const status = row?.status;
    if (status === "user_error") return { label: "user error", tone: "amber", glyph: "!" };
    if (status === "internal_error") return { label: "internal error", tone: "rose", glyph: "✗" };
    if (status === "error") {
        const type = row.error_type;
        return { label: type === "LeanTimeout" ? "timeout" : type === "LeanResourceExceeded" ? "out of resources" : "error", tone: "rose", glyph: "✗" };
    }
    if (row?.okay === true) return { label: "okay", tone: "emerald", glyph: "✓" };
    if (row?.okay === false) return { label: "not okay", tone: "rose", glyph: "✗" };
    return { label: "done", tone: "zinc", glyph: "·" };
}
