import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";

export async function checkRecoveredJobs(page, origin, casesFile) {
    const { proofs: cases, history, batch } = JSON.parse(await readFile(casesFile, "utf8"));
    assert.ok(cases.some(job => job.project) && cases.some(job => !job.project),
        "Expected single-file and project recovery fixtures");
    for (const job of cases) {
        assert.equal(job.files.length, job.project ? 2 : 1, job.id);
    }
    await page.getByRole("link", { name: "Sign in with TACC", exact: true }).click();
    await page.getByRole("button", { name: "proof-reader@example.test", exact: true }).waitFor();
    if (batch) {
        await page.goto(origin + "/app/prove/" + batch.id);
        const timeline = page.getByRole("region", { name: "Timeline" });
        await timeline.getByText("2/3 ok", { exact: true }).waitFor();
        await timeline.getByText("(shortened)", { exact: true }).waitFor();
        const failed = timeline.getByTitle(batch.command, { exact: true });
        await failed.getByText("✗", { exact: true }).waitFor();
        assert.ok((await failed.textContent()).includes(batch.diagnostic));
        console.log("Passed native Lean verdict and shortened command readback through the worker, Postgres and signed-in timeline");
    }
    await page.goto(origin + "/app/prove");
    await page.getByRole("status", { name: "Prover status" }).getByText("$10.71 of $20.00 used", { exact: true }).waitFor();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    for (const job of cases) {
        if (job.files.length > 1) {
            await page.goto(origin + "/app/proofs");
            const row = page.getByRole("row").filter({ has: page.locator('a[href="/app/prove/' + job.id + '"]') });
            await row.getByRole("button", { name: "Proof", exact: true }).click();
            await page.getByRole("dialog").getByRole("link", { name: "Open all 2 verified files" }).click();
        } else await page.goto(origin + "/app/prove/" + job.id);
        if (job.workflow === "disprove") await page.getByText("Refuted", { exact: true }).first().waitFor();
        assert.deepEqual(await readVerifiedFiles(page, job.files), job.files);
        if (job.rejectedTool) {
            const timeline = page.getByRole("region", { name: "Timeline" });
            const tool = timeline.getByRole("listitem").filter({ has: page.getByText(job.rejectedTool.name, { exact: true }) }).last();
            await tool.getByText("error", { exact: true }).waitFor();
            await tool.getByRole("button", { name: "output", exact: true }).click();
            await tool.getByText(job.rejectedTool.output, { exact: true }).waitFor();
            await timeline.getByText("1/1 ok", { exact: true }).waitFor();
        }
        const region = page.getByRole("region", { name: "Lean files" });
        for (const edit of job.edits) {
            if (job.files.length > 1) await region.getByRole("tab", { name: edit.path, exact: true }).click();
            await region.getByRole("button", { name: /^v1\b/ }).click();
            await region.getByRole("heading", { name: "Earlier edit" }).waitFor();
            const editor = region.getByRole("textbox", { name: "Lean source" });
            const lines = editor.locator(".cm-line");
            await lines.first().waitFor();
            assert.equal((await lines.allTextContents()).join("\n"), edit.content);
            await page.evaluate(() => navigator.clipboard.writeText(""));
            await region.getByRole("button", { name: "Copy", exact: true }).click();
            await page.waitForFunction(async source => (await navigator.clipboard.readText()) === source, edit.content);
            await region.getByRole("button", { name: "Show the file as it stands" }).click();
            await region.getByRole("heading", { name: /checked by Lean/ }).waitFor();
        }
    }
    console.log("Passed historical edit readback against the packaged harness traces");
    await page.goto(origin + "/app/prove/" + history);
    await page.getByText("1004 of 1005 succeeded", { exact: true }).waitFor();
    await page.getByText("3: Algebra.α₁, Nat, Algebra.«closed proof»", { exact: true }).waitFor();
    console.log("Passed complete trace readback across the database row cap");
    const { id, name, files } = await submitBrowserProject(page, origin);
    const jobResponse = method => r => {
        const url = new URL(r.url());
        return r.request().method() === method && url.pathname === "/rest/v1/jobs" && url.searchParams.get("id") === "eq." + id;
    };
    page.once("dialog", dialog => dialog.accept());
    const receipt = page.waitForResponse(jobResponse("PATCH"));
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    const update = await receipt;
    assert.equal(update.status(), 200);
    const [{ cancel_requested_at }] = await update.json();
    assert.equal(Date.parse(cancel_requested_at), Date.parse(update.request().postDataJSON().cancel_requested_at));
    await page.getByText("stopping…", { exact: true }).waitFor();
    const reloaded = page.waitForResponse(jobResponse("GET"));
    await page.reload();
    const [persisted] = await (await reloaded).json();
    assert.equal(persisted.cancel_requested_at, cancel_requested_at);
    await page.getByRole("heading", { name, exact: true }).waitFor();
    await page.getByText("stopping…", { exact: true }).waitFor();
    const sent = process.env.EUREKA_TEST_SUBMISSION;
    await writeFile(sent + ".tmp", JSON.stringify({ id, files, name }));
    await rename(sent + ".tmp", sent);
    // The worker in the parent test consumes this cancellation in Postgres.
    // Keep the page open: the terminal status must arrive over the subscription.
    await page.getByText("Stopped", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Stop", exact: true }).count(), 0);
    console.log("Passed signed-in submission, readback and live cancellation of a two-file proof");
    console.log(`Passed signed-in delivery of ${cases.length} proofs after worker recovery`);
}

// Both ways of selecting source must survive a database round trip and a page reload.
export async function submitBrowserProject(page, origin, { fromGit = false } = {}) {
    const name = "queued_from_browser";
    const module = fromGit ? "algebra.Helper" : "Helper";
    const files = [
        { path: module.replace(".", "/") + ".lean", content: "def helper : Nat := 2\n" },
        { path: "Main.lean", content: "import " + module + "\n\ntheorem queued_from_browser: helper = 2 := by sorry\n" },
    ];
    const project = "Browser proof sources";
    let repo, headers;
    if (fromGit) {
        await page.goto(origin + "/app/projects");
        await page.getByRole("button", { name: "New project", exact: true }).first().click();
        const dialog = page.getByRole("dialog");
        await dialog.getByLabel("Name", { exact: true }).fill(project);
        const ready = page.waitForResponse(r => r.request().method() === "POST" && /^\/repo\/[\da-f-]+\/init$/.test(new URL(r.url()).pathname));
        await dialog.getByRole("button", { name: "Create", exact: true }).click();
        const init = await ready;
        assert.equal(init.status(), 200);
        repo = init.url().slice(0, -"/init".length);
        headers = { authorization: await init.request().headerValue("authorization") };
        const committed = await page.request.post(repo + "/commit", { headers, data: {
            changes: [...files, { path: "sources/notes.md", content: "Notes for the proof." }],
        } });
        assert.equal(committed.status(), 200);
    }
    await page.goto(origin + "/app/prove");
    await page.getByText("Start a free-standing job", { exact: true }).click();
    if (fromGit) {
        await page.getByRole("button", { name: "From a project", exact: true }).click();
        const snapshot = page.waitForResponse(r => new URL(r.url()).pathname === new URL(repo).pathname + "/files");
        await page.getByRole("button", { name: project, exact: true }).click();
        const opened = await snapshot;
        assert.equal(opened.status(), 200);
        const leanFiles = (await opened.json()).files.filter(f => f.path.endsWith(".lean"));
        assert.deepEqual(Object.fromEntries(leanFiles.map(f => [f.path, f.content])), Object.fromEntries(files.map(f => [f.path, f.content])));
        // The submission must keep the opened snapshot when a collaborator edits Git.
        assert.equal((await page.request.post(repo + "/commit", { headers, data: {
            changes: [{ path: files[0].path, content: "def helper : Nat := 3\n" }],
        } })).status(), 200);
    } else {
        await page.locator('input[type="file"][multiple]').setInputFiles(files.map(f => ({
            name: f.path, mimeType: "text/plain", buffer: Buffer.from(f.content),
        })));
    }
    await page.waitForFunction(expected => document.querySelector("#prove-names")?.value === expected, name);
    await page.getByRole("button", { name: "Prove with Eureka", exact: true }).click();
    await page.getByText(/Queued\. You can leave/).waitFor();
    const entry = page.getByRole("listitem").filter({ has: page.getByRole("button", { name, exact: true }) });
    await entry.getByText("Queued", { exact: true }).waitFor();
    // A poll from the outgoing document can finish during reload. Chromium discards
    // its body. Read the job list requested by the new document after navigation.
    const savedList = page.waitForEvent("framenavigated", frame => frame === page.mainFrame())
        .then(() => page.waitForRequest(r => new URL(r.url()).pathname === "/rest/v1/jobs" && r.method() === "GET"))
        .then(async request => {
            const response = await request.response();
            assert.ok(response?.ok(), "The reloaded job list should be available");
            return response.json();
        });
    const [rows] = await Promise.all([savedList, page.reload()]);
    const matches = rows.filter(row => row.theorems?.includes(name));
    assert.equal(matches.length, 1);
    const { id, spec_files } = matches[0];
    assert.equal(spec_files.length, files.length);
    for (const file of files) assert.deepEqual(spec_files.find(f => f.path === file.path), file);
    await page.goto(origin + "/app/prove/" + id);
    await page.getByRole("heading", { name, exact: true }).waitFor();
    assert.match(id, /^[\da-f-]{36}$/);
    for (const file of files) {
        await page.getByRole("tab", { name: file.path, exact: true }).click();
        const lines = page.getByRole("textbox", { name: "Lean source" }).locator(".cm-line");
        await page.waitForFunction(expected => [...document.querySelectorAll(".cm-content .cm-line")].map(e => e.textContent).join("\n") === expected, file.content);
        assert.equal((await lines.allTextContents()).join("\n"), file.content);
    }
    return { id, name, files: spec_files };
}

async function readVerifiedFiles(page, files) {
    const region = page.getByRole("region", { name: "Lean files" });
    const title = files.length === 1 ? "Proof, checked by Lean" : "Project, checked by Lean";
    await region.getByRole("heading", { name: title }).waitFor();
    const copied = [];
    for (const { path } of files) {
        if (files.length > 1) await region.getByRole("tab", { name: path, exact: true }).click();
        const lines = region.getByRole("textbox", { name: "Lean source", exact: true }).locator(".cm-line");
        await lines.first().waitFor();
        const content = (await lines.allTextContents()).join("\n");
        await region.getByRole("button", { name: "Copy", exact: true }).click();
        await page.waitForFunction(async value => (await navigator.clipboard.readText()) === value, content);
        copied.push({ path, content });
    }
    return copied;
}

export async function checkQueuedProof(page, origin, directory) {
    await page.getByRole("link", { name: "Sign in with TACC", exact: true }).click();
    await page.getByRole("button", { name: "proof-reader@example.test", exact: true }).waitFor();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const { id, name, files } = await submitBrowserProject(page, origin, { fromGit: true });
    // The worker starts after the browser sees its queued job and the untouched sources.
    await writeFile(directory + "/queued.tmp", JSON.stringify({ id, files, name }));
    await rename(directory + "/queued.tmp", directory + "/queued.json");
    if (process.env.EUREKA_TEST_INPUT_ONLY) return;
    console.log("Waiting for native verification of browser job " + id);
    const verified = page.getByRole("heading", { name: "Project, checked by Lean" });
    await verified.waitFor({ timeout: 360_000 });
    const live = await readVerifiedFiles(page, files);
    await page.reload();
    await page.getByRole("heading", { name, exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/app/prove/" + id);
    assert.deepEqual(await readVerifiedFiles(page, files), live);
    await writeFile(directory + "/observed.json", JSON.stringify({ id, files: live }));
}
