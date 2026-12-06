import assert from "node:assert/strict";

// Pause a real route chunk so another navigation completes first.
export async function checkNavigation(page, origin) {
    await page.goto(origin + "/app/signin#tapis_error=Expired%20link");
    await page.getByRole("alert").filter({ hasText: /^Expired link$/ }).waitFor();
    assert.equal(new URL(page.url()).hash, "");
    await page.reload();
    await page.getByRole("link", { name: "Sign in with TACC", exact: true }).waitFor();
    assert.equal(await page.getByRole("alert").count(), 0);

    const docs = page.getByRole("link", { name: "Docs", exact: true });
    const docsSearch = page.getByRole("searchbox", { name: "Search the docs" });
    const chunk = "**/Environments-*.js";
    for (const failure of [false, true]) {
        const requested = page.waitForRequest(chunk);
        const resume = Promise.withResolvers();
        await page.route(chunk, async route => {
            await resume.promise;
            if (failure) await route.abort("failed");
            else await route.continue();
        });
        try {
            await page.goto(origin + "/app/environments", { waitUntil: "domcontentloaded" });
            const chunkUrl = (await requested).url();
            await docs.click();
            await docsSearch.waitFor();
            resume.resolve();
            // This import resolves once the suspended module has evaluated. Wait for
            // its Svelte updates before asserting which page and title stayed visible.
            await page.evaluate(async url => {
                await import(url).catch(() => {});
                await new Promise(requestAnimationFrame);
            }, chunkUrl);
            assert.equal(await page.title(), "Documentation · Eureka Engine");
            assert.equal(await docsSearch.isVisible(), true);
            if (!failure) {
                await page.goBack();
                await page.getByRole("heading", { name: "Environments", exact: true }).waitFor();
                await page.goForward();
                await docsSearch.waitFor();
            }
        } finally {
            resume.resolve();
            await page.unroute(chunk);
        }
    }

    await page.route(chunk, route => route.abort("failed"));
    try {
        await page.goto(origin + "/app/environments");
        await page.getByRole("heading", { name: "This page could not load" }).waitFor();
        await docs.click();
        await docsSearch.waitFor();
        assert.equal(await page.getByRole("alert").filter({ hasText: "This page could not load" }).count(), 0);
    } finally {
        await page.unroute(chunk);
    }
    await page.goto(origin + "/app/p/bad%2");
    await page.getByRole("heading", { name: "No such page under /app/" }).waitFor();
    await docs.click();
    await docsSearch.waitFor();
}
