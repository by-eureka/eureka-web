import assert from "node:assert/strict";

export async function checkPublishedGuides(page, origin) {
    const manifest = await page.request.get(origin + "/v1/docs/pages.json");
    assert.equal(manifest.status(), 200);
    const { pages } = await manifest.json();
    assert.ok(pages.some(p => p.slug === "guides/verify-a-proof"));
    assert.ok(pages.some(p => p.slug.startsWith("environments/") && p.slug !== "environments/index"));
    const targets = new Map();
    const links = [];
    for (const { slug, title } of pages) {
        const address = origin + "/app/docs/" + slug;
        assert.ok(!targets.has(address), "Duplicate guide " + slug);
        await page.goto(address, { waitUntil: "domcontentloaded" });
        const article = page.locator("article .prose-docs");
        await article.getByRole("heading", { name: title, level: 1, exact: true }).waitFor();
        assert.equal(await page.getByRole("link", { name: "View Markdown", exact: true }).getAttribute("href"),
            "/v1/docs/raw/" + slug + ".md");
        const contents = await article.evaluate(node => ({
            ids: [...node.querySelectorAll("[id]")].map(heading => heading.id),
            links: [...node.querySelectorAll("a[href]")].map(link => link.href),
        }));
        targets.set(address, new Set(contents.ids));
        for (const href of contents.links) {
            const url = new URL(href);
            if (url.origin === origin && url.pathname.startsWith("/app/docs/")) links.push({ slug, url });
        }
    }
    for (const { slug, url } of links) {
        const ids = targets.get(url.origin + url.pathname);
        assert.ok(ids, slug + " links to an unpublished guide " + url.pathname);
        if (url.hash) assert.ok(ids.has(decodeURIComponent(url.hash.slice(1))), slug + " links to a missing heading " + url);
    }
    assert.ok(links.some(({ url }) => url.hash), "Expected published section links");
    console.log("Passed " + pages.length + " published Engine guides and " + links.length + " internal links in Chromium");
}

export async function checkTutorialProof(page, origin, environment) {
    await page.goto(origin + "/app/docs/portal#check-a-theorem");
    const code = page.locator('article pre[data-lang="lean"] code').first();
    await code.waitFor();
    const example = await code.textContent();
    assert.ok(example.includes("1 + 1 = 2"), "Expected the published arithmetic tutorial");
    await page.goto(origin + "/app/");
    const editor = page.getByRole("textbox", { name: "Lean source", exact: true });
    await page.getByRole("button", { name: "Just show me the editor" }).click();
    await page.getByLabel("Environment", { exact: true }).selectOption(environment);
    for (const [content, okay] of [[example, true], [example.replace("1 + 1 = 2", "1 + 1 = 3"), false]]) {
        await editor.fill(content);
        const received = page.waitForResponse(r => r.url() === origin + "/api/v1/check" && r.request().method() === "POST");
        await page.getByRole("button", { name: "Check", exact: true }).click();
        const reply = await received;
        assert.equal(reply.status(), 200);
        const request = reply.request().postDataJSON();
        assert.equal(request.content, content);
        assert.equal(request.environment, environment);
        const result = await reply.json();
        assert.equal(result.okay, okay);
        assert.equal(result.info.environment, environment);
        assert.equal(result.lean_messages.errors.length > 0, !okay);
        await page.getByRole("status").filter({ hasText: result.info.request_id.slice(0, 8) }).waitFor();
    }
    console.log("Passed the published tutorial's accepted proof and failing edit through the signed-in workbench and Lean");
}
