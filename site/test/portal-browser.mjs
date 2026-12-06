import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { preview } from "vite";
import { verifySignedInProofs } from "./workbench-proof.mjs";
import { checkToolExamples } from "./tool-catalog.mjs";
import { checkQueuedProof, checkRecoveredJobs, submitBrowserProject } from "./recovered-jobs.mjs";
import { checkEditorInput } from "./editor-input.mjs";
import { checkNavigation, checkPublicEntry } from "./navigation.mjs";
import { checkApiSnippets } from "./api-snippets.mjs";
import { checkToolResults } from "./tool-results.mjs";
import { checkSignedInProject, checkStarterProject } from "./workbench-project.mjs";
import { checkProjectReview } from "./project-review.mjs";
import { checkProjectBlueprint } from "./project-blueprint.mjs";
import { checkPublishedGuides, checkTutorialProof } from "./published-guides.mjs";
import { checkRunHistory } from "./run-history.mjs";

const signedIn = process.argv.includes("--signed-in");
const recovery = process.argv.includes("--recovered-jobs");
const queuedProof = process.argv.includes("--queued-proof");
const projectFiles = process.argv.includes("--project-files");
const projectReview = process.argv.includes("--project-review");
const needsAuth = signedIn || recovery || queuedProof || projectFiles || projectReview;
const paired = signedIn || process.argv.includes("--engine");
const gateway = process.env.EUREKA_ENGINE_URL;
const environment = process.env.EUREKA_ENGINE_ENVIRONMENT;
const withGateway = paired || (projectReview && !!gateway);
if (withGateway && (!environment || new URL(gateway).hostname !== "127.0.0.1")) {
    throw new Error("Run the paired test with the Engine core_gateway fixture.");
}
const proxy = withGateway ? { "/v1/": gateway, "/api/v1/": gateway } : {};
if (signedIn || projectFiles || projectReview || queuedProof) {
    if (new URL(process.env.EUREKA_TEST_REPO).hostname !== "127.0.0.1") throw new Error("Use the local project Git fixture.");
    proxy["/repo/"] = process.env.EUREKA_TEST_REPO;
}
if (needsAuth) proxy["/auth/tapis/"] = process.env.EUREKA_TEST_SIGNIN;
const server = await preview({
    root: fileURLToPath(new URL("../", import.meta.url)),
    build: { outDir: process.env.EUREKA_TEST_DIST || "dist" },
    preview: {
        host: "127.0.0.1", port: Number(process.env.EUREKA_PORTAL_PORT || 0), strictPort: true, open: false,
        proxy,
    },
    plugins: [{
        name: "local-portal-routes",
        configurePreviewServer(server) {
            server.middlewares.use((req, res, next) => {
                if (req.url.startsWith("/app/")) req.url = "/app/index.html";
                if (!withGateway && req.url.startsWith("/v1/")) {
                    res.writeHead(503, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ detail: "Gateway offline" }));
                } else next();
            });
        },
    }],
});
let browser;
try {
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const allowed = new Set([origin]);
    if (needsAuth) {
        for (const url of [process.env.EUREKA_TEST_SUPABASE, process.env.EUREKA_TEST_TENANT]) {
            if (new URL(url).hostname !== "127.0.0.1") throw new Error("Expected loopback fixture");
            allowed.add(url);
        }
    }
    await context.route("**/*", route =>
        allowed.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
    if (paired) {
        await checkToolExamples(origin);
        if (!signedIn) {
            await checkPublishedGuides(page, origin);
            await page.clock.install();
        }
        await page.goto(origin + "/app/environments");
        await page.getByRole("heading", { name: environment, exact: true }).waitFor();
        await page.getByText("Core proof contract", { exact: true }).waitFor();
        if (!signedIn) {
            const live = page.getByText("live · refreshed every 15 s", { exact: true });
            await live.waitFor();
            const statusURL = origin + "/v1/status";
            await page.route(statusURL, route => route.fulfill({ status: 503, json: { detail: "fixture outage" } }), { times: 1 });
            await page.clock.fastForward(15000);
            await page.getByText("status unavailable", { exact: true }).waitFor();
            await page.getByText("Worker state unknown.", { exact: true }).waitFor();
            await page.clock.fastForward(15000);
            await live.waitFor();
            const status = await (await page.request.get(statusURL)).json();
            const { warm, busy, starting } = status.environments[environment];
            await page.getByText(warm + " warm · " + busy + " busy · " + starting + " starting", { exact: true }).waitFor();
        }
        await page.getByRole("link", { name: "Docs", exact: true }).click();
        const search = page.getByRole("searchbox", { name: "Search the docs" });
        const index = page.waitForResponse(r => r.url() === origin + "/v1/docs/all.json" && r.ok());
        await search.fill("Read the verdict");
        await index;
        const result = page.locator('a[href="/app/docs/guides/verify-a-proof#read-the-verdict"]');
        await result.first().click();
        await page.getByRole("heading", { name: "Read the verdict", exact: true }).waitFor();
        assert.equal(new URL(page.url()).hash, "#read-the-verdict");
        await page.reload();
        await page.getByRole("heading", { name: "Read the verdict", exact: true }).waitFor();
    } else if (!needsAuth) {
        await checkPublicEntry(page, origin);
        await checkNavigation(page, origin);
        await page.goto(origin + "/app/docs/portal");
        await page.getByRole("heading", { name: "Review project changes", exact: true }).waitFor();
        await page.getByText(/Engine guides unavailable/).waitFor();
        await page.getByRole("searchbox").fill("Review project changes");
        await page.locator('a[href="/app/docs/portal#review-project-changes"]').first().click();
        assert.equal(new URL(page.url()).hash, "#review-project-changes");
    }
    await page.goto(origin + "/app/prove");
    await page.getByRole("heading", { name: "Sign in to use Eureka", exact: true }).waitFor();
    const signIn = page.getByRole("link", { name: "Sign in with TACC", exact: true });
    assert.equal(await signIn.getAttribute("href"), "/auth/tapis/login");
    if (signedIn) {
        await verifySignedInProofs(page, origin, environment);
        await checkToolResults(page, origin, environment, process.env.EUREKA_TEST_TOOL_RESULTS);
        const snapshot = page.waitForResponse(r => r.url() === origin + "/v1/status" && r.ok());
        await page.goto(origin + "/app/status");
        const gateway = await (await snapshot).json();
        await page.getByText(gateway.queue.current_size + " waiting", { exact: true }).waitFor();
        await page.getByText(gateway.cache.size + " responses · " + gateway.cache.hits + " hits", { exact: true }).waitFor();
        const workers = page.getByRole("region", { name: "Workers per environment" });
        for (const [name, pool] of Object.entries(gateway.environments)) {
            if (pool.image_present || pool.warm || pool.busy || pool.starting || pool.queued) {
                const row = workers.getByRole("row").filter({ has: page.getByRole("cell", { name, exact: true }) });
                assert.deepEqual(await row.getByRole("cell").allTextContents(), [name, pool.warm, pool.busy, pool.starting, pool.queued].map(String));
            }
        }
        console.log("Passed signed-in Engine queue, cache and environment counts");
        await checkTutorialProof(page, origin, environment);
        await checkApiSnippets(page, origin, environment);
        await checkProjectBlueprint(page, origin, environment);
        await checkSignedInProject(page, origin, environment);
    }
    if (projectFiles) {
        await page.goto(origin + "/app/");
        await page.getByRole("link", { name: "Sign in with TACC", exact: true }).click();
        await page.getByRole("button", { name: "File", exact: true }).waitFor();
        await checkEditorInput(page);
        await checkRunHistory(page, origin);
        const newcomer = await context.newPage();
        try { await checkStarterProject(newcomer, origin); } finally { await newcomer.close(); }
        await checkSignedInProject(page, origin);
    }
    if (projectReview) {
        await checkProjectReview(page, origin, JSON.parse(process.env.EUREKA_TEST_REVIEW), environment);
        await submitBrowserProject(page, origin, { fromGit: true });
        console.log("Passed signed-in submission and readback of the original Git modules after a concurrent edit");
    }
    if (recovery) await checkRecoveredJobs(page, origin, process.env.EUREKA_TEST_RECOVERED_JOBS);
    if (queuedProof) await checkQueuedProof(page, origin, process.env.EUREKA_TEST_JOB_DIR);
    assert.deepEqual(errors, []);
    if (signedIn) console.log("Passed signed-in proof submission, verdict display and account history");
    if (paired || !needsAuth) console.log(paired ? "Passed real Engine catalog and guide navigation" : "Passed offline portal guide and sign-in checks");
} finally {
    try { await browser?.close(); } finally { await server.close(); }
}
