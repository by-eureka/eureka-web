import test from "node:test";
import { readFileSync } from "node:fs";
import { outline, renderMarkdown } from "../site/src/lib/markdown.js";
import assert from "node:assert/strict";
import { indexDocs, searchDocs } from "../site/src/app/lib/docSearch.js";
import { exampleBody, httpExampleBody } from "../site/src/app/lib/form.js";

test("search links to rendered sections and ranks exact names ahead of mentions", () => {
    const index = indexDocs([
        { slug: "setup/docker", title: "Run locally with Docker", markdown: "# Run locally with Docker\n## Run on macOS\n| Processor | Architecture |\n| --- | --- |\n| Apple Silicon | Use native ARM or emulation. |" },
        { slug: "guides/lean-beam", title: "Compile with Beam", markdown: "# Compile with Beam\nThe image can run on Apple Silicon." },
        { slug: "tools/check", title: "check", markdown: "# check\n## HTTP API\n```sh\n# Check the compiler\n```\n`failed_declarations` lists incomplete declarations." },
        { slug: "setup/quickstart", title: "Check your first proof", markdown: "# Check your first proof\nChoose the check tool." },
    ]);
    assert.equal(searchDocs(index, "check")[0].slug, "tools/check");
    const [mac] = searchDocs(index, "apple silicon");
    assert.equal(mac.anchor, "run-on-macos");
    assert.match(mac.snippet, /emulation/);
    assert.equal(searchDocs(index, "failed declarations")[0].anchor, "http-api");
    assert.deepEqual(searchDocs(index, "missing text"), []);
    assert.equal(searchDocs(indexDocs([{slug: "tools/verify_proof", title: "verify_proof"}]), "verify proof")[0].slug, "tools/verify_proof");
});

test("the docs open the HTTP example while the tool form keeps its own example", () => {
    const http = { environment: "lean-4.28.0", content: "#eval 2+2" };
    const form = { environment: "lean-4.27.0", content: "#check Nat" };
    const tool = { http_example: "curl -d '" + JSON.stringify(http) + "'", web_ui_example_data: Buffer.from(JSON.stringify(form)).toString("base64") };
    assert.deepEqual(httpExampleBody(tool), http);
    assert.deepEqual(exampleBody(tool), form);
    assert.equal(httpExampleBody({}), null);
});

test("the portal guide search result links to its rendered section", () => {
    const markdown = readFileSync(new URL("../docs/portal.md", import.meta.url), "utf8");
    const title = outline(markdown)[0].text;
    const index = indexDocs([{ slug: "portal", title, markdown }]);
    const [result] = searchDocs(index, "Review project changes");
    assert.equal(result.slug, "portal");
    assert.equal(result.anchor, "review-project-changes");
    assert.ok(renderMarkdown(markdown).includes(`id="${result.anchor}"`));
});
