import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { errors } from "playwright";
import { encodeShare } from "../src/app/lib/form.js";

export async function verifySignedInProofs(page, origin, environment) {
    const verify = origin + "/api/v1/verify_proof";
    const formal = "theorem portal_proof : 1 + 1 = 2 := sorry";
    const good = "theorem portal_proof : 1 + 1 = 2 := by decide";
    const anonymous = await page.request.post(verify, { data: { environment, content: good, formal_statement: formal } });
    assert.equal(anonymous.status(), 401);

    await page.goto(origin + "/app/");
    await page.getByRole("link", { name: "Sign in with TACC", exact: true }).click();
    await page.getByRole("button", { name: "Check", exact: true }).waitFor();

    const expected = new Map();
    for (const [content, okay] of [[good, true], [formal, false], ["theorem portal_proof : True := trivial", false]]) {
        const share = encodeShare("verify_proof", { environment, formal_statement: formal, content });
        // Workbench imports shared requests when opening the page, including its proof editor and options.
        await page.goto(origin + "/app/" + share.replace("#", "?"));
        const reply = page.waitForResponse(r => r.url() === verify && r.request().method() === "POST");
        await page.getByRole("button", { name: "Run verify_proof", exact: true }).click();
        const response = await reply;
        assert.equal(response.status(), 200);
        const request = response.request().postDataJSON();
        assert.equal(request.content, content);
        assert.equal(request.formal_statement, formal);
        assert.equal(request.environment, environment);
        const result = await response.json();
        assert.equal(result.okay, okay);
        assert.deepEqual(result.failed_declarations, okay ? [] : ["portal_proof"]);
        assert.equal(result.info.environment, environment);
        assert.match(result.info.request_id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
        expected.set(result.info.request_id, okay);
        const status = page.getByRole("status").filter({ hasText: "okay: " + okay }).filter({ hasText: result.info.request_id.slice(0, 8) });
        await status.waitFor();
    }
    assert.equal(expected.size, 3);
    // History writes are asynchronous. A fresh page load also works when realtime is disabled.
    await page.goto(origin + "/app/runs");
    const runLinks = page.getByRole("table").getByRole("link", { name: "Open →" });
    const deadline = Date.now() + 15000;
    while (true) {
        try {
            await runLinks.nth(expected.size - 1).waitFor({ timeout: 1500 });
            break;
        } catch (error) {
            if (!(error instanceof errors.TimeoutError) || Date.now() >= deadline) throw error;
            await page.reload();
        }
    }
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export JSON", exact: true }).click();
    const exported = await download;
    const records = JSON.parse(await readFile(await exported.path(), "utf8"));
    assert.deepEqual(records.map(row => row.request_id).sort(), [...expected.keys()].sort());
    for (const row of records) {
        assert.equal(row.okay, expected.get(row.request_id));
        assert.equal(row.source, "web");
        assert.equal(row.tool, "verify_proof");
        assert.equal(row.environment, environment);
        await page.locator(`a[href="/app/runs/${row.id}"]`).waitFor();
    }
}
