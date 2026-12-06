// A paper's TeX (or plain notes) as readable blocks: paragraphs, headings and theorem-like
// statements, with the mathematics typeset. Each block keeps its place in the source text,
// so a selection on the page maps back to the exact TeX that the agent is given.
import katex from "katex";

const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const THEOREMS = /\\begin\{(theorem|thm|lemma|lem|proposition|prop|corollary|cor|definition|defn|conjecture|claim|remark|example)\*?\}(\[[^\]]*\])?/i;
const NAMES = { thm: "Theorem", lem: "Lemma", prop: "Proposition", cor: "Corollary", defn: "Definition" };

function math(tex, display) {
    try { return katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: "ignore", output: "html" }); }
    catch { return `<code>${escape(tex)}</code>`; }
}

// Inline TeX to HTML: mathematics typeset, the commonest text commands honoured, the rest left readable.
export function inline(text) {
    const parts = [];
    const pattern = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\begin\{(equation|align|gather|multline|eqnarray)(\*?)\}([\s\S]+?)\\end\{\3\4\}|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)/g;
    let last = 0, m;
    while ((m = pattern.exec(text))) {
        parts.push(prose(text.slice(last, m.index)));
        if (m[1] != null || m[2] != null) parts.push(math(m[1] ?? m[2], true));
        else if (m[5] != null) parts.push(math(/align|eqnarray/.test(m[3]) ? `\\begin{aligned}${m[5]}\\end{aligned}` : m[5], true));
        else parts.push(math(m[6] ?? m[7], false));
        last = pattern.lastIndex;
    }
    parts.push(prose(text.slice(last)));
    return parts.join("");
}
function prose(text) {
    return escape(text)
        .replace(/\\(?:emph|textit|textsl)\{([^{}]*)\}/g, "<em>$1</em>")
        .replace(/\\(?:textbf|mathbf)\{([^{}]*)\}/g, "<strong>$1</strong>")
        .replace(/\\(?:texttt)\{([^{}]*)\}/g, "<code>$1</code>")
        .replace(/\\label\{[^{}]*\}/g, "")
        .replace(/\\(?:cite[tp]?|citep|citet)(?:\[[^\]]*\])?\{([^{}]*)\}/g, '<span class="tex-ref">[$1]</span>')
        .replace(/\\(?:eq)?ref\{([^{}]*)\}/g, '<span class="tex-ref">($1)</span>')
        .replace(/\\(?:begin|end)\{(?:proof|itemize|enumerate|abstract|document|center)\}/g, "")
        .replace(/\\item\b/g, "• ")
        .replace(/\\(?:noindent|medskip|bigskip|smallskip|par|maketitle|newpage|clearpage)\b/g, "")
        .replace(/~/g, " ").replace(/\\\\/g, "<br>").replace(/``|''/g, '"');
}

// [{start, end, kind: heading | statement | text, level, label, html}] for a source text.
export function blocks(text) {
    const out = [];
    const body = text.indexOf("\\begin{document}");
    let at = body >= 0 ? body + "\\begin{document}".length : 0;
    if (body >= 0) {
        const closing = /^[ \t]*\\end\{document\}/gm;
        closing.lastIndex = at;
        const end = closing.exec(text);
        if (end) text = text.slice(0, end.index);
    }
    const pattern = /\r?\n[ \t]*\r?\n/g;
    pattern.lastIndex = at;
    const pieces = [];
    let m;
    while ((m = pattern.exec(text))) { pieces.push([at, m.index]); at = pattern.lastIndex; }
    pieces.push([at, text.length]);
    // A theorem-like environment stays one block even with blank lines inside.
    const merged = [];
    for (const [s, e] of pieces) {
        const prev = merged[merged.length - 1];
        if (prev && unclosed(text.slice(prev[0], prev[1]))) prev[1] = e; else merged.push([s, e]);
    }
    for (const [from, to] of merged) {
        const piece = text.slice(from, to);
        const raw = piece.trim();
        const start = from + piece.length - piece.trimStart().length;
        const end = start + raw.length;
        if (!raw || /^\s*\\(documentclass|usepackage|newcommand|renewcommand|newtheorem|bibliography|bibliographystyle|title|author|date|address|email|thanks|def)\b/.test(raw) || /^\s*%/.test(raw) && raw.split("\n").every((l) => /^\s*(%|$)/.test(l))) continue;
        const heading = /^\s*\\(section|subsection|subsubsection|paragraph|chapter)\*?\{([^{}]*)\}/.exec(raw) ?? /^\s*(#{1,4})\s+(.+)$/m.exec(raw.split("\n").length === 1 ? raw : "");
        if (heading) {
            const level = heading[1].startsWith("#") ? heading[1].length : { chapter: 1, section: 1, subsection: 2, subsubsection: 3, paragraph: 3 }[heading[1]];
            const headingEnd = start + heading[0].length;
            out.push({ start, end: headingEnd, kind: "heading", level, label: heading[2].trim(), html: inline(heading[2]) });
            const rest = raw.slice(heading[0].length).trimStart();
            if (rest) out.push({ start: end - rest.length, end, kind: "text", label: "", html: inline(rest) });
            continue;
        }
        const env = THEOREMS.exec(raw);
        if (env) {
            const name = NAMES[env[1].toLowerCase()] ?? env[1][0].toUpperCase() + env[1].slice(1).toLowerCase();
            const title = env[2] ? env[2].slice(1, -1) : "";
            const inner = raw.replace(THEOREMS, "").replace(/\\end\{[a-z]+\*?\}\s*$/i, "");
            out.push({ start, end, kind: "statement", label: title ? `${name} (${title})` : name, html: inline(inner.trim()) });
        } else out.push({ start, end, kind: "text", label: "", html: inline(raw.trim()) });
    }
    return out;
}
function unclosed(raw) {
    const open = (raw.match(/\\begin\{(theorem|thm|lemma|lem|proposition|prop|corollary|cor|definition|defn|conjecture|claim|remark|example|proof|equation|align|gather|multline|eqnarray)\*?\}/g) ?? []).length;
    const close = (raw.match(/\\end\{(theorem|thm|lemma|lem|proposition|prop|corollary|cor|definition|defn|conjecture|claim|remark|example|proof|equation|align|gather|multline|eqnarray)\*?\}/g) ?? []).length;
    return open > close;
}
