import assert from "node:assert/strict";
import test from "node:test";
import katex from "katex";
import { blocks, inline } from "../src/app/lib/tex.js";

test("source ranges identify only the selected text in a Windows-format paper", () => {
    const lines = [
        "\\documentclass{article}", "\\begin{document}", "",
        "\\section*{Résultat 🧮}", "  First paragraph contains $x$.  ", "",
        "\\begin{lemma*}[A bound]", "First line.", "", "Second line.", "\\end{lemma*}", "",
        "Final paragraph.", "\\end{document}", "% appendix build metadata",
    ];
    const source = lines.join("\r\n");
    const result = blocks(source);
    assert.deepEqual(result.map(b => [b.kind, b.label, source.slice(b.start, b.end)]), [
        ["heading", "Résultat 🧮", lines[3]],
        ["text", "", lines[4].trim()],
        ["statement", "Lemma (A bound)", lines.slice(6, 11).join("\r\n")],
        ["text", "", "Final paragraph."],
    ]);
    for (let i = 1; i < result.length; i++) assert.ok(result[i - 1].end <= result[i].start);
});

test("paragraph breaks inside recognized TeX statements retain one formalization range", () => {
    for (const env of ["thm", "lem", "prop", "cor", "defn", "conjecture", "remark", "example"]) {
        const statement = `\\begin{${env}}\nfirst\n\nsecond\n\\end{${env}}`;
        const [parsed, next] = blocks(statement + "\n\n# Next");
        assert.equal(parsed.kind, "statement", env);
        assert.equal(parsed.end, statement.length, env);
        assert.equal(next.kind, "heading", env);
        assert.equal(next.level, 1, env);
    }
});

test("math uses KaTeX and ordinary text preserves literal markup and reference labels", () => {
    for (const tex of ["$$x$$", "\\[x\\]", "\\begin{equation*}x\\end{equation*}", "\\begin{align}x &= y\\end{align}"]) {
        assert.match(inline(tex), /class="katex-display"/);
    }
    for (const tex of ["$x$", "\\(x\\)"]) {
        assert.match(inline(tex), /class="katex"/);
        assert.doesNotMatch(inline(tex), /class="katex-display"/);
    }
    const prose = inline("\\textbf{A & B} \\emph{here} \\texttt{<x>} \\ref{thm} \\cite{ref}");
    assert.equal(prose, '<strong>A &amp; B</strong> <em>here</em> <code>&lt;x&gt;</code> <span class="tex-ref">(thm)</span> <span class="tex-ref">[ref]</span>');
    assert.deepEqual(blocks("% one\n% two\n\n\\usepackage{x}"), []);
    assert.deepEqual(blocks("### Claim").map(b => [b.label, b.level]), [["Claim", 3]]);
});

test("a renderer failure leaves the original math readable", t => {
    t.mock.method(katex, "renderToString", () => { throw new Error("renderer unavailable"); });
    assert.equal(inline("An inequality: $x < y$"), "An inequality: <code>x &lt; y</code>");
});
