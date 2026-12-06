import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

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
    console.log("Passed signed-in delivery of the single-file and two-file proofs after worker recovery");
}
