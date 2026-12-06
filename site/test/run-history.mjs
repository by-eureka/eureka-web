import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

export async function checkRunHistory(page, origin) {
    const id = n => "00000000-0000-0000-0000-" + n.toString(16).padStart(12, "0");
    const expected = Array.from({ length: 1002 }, (_, index) => id(1002 - index));
    await page.goto(origin + "/app/runs");
    const table = page.getByRole("table");
    const ids = () => table.getByRole("link").evaluateAll(links => links.map(link => link.pathname.split("/").pop()));
    const more = page.getByRole("button", { name: "Load 50 more" });
    await more.waitFor();
    assert.deepEqual(await ids(), expected.slice(0, 50));
    const next = page.waitForResponse(r => new URL(r.url()).pathname === "/rest/v1/engine_runs" && r.request().method() === "GET");
    await more.click();
    assert.equal((await next).status(), 200);
    await table.locator('a[href="/app/runs/' + expected[99] + '"]').waitFor({ timeout: 5000 });
    assert.deepEqual(await ids(), expected.slice(0, 100));

    const downloaded = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export JSON" }).click();
    const exported = JSON.parse(await readFile(await (await downloaded).path(), "utf8"));
    assert.deepEqual(exported.map(r => r.id), expected);
    assert.equal(exported.at(-1).request.content, "#check 1");
    await page.getByRole("searchbox", { name: "Search request content" }).fill("(12, 34)");
    const match = table.locator('a[href="/app/runs/' + id(2) + '"]');
    await match.waitFor();
    assert.deepEqual(await ids(), [id(2)]);
    await match.click();
    await page.getByRole("heading", { name: "check", exact: true }).waitFor();
    await page.getByRole("button", { name: "Show raw request JSON" }).click();
    await page.locator("pre").filter({ hasText: "#check (12, 34)" }).waitFor();
    console.log("Passed signed-in history pagination, 1,002-row export, Lean source search and saved request readback");
}
