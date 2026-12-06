import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";

export async function checkRecoveredJobs(page, origin, casesFile) {
    const cases = JSON.parse(await readFile(casesFile, "utf8"));
    assert.deepEqual(cases.map(job => job.files.length).sort(), [1, 2]);
    await page.getByRole("link", { name: "Sign in with TACC", exact: true }).click();
    await page.getByRole("button", { name: "proof-reader@example.test", exact: true }).waitFor();
    await page.goto(origin + "/app/prove");
    await page.getByRole("status", { name: "Prover status" }).getByText("$10.71 of $20.00 used", { exact: true }).waitFor();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    for (const job of cases) {
        await page.goto(origin + "/app/prove/" + job.id);
        const result = page.getByRole("region", { name: "Lean files" });
        await result.getByRole("heading", { name: job.files.length === 1 ? "Proof, checked by Lean" : "Project, checked by Lean" }).waitFor();
        for (const file of job.files) {
            if (job.files.length > 1) await result.getByRole("tab", { name: file.path, exact: true }).click();
            const lines = result.getByRole("textbox", { name: "Lean source", exact: true }).locator(".cm-line");
            await lines.first().waitFor();
            assert.equal((await lines.allTextContents()).join("\n"), file.content);
            await result.getByRole("button", { name: "Copy", exact: true }).click();
            await page.waitForFunction(async text => (await navigator.clipboard.readText()) === text, file.content);
        }
    }
    await page.goto(origin + "/app/prove");
    await page.getByText("Start a free-standing job", { exact: true }).click();
    const name = "queued_from_browser";
    const files = [
        { path: "Helper.lean", content: "def helper : Nat := 2\n" },
        { path: "Main.lean", content: "import Helper\n\ntheorem queued_from_browser : helper = 2 := by sorry\n" },
    ];
    await page.locator('input[type="file"][multiple]').setInputFiles(files.map(f => ({
        name: f.path, mimeType: "text/plain", buffer: Buffer.from(f.content),
    })));
    await page.getByRole("button", { name: "Prove with Eureka", exact: true }).click();
    await page.getByText(/Queued\. You can leave/).waitFor();
    const entry = page.getByRole("listitem").filter({ has: page.getByRole("button", { name, exact: true }) });
    await entry.getByText("Queued", { exact: true }).waitFor();
    const savedList = page.waitForResponse(r => new URL(r.url()).pathname === "/rest/v1/jobs"
        && r.request().method() === "GET" && r.ok());
    await page.reload();
    const rows = await (await savedList).json();
    const matches = rows.filter(row => row.theorems?.includes(name));
    assert.equal(matches.length, 1);
    const { id } = matches[0];
    await page.goto(origin + "/app/prove/" + id);
    await page.getByRole("heading", { name, exact: true }).waitFor();
    assert.match(id, /^[\da-f-]{36}$/);
    for (const file of files) {
        await page.getByRole("tab", { name: file.path, exact: true }).click();
        const lines = page.getByRole("textbox", { name: "Lean source" }).locator(".cm-line");
        await page.waitForFunction(expected => [...document.querySelectorAll(".cm-content .cm-line")].map(e => e.textContent).join("\n") === expected, file.content);
        assert.equal((await lines.allTextContents()).join("\n"), file.content);
    }
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await page.getByText("stopping…", { exact: true }).waitFor();
    await page.reload();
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
    console.log("Passed signed-in delivery of the single-file and two-file proofs after worker recovery");
}
