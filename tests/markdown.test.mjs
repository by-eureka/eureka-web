import assert from "node:assert/strict";
import test from "node:test";
import { outline, renderMarkdown, resolveDocLink } from "../site/src/lib/markdown.js";

test("guide headings, lists and tables preserve the labels and targets readers see", () => {
    const source = [
        "# Guide", "## Check `Nat`", "A **proof** with *steps*. See [the example](../tools/check.md#http-api).",
        "", "- First", "  continued", "* Second", "", "1. Choose", "   a worker", "2. Check", "",
        "| Tool | Result |", "| --- | --- |", "| `check` | **okay** |", "",
        "> A quotation", "> on two lines", "",
        "###### Detail", "| standalone pipe",
    ].join("\r\n");
    const html = renderMarkdown(source, { headingOffset: 0, resolveLink: target => resolveDocLink("guides/start", target) });
    assert.match(html, /<h2 id="check-nat">Check <code>Nat<\/code><\/h2>/);
    assert.match(html, /<strong>proof<\/strong> with <em>steps<\/em>/);
    assert.match(html, /href="tools\/check#http-api"/);
    assert.ok(html.includes("<ul><li>First continued</li><li>Second</li></ul>"));
    assert.ok(html.includes("<ol><li>Choose a worker</li><li>Check</li></ol>"));
    assert.ok(html.includes("<th>Tool</th><th>Result</th>"));
    assert.ok(html.includes("<td><code>check</code></td><td><strong>okay</strong></td>"));
    assert.ok(html.includes("<blockquote>A quotation on two lines</blockquote>"));
    assert.ok(html.includes("<p>| standalone pipe</p>"));
    assert.ok(renderMarkdown("###### Detail").includes("<h6"));
    assert.equal(renderMarkdown(""), "");
    assert.deepEqual(outline(null), []);
});

test("examples inside notes and collapsible details retain copyable source and local links", () => {
    const markdown = [
        '!!! warning "Read **first**"', "    A [local heading](#example).", "",
        '??? "Example"', "    ```lean", "    #check Nat", "    ```", "",
        '!!! "Footer"', "\tSee [external guide](https://example.test/) or [email](mailto:proof@example.test).",
        "", "```", "# code, not a heading", "```", "```text", "a < b & c", "```",
    ].join("\n");
    const html = renderMarkdown(markdown, { copyable: true });
    assert.ok(html.includes('<aside class="admonition admonition-warning">'));
    assert.ok(html.includes('Read <strong>first</strong>'));
    assert.ok(html.includes('<details class="collapsible"><summary>Example</summary>'));
    assert.ok(html.includes('<a href="#example">local heading</a>'));
    assert.ok(html.includes('href="mailto:proof@example.test"'));
    assert.ok(html.includes('href="https://example.test/"'));
    assert.equal(Array.from(html.matchAll(/data-doc-copy/g)).length, 3);
    assert.ok(html.includes('<pre data-lang="lean"><code>#check Nat</code></pre>'));
    assert.ok(html.includes('<span>Code</span>'));
    assert.ok(html.includes('<span>text</span>') && html.includes('a &lt; b &amp; c'));
    assert.deepEqual(outline(markdown), []);
    assert.ok(!renderMarkdown(markdown).includes("data-doc-copy"));
});

test("raw targets, sibling guides and heading fragments resolve from nested documentation", () => {
    const page = "tools/check";
    assert.equal(resolveDocLink(page, "./verify_proof.md"), "tools/verify_proof");
    assert.equal(resolveDocLink(page, "/guides/one.md#result"), "guides/one#result");
    assert.equal(resolveDocLink(page, "#example"), "#example");
    assert.equal(resolveDocLink("index", ""), null);
    assert.equal(resolveDocLink("index", "setup/./install.md"), "setup/install");
    assert.equal(renderMarkdown("[unresolved](missing.md)"), "<p>unresolved</p>");
});
