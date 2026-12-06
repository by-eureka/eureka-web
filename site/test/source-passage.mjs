import assert from "node:assert/strict";

export async function checkSourcePassage(page, origin, project, headers, destination) {
    const repo = origin + "/repo/" + project;
    const paper = "\\section{Introduction 🧮}\r\nBackground.\r\n\r\n\\begin{lemma}[The claim]\r\nA bound on $x$.\r\n\\end{lemma}\r\n\r\nAfterword.";
    async function save(text) {
        const reply = await page.request.post(repo + "/sources", { headers, data: { name: "paper.tex", text } });
        assert.equal(reply.status(), 200);
        return reply.json();
    }
    const { path } = await save(paper);
    const dialog = page.getByRole("dialog", { name: "Ask Eureka" });
    async function pick(text) {
        await page.goto(origin + "/app/?project=" + project);
        const tree = page.getByRole("tree", { name: "Projects" });
        const folder = tree.locator('li[data-project-id="' + project + '"][aria-expanded]').first();
        if (await folder.getAttribute("aria-expanded") === "false") await folder.getByRole("button").first().click();
        const file = folder.getByRole("treeitem", { name: destination, exact: true });
        await file.getByRole("button", { name: destination, exact: true }).click();
        await page.getByRole("tab", { name: destination, exact: true, selected: true }).waitFor();
        const editor = page.locator(".cm-content[contenteditable=true]").first();
        await editor.click();
        await editor.press("ControlOrMeta+Home");
        await page.getByRole("tab", { name: "Sources", exact: true }).click();
        await page.getByRole("tabpanel").getByRole("button", { name: "paper.tex", exact: true }).click();
        await page.getByRole("button", { name: "Formalize this", exact: true }).click();
        const quote = text.slice(text.indexOf("\\begin"), text.indexOf("\\end{lemma}") + "\\end{lemma}".length);
        assert.equal((await dialog.locator("p.whitespace-pre-wrap").textContent()).replaceAll("\r\n", "\n"), quote.replaceAll("\r\n", "\n"));
        return { path, start: text.indexOf(quote), end: text.indexOf(quote) + quote.length, label: "Lemma (The claim)", quote };
    }
    async function send() {
        const response = page.waitForResponse(r => r.url() === repo + "/requests" && r.request().method() === "POST");
        await dialog.getByRole("button", { name: /^Formalize .*↵/ }).click();
        return response;
    }
    await pick(paper);
    const changed = paper.replace("A bound on", "A lower bound on");
    const { head } = await save(changed);
    const refused = await send();
    assert.equal(refused.status(), 409);
    await page.getByText("The selected passage changed. Reload the sources and select it again.").waitFor();
    const expected = await pick(changed);
    const queued = await send();
    assert.equal(queued.status(), 200);
    const { id } = await queued.json();
    const readback = await page.request.get(repo + "/requests/" + id, { headers });
    assert.equal(readback.status(), 200);
    const { request } = await readback.json();
    assert.equal(request.workflow, "formalize");
    assert.equal(request.base_commit, head);
    assert.ok(request.job_id);
    assert.deepEqual(request.scope.source, expected);
    assert.equal(request.scope.path, destination);
    assert.deepEqual([request.scope.from_line, request.scope.to_line], [1, 1]);
    console.log("Passed signed-in passage selection, rejection after a concurrent Git edit and exact formalization request readback");
}
