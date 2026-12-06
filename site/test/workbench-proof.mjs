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

    const longProof = '/- ' + '∀'.repeat(60000) + ' -/\n' + good;
    const expected = new Map();
    const submissions = [[good, true], [formal, false], [good, true], ["theorem portal_proof : True := trivial", false], [longProof, true]];
    for (const [content, okay] of submissions) {
        const share = encodeShare("verify_proof", { environment, formal_statement: formal,
            content: content === longProof ? good : content, use_comparator: content === good });
        // Workbench imports shared requests when opening the page, including its proof editor and options.
        await page.goto(origin + "/app/" + share.replace("#", "?"));
        if (content === longProof) {
            // Enter large source in the editor, keeping it out of the URL.
            await page.getByRole("textbox", { name: "Lean source", exact: true }).fill(content);
        }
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
        expected.set(result.info.request_id, { okay, content });
        const status = page.getByRole("status").filter({ hasText: "okay: " + okay }).filter({ hasText: result.info.request_id.slice(0, 8) });
        await status.waitFor();
        if (content === good) {
            assert.equal(request.use_comparator, true);
            assert.equal(result.comparator.okay, false);
            assert.equal(result.comparator.verdict, "unavailable");
            assert.equal(result.info.cached_response, false, "A retry must check Comparator availability again");
            await status.getByText("Comparator: unavailable", { exact: true }).waitFor();
        }
    }
    assert.equal(expected.size, submissions.length, "Each submission must have its own history entry");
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
        const { okay, content } = expected.get(row.request_id);
        assert.equal(row.okay, okay);
        assert.equal(row.truncated, content === longProof);
        if (row.truncated) {
            const match = /^(.*)… \[(\d+) more characters\]$/s.exec(row.request.content);
            assert.ok(match, "History export includes a positive omitted-character count");
            assert.ok(match[1].length > 0 && content.startsWith(match[1]));
            assert.equal(Number(match[2]), content.length - match[1].length);
            assert.ok(Number(match[2]) > 0);
            assert.equal(row.request.formal_statement, formal);
            const asciiJson = JSON.stringify(row.request).replace(/[^\x00-\x7F]/g, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
            assert.ok(asciiJson.length <= 256 * 1024, "Exported request fits the history budget");
        } else {
            assert.equal(row.request.content, content);
        }
        if (content === good) {
            assert.equal(row.request.use_comparator, true);
            assert.equal(row.response.comparator.verdict, "unavailable");
        }
        assert.equal(row.source, "web");
        assert.equal(row.tool, "verify_proof");
        assert.equal(row.environment, environment);
        await page.locator(`a[href="/app/runs/${row.id}"]`).waitFor();
    }
    const truncated = records.find(row => row.truncated);
    await page.locator(`a[href="/app/runs/${truncated.id}"]`).click();
    await page.getByText("The stored request or response was cut down to fit", { exact: false }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Re-run", exact: true }).isDisabled(), true);
    await page.goto(origin + "/app/proofs");
    const verified = page.getByRole("region", { name: "Verified by you" });
    await verified.getByText("×3", { exact: true }).waitFor();
    await verified.getByRole("button", { name: "Open →" }).click();
    const detail = page.getByRole("dialog");
    const full = detail.getByRole("link", { name: "Run details" });
    assert.equal(await full.getAttribute("href"), "/app/runs/" + truncated.id);
    assert.equal(await detail.getByRole("button", { name: "Verify again in workbench" }).isDisabled(), true);
    console.log("Passed Engine proof ledger grouping and readback of an incomplete saved request");
}
