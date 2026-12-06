import assert from "node:assert/strict";

export async function checkPublicEntry(page, origin) {
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    try {
        await page.goto(origin);
        await page.getByRole("heading", { level: 1, name: "Open discovery for mathematics, science and code." }).waitFor();
        await page.getByRole("button", { name: "Switch to light mode" }).click();
        await page.getByRole("link", { name: "Read the docs", exact: true }).click();
        await page.getByRole("searchbox", { name: "Search the docs" }).waitFor();
        assert.equal(new URL(page.url()).pathname, "/app/docs");
        assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
        await page.goBack();
        await page.getByRole("button", { name: "Switch to dark mode" }).click();
        await page.getByRole("link", { name: "Prove a theorem", exact: true }).click();
        await page.getByRole("heading", { name: "Sign in to use Eureka" }).waitFor();
        assert.equal(new URL(page.url()).pathname, "/app/prove");
        assert.equal(await page.getByRole("link", { name: "Sign in with TACC" }).getAttribute("href"), "/auth/tapis/login");
    } finally {
        await page.setViewportSize(viewport);
        await page.emulateMedia({ colorScheme: null, reducedMotion: null });
    }
}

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
