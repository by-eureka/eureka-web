// A small markdown renderer for the help text in tools.json and the engine's
// documentation pages: paragraphs, headings (with ids), bullet and numbered
// lists, block quotes, fenced code, tables, inline code, bold, italics, links,
// and mkdocs' `??? "title"` collapsible blocks and `!!! note "title"`
// admonitions (bodies indented four spaces). Everything is HTML-escaped first;
// the input is our own documentation, but there is no reason to trust it with
// markup.
//
// Options: `headingOffset` adds to heading levels (2 keeps tooltips below the
// page's own headings; 0 for a full page); `resolveLink(href)` returns the href
// an in-document link (`foo.md`, `../tools/check.md#okay`) should point at, or
// null to render the label as plain text (the default).

export function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// Inline spans inside one block. Links are found first so their labels may
// hold code spans; code spans come before bold and italics so nothing inside
// them is touched.
function inline(text, options) {
    const link = /\[([^\]]+)\]\(([^)\s]+)\)/g;
    let out = "";
    let last = 0;
    let m;
    while ((m = link.exec(text))) {
        out += codeSpans(text.slice(last, m.index));
        const label = codeSpans(m[1]);
        const target = m[2];
        if (/^(https?:\/\/|mailto:)/.test(target)) {
            out += `<a href="${escapeHtml(target)}" target="_blank" rel="noreferrer">${label}</a>`;
        } else if (target.startsWith("#")) {
            out += `<a href="${escapeHtml(target)}">${label}</a>`;
        } else {
            const resolved = options.resolveLink?.(target);
            out += resolved ? `<a href="${escapeHtml(resolved)}">${label}</a>` : label;
        }
        last = link.lastIndex;
    }
    return out + codeSpans(text.slice(last));
}

function codeSpans(text) {
    const parts = text.split(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/);
    // split with two capture groups yields [text, ticks, code, text, ticks, code, ...]
    let out = "";
    for (let i = 0; i < parts.length; i += 3) {
        out += spans(parts[i]);
        if (i + 2 < parts.length) out += `<code>${escapeHtml(parts[i + 2].trim())}</code>`;
    }
    return out;
}

function spans(text) {
    let html = escapeHtml(text);
    html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    html = html.replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>");
    return html;
}

// "Output Fields" -> "output-fields", like mkdocs.
export function slugify(text) {
    return String(text).toLowerCase().replace(/<[^>]+>/g, "").replace(/`/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/[\s_]+/g, "-");
}

const BLOCK_START = /^\s*(```|[-*]\s|\d+\.\s|>|#{1,6}\s|\|)/;
const ADMONITION = /^(\?\?\?|!!!)\+?\s*(\w+)?\s*"(.*)"\s*$/;

export function renderMarkdown(source, options = {}) {
    const opts = { headingOffset: 2, resolveLink: null, ...options };
    if (!source) return "";
    const lines = String(source).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) { i++; continue; }

        // ``` fenced code
        const fence = line.match(/^\s*```(\w*)/);
        if (fence) {
            const code = [];
            i++;
            while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
            i++; // closing fence
            const lang = fence[1] ? ` data-lang="${escapeHtml(fence[1])}"` : "";
            const block = `<pre${lang}><code>${escapeHtml(code.join("\n"))}</code></pre>`;
            if (opts.copyable) {
                const name = { bash: "Shell", sh: "Shell", lean: "Lean", python: "Python", json: "JSON" }[fence[1]] ?? fence[1];
                out.push(`<div class="doc-code"><div class="doc-code-bar"><span>${escapeHtml(name || "Code")}</span><button type="button" data-doc-copy aria-live="polite">Copy</button></div>${block}</div>`);
            } else {
                out.push(block);
            }
            continue;
        }

        // ??? "title" collapsible / !!! note "title" admonition, body indented 4 spaces
        const adm = line.match(ADMONITION);
        if (adm) {
            const kind = adm[1];
            const type = (adm[2] || "note").toLowerCase();
            const title = adm[3];
            i++;
            const body = [];
            while (i < lines.length && (/^ {4}/.test(lines[i]) || /^\t/.test(lines[i]) || !lines[i].trim())) {
                body.push(lines[i].replace(/^( {4}|\t)/, ""));
                i++;
            }
            while (body.length && !body[body.length - 1].trim()) body.pop();
            const inner = renderMarkdown(body.join("\n"), opts);
            if (kind === "!!!") {
                out.push(`<aside class="admonition admonition-${escapeHtml(type)}"><p class="admonition-title">${inline(title, opts)}</p>${inner}</aside>`);
            } else {
                out.push(`<details class="collapsible"><summary>${inline(title, opts)}</summary><div>${inner}</div></details>`);
            }
            continue;
        }

        const heading = line.match(/^(#{1,6})\s+(.*)$/);
        if (heading) {
            const level = Math.min(6, heading[1].length + opts.headingOffset);
            const id = slugify(heading[2]);
            out.push(`<h${level} id="${escapeHtml(id)}">${inline(heading[2], opts)}</h${level}>`);
            i++;
            continue;
        }

        // | table | with a separator row
        if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
            const cells = (row) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
            const header = cells(line);
            i += 2;
            const rows = [];
            while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]));
            out.push(
                `<table><thead><tr>${header.map((c) => `<th>${inline(c, opts)}</th>`).join("")}</tr></thead><tbody>` +
                rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c, opts)}</td>`).join("")}</tr>`).join("") +
                `</tbody></table>`,
            );
            continue;
        }

        if (/^\s*[-*]\s+/.test(line)) {
            const items = [];
            while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
                let item = lines[i].replace(/^\s*[-*]\s+/, "");
                i++;
                // continuation lines indented under the bullet
                while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*[-*]\s+/.test(lines[i])) item += " " + lines[i++].trim();
                items.push(`<li>${inline(item, opts)}</li>`);
            }
            out.push(`<ul>${items.join("")}</ul>`);
            continue;
        }

        if (/^\s*\d+\.\s+/.test(line)) {
            const items = [];
            while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
                let item = lines[i].replace(/^\s*\d+\.\s+/, "");
                i++;
                while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*\d+\.\s+/.test(lines[i])) item += " " + lines[i++].trim();
                items.push(`<li>${inline(item, opts)}</li>`);
            }
            out.push(`<ol>${items.join("")}</ol>`);
            continue;
        }

        if (/^\s*>/.test(line)) {
            const quote = [];
            while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ""));
            out.push(`<blockquote>${inline(quote.join(" "), opts)}</blockquote>`);
            continue;
        }

        // paragraph: until a blank line or the start of another block
        const para = [];
        while (i < lines.length && lines[i].trim() && !BLOCK_START.test(lines[i]) && !ADMONITION.test(lines[i])) para.push(lines[i++].trim());
        if (!para.length) para.push(lines[i++].trim()); // a block marker we don't handle: show it as text
        out.push(`<p>${inline(para.join(" "), opts)}</p>`);
    }
    return out.join("\n");
}

// Headings of a page, for a table of contents: [{level, text, id}].
export function outline(source) {
    const out = [];
    let inFence = false;
    for (const [lineNumber, line] of String(source ?? "").split("\n").entries()) {
        if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
        if (inFence) continue;
        const m = line.match(/^(#{1,6})\s+(.*)$/);
        if (m) out.push({ level: m[1].length, text: m[2].replace(/`/g, ""), id: slugify(m[2]), lineNumber });
    }
    return out;
}

// Resolve a relative doc link against the current page's slug:
// ("setup/quickstart", "configuration.md#authentication") -> "setup/configuration#authentication".
export function resolveDocLink(currentSlug, target) {
    const [pathPart, anchor] = target.split("#");
    const path = pathPart.replace(/\.md$/, "");
    if (!path) return anchor ? `#${anchor}` : null;
    const dir = currentSlug.includes("/") ? currentSlug.slice(0, currentSlug.lastIndexOf("/")).split("/") : [];
    const parts = path.startsWith("/") ? [] : [...dir];
    for (const seg of path.replace(/^\//, "").split("/")) {
        if (seg === "..") parts.pop();
        else if (seg !== "." && seg !== "") parts.push(seg);
    }
    return parts.join("/") + (anchor ? `#${anchor}` : "");
}
