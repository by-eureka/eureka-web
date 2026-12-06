import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cliSnippet, curlSnippet, pythonSnippet } from "../src/app/lib/snippets.js";

export async function checkApiSnippets(page, origin, environment) {
    assert.equal(new URL(origin).hostname, "127.0.0.1");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const content = "theorem reader_example : True := by\n  trivial";
    await page.goto(origin + "/app/");
    await page.getByRole("textbox", { name: "Lean source" }).fill(content);
    await page.waitForFunction(value => JSON.parse(localStorage.getItem("wb.draft"))?.text === value, content);
    await page.goto(origin + "/app/api");
    await page.getByLabel("Label", { exact: true }).fill("Snippet contract");
    await page.getByRole("button", { name: "Create key" }).click();
    const status = page.getByRole("status").filter({ has: page.getByRole("heading", { name: "Your new key" }) });
    const key = await status.locator("pre code").textContent();
    assert.ok(/^ek_[0-9a-f]{40}$/.test(key));
    await status.getByRole("button", { name: "I've saved it" }).click();
    const snippets = page.getByRole("region", { name: "Call it from code" });
    await snippets.getByLabel("Key", { exact: true }).selectOption({ label: key.slice(0, 12) + "… Snippet contract" });
    const placeholder = key.slice(0, 12) + "…(your full key)";
    const body = { content, environment };
    const tab = name => snippets.getByRole("button", { name, exact: true });
    let shell;
    for (const [language, example] of [["cURL", curlSnippet], ["Python", pythonSnippet], ["CLI", cliSnippet]]) {
        await tab(language).click();
        await snippets.getByRole("button", { name: /^Cop(y|ied)$/ }).click();
        const copied = await page.evaluate(() => navigator.clipboard.readText());
        assert.ok(copied === example(origin, "check", body, placeholder), language + " copies the selected draft and key prefix");
        if (language === "cURL") shell = copied;
    }
    // This disposable key belongs to the local account. Keep it out of command
    // arguments and failure messages, and execute only the known example above.
    const result = await new Promise((resolve, reject) => {
        const proc = execFile("sh", ["-s"], { timeout: 30000, env: { PATH: process.env.PATH } }, (error, stdout) => {
            if (error) reject(new Error("Copied curl example exited with " + error.code));
            else resolve(stdout);
        });
        proc.stdin.end(shell.replace(placeholder, key));
    });
    const reply = JSON.parse(result);
    assert.equal(reply.okay, true);
    assert.equal(reply.info.environment, environment);
    const deadline = Date.now() + 15000;
    const usage = page.getByRole("row").filter({ hasText: "Snippet contract" });
    const count = usage.getByRole("cell", { name: "check 1", exact: true });
    do {
        await page.reload();
        await usage.waitFor();
        if (await count.count()) break;
    } while (Date.now() < deadline);
    await count.waitFor({ timeout: 1500 });
    console.log("Passed all three clipboard formats and an issued API key from local sign-in through Lean and usage history");
}
