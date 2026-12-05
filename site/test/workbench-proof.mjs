import assert from "node:assert/strict";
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
    // The gateway records history asynchronously. Read as the signed-in user through the actual Runs page.
    const deadline = Date.now() + 15000;
    let records = [];
    do {
        const response = page.waitForResponse(r => new URL(r.url()).pathname === "/rest/v1/engine_runs" && r.request().method() === "GET");
        await page.goto(origin + "/app/runs");
        const runs = await response;
        assert.equal(runs.status(), 200);
        records = (await runs.json()).filter(row => expected.has(row.request_id));
    } while (records.length !== expected.size && Date.now() < deadline);
    assert.equal(records.length, expected.size);
    for (const row of records) {
        assert.equal(row.okay, expected.get(row.request_id));
        assert.equal(row.source, "web");
        assert.equal(row.tool, "verify_proof");
        assert.equal(row.environment, environment);
        await page.locator(`a[href="/app/runs/${row.id}"]`).waitFor();
    }
}
