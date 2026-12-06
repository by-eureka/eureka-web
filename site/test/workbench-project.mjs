import assert from "node:assert/strict";

export async function checkSignedInProject(page, origin, environment) {
    await page.goto(origin + "/app/projects");
    await page.getByRole("button", { name: "New project", exact: true }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name", { exact: true }).fill("Proof pair");
    if (environment) await dialog.getByLabel("Environment for analysis").selectOption(environment);
    const init = page.waitForResponse(r => r.request().method() === "POST" && /^\/repo\/[\da-f-]+\/init$/.test(new URL(r.url()).pathname));
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    const created = await init;
    assert.equal(created.status(), 200);
    const project = new URL(created.url()).pathname.split("/")[2];
    const repo = origin + "/repo/" + project;
    await page.goto(origin + "/app/?project=" + project);
    const fileMenu = page.getByRole("button", { name: "File", exact: true });
    const source = page.getByRole("textbox", { name: "Lean source", exact: true });
    await page.getByRole("tab", { name: "Main.lean", exact: true }).waitFor();
    const main = "import Helper\n\ntheorem project_result : True := helper_result";
    await source.fill(main);
    const save = page.waitForResponse(r => r.url() === repo + "/commit" && r.request().method() === "POST");
    await fileMenu.click();
    await page.getByRole("menuitem", { name: /^Save\s/ }).first().click();
    assert.equal((await save).status(), 200);

    await fileMenu.click();
    await page.getByRole("menuitem", { name: /New file in Proof pair/ }).click();
    await dialog.getByLabel("Name", { exact: true }).fill("Helper.lean");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await page.locator('[role="tab"][aria-selected="true"]').filter({ hasText: "Helper.lean" }).waitFor();
    const helper = "theorem helper_result : True := by trivial";
    if (environment) await checkProjectWithEngine(page, origin, environment, source, helper);
    await checkDelayedGitSave(page, repo, helper, main);
}

async function checkProjectWithEngine(page, origin, environment, source, helper) {
    await source.fill(helper);
    const check = origin + "/api/v1/check";
    async function checkBoth(draft) {
        const mainReply = page.waitForResponse(r => r.url() === check && r.request().postDataJSON()?.content?.includes("theorem project_result"));
        const helperReply = page.waitForResponse(r => r.url() === check && r.request().postDataJSON()?.content === draft);
        await page.getByRole("button", { name: "Tools", exact: true }).click();
        await page.getByRole("menuitem", { name: "Check all files of Proof pair" }).click();
        const [checkedMain, checkedHelper] = await Promise.all([mainReply, helperReply]);
        assert.ok(checkedMain.request().postDataJSON().content.includes(draft));
        for (const response of [checkedMain, checkedHelper]) assert.equal(response.status(), 200);
        return Promise.all([checkedMain.json(), checkedHelper.json()]);
    }

    for (const result of await checkBoth(helper)) {
        assert.equal(result.okay, true, "Lean should accept both files, including the module that imports the open draft");
        assert.deepEqual(result.failed_declarations, []);
        assert.equal(result.info.environment, environment);
    }
    await page.getByText("All 2 files check", { exact: true }).waitFor();
    assert.equal(await source.innerText(), helper);

    const broken = "theorem helper_result : False := by trivial";
    await source.fill(broken);
    for (const result of await checkBoth(broken)) {
        assert.equal(result.okay, false, "The broken draft must fail in both modules");
        assert.ok(result.failed_declarations.includes("helper_result"));
    }
    await page.getByText("2 of 2 files did not pass", { exact: true }).waitFor();
    const problems = page.getByRole("region", { name: "Problems" });
    for (const file of ["Helper.lean", "Main.lean"]) {
        await problems.getByText(file, { exact: true }).waitFor();
    }
    assert.equal(await source.innerText(), broken);
    console.log("Passed signed-in Git project checks for a valid and a broken unsaved dependency");
}

async function checkDelayedGitSave(page, repo, helper, main) {
    const editor = page.getByRole("textbox", { name: "Lean source" });
    const save = async () => {
        await page.getByRole("button", { name: "File", exact: true }).click();
        await page.getByRole("menuitem", { name: /^Save\s/ }).first().click();
    };
    const commit = repo + "/commit";
    const firstText = helper + "\n-- saved from the first tab";
    const secondText = main + "\n-- saved from the second tab";
    const release = Promise.withResolvers();
    // Deliver the real service reply after the user switches tabs and edits the next file.
    await page.route(commit, async route => {
        const response = await route.fetch();
        await release.promise;
        await route.fulfill({ response });
    }, { times: 1 });
    await editor.fill(firstText);
    const started = page.waitForRequest(r => r.url() === commit && r.method() === "POST");
    const firstReply = page.waitForResponse(r => r.url() === commit && r.request().method() === "POST");
    try {
        await save();
        const request = await started;
        assert.deepEqual(request.postDataJSON().changes, [{ path: "Helper.lean", content: firstText }]);
        const tab = page.getByRole("tab", { name: "Main.lean", exact: true });
        await tab.getByRole("button", { name: "Main.lean", exact: true }).click();
        await editor.fill(secondText);
    } finally {
        release.resolve();
    }
    const first = await firstReply;
    assert.equal(first.status(), 200);
    const earlier = (await first.json()).head;
    const secondReply = page.waitForResponse(r => r.url() === commit && r.request().method() === "POST");
    await save();
    const response = await secondReply;
    assert.equal(response.status(), 200);
    const previous = (await response.json()).head;
    assert.deepEqual(response.request().postDataJSON().changes, [{ path: "Main.lean", content: secondText }]);

    const reload = page.waitForResponse(r => new URL(r.url()).pathname === new URL(repo).pathname + "/files" && r.ok());
    await page.reload();
    const { files } = await (await reload).json();
    for (const [path, content] of [["Helper.lean", firstText], ["Main.lean", secondText]]) {
        assert.equal(files.find(f => f.path === path)?.content, content, path + " in the committed project");
    }
    console.log("Passed a delayed Git save across tabs and reloaded both committed files");
    await restoreProjectVersion(page, repo, earlier, previous,
        { "Helper.lean": firstText, "Main.lean": main });
}

async function restoreProjectVersion(page, repo, earlier, previous, expected) {
    const repoPath = new URL(repo).pathname;
    const log = page.waitForResponse(r => new URL(r.url()).pathname === repoPath + "/log" && r.ok());
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    const { commits } = await (await log).json();
    assert.equal(commits[0].commit, previous);
    const index = commits.findIndex(c => c.commit === earlier);
    assert.ok(index > 0, "the earlier version should be available to restore");
    const versions = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: "See what changed" }) });
    const restore = page.waitForResponse(r => r.url() === repo + "/restore" && r.request().method() === "POST");
    page.once("dialog", dialog => dialog.accept());
    await versions.nth(index).getByRole("button", { name: "Restore this version" }).click();
    const restored = await restore;
    assert.equal(restored.status(), 200);
    assert.equal(restored.request().postDataJSON().commit, earlier);
    const { head, changed } = await restored.json();
    assert.ok(changed && head !== earlier && head !== previous);
    await page.getByText("Restore the version of " + earlier.slice(0, 10), { exact: true }).waitFor();
    const files = page.waitForResponse(r => new URL(r.url()).pathname === repoPath + "/files" && r.ok());
    await page.reload();
    const snapshot = await (await files).json();
    assert.equal(snapshot.head, head);
    assert.deepEqual(Object.fromEntries(snapshot.files.map(f => [f.path, f.content])), expected);
    console.log("Passed signed-in project version restore and reopened both files at the restored head");
    await checkFileHistorySave(page, repo, head, expected["Main.lean"]);
}

async function checkFileHistorySave(page, repo, base, original) {
    const { origin, pathname } = new URL(repo);
    const pid = pathname.split("/")[2];
    const id = encodeURIComponent("repo:" + pid + ":Main.lean");
    await page.goto(origin + "/app/files/" + id + "?project=" + pid);
    const editor = page.getByRole("textbox", { name: "Lean source" });
    await page.getByRole("tab", { name: "Main.lean", exact: true }).waitFor();
    await editor.locator(".cm-line").filter({ hasText: "theorem" }).first().waitFor();
    assert.equal((await editor.locator(".cm-line").allTextContents()).join("\n"), original);
    const fileMenu = page.getByRole("button", { name: "File", exact: true });
    const history = async () => {
        await fileMenu.click();
        await page.getByRole("menuitem", { name: "Version history…" }).click();
        return page.getByRole("dialog", { name: "Version history · Main.lean" });
    };
    const save = async () => {
        const reply = page.waitForResponse(r => r.url() === repo + "/commit" && r.request().method() === "POST");
        await fileMenu.click();
        await page.getByRole("menuitem", { name: /^Save\s/ }).first().click();
        return reply;
    };
    const dialog = await history();
    await dialog.getByText(/ · latest$/).waitFor();
    assert.ok(await dialog.getByRole("listitem").count() > 1);
    await dialog.getByRole("button", { name: "Close" }).click();
    const savedText = original + "\n-- saved after reading history";
    await editor.fill(savedText);
    const saved = await save();
    assert.equal(saved.request().postDataJSON().base, base);
    assert.equal(saved.status(), 200);
    const { head } = await saved.json();

    // The other editor uses the same disposable account's normal Git HTTP API.
    const localDraft = savedText + "\n-- my unsaved change";
    const otherDraft = savedText + "\n-- saved by another editor";
    await editor.fill(localDraft);
    const authorization = await saved.request().headerValue("authorization");
    const other = await page.request.post(repo + "/commit", { headers: { authorization },
        data: { base: head, changes: [{ path: "Main.lean", content: otherDraft }] } });
    assert.equal(other.status(), 200);
    const remote = (await other.json()).head;
    const tree = page.waitForResponse(r => new URL(r.url()).pathname === pathname + "/tree" && r.ok());
    await page.getByRole("navigation", { name: "Explorer" }).getByRole("button", { name: "Refresh" }).click();
    assert.equal((await (await tree).json()).head, remote);
    const conflict = await save();
    assert.equal(conflict.request().postDataJSON().base, head);
    assert.equal(conflict.status(), 409);
    assert.equal((await editor.locator(".cm-line").allTextContents()).join("\n"), localDraft);
    const fromGit = await page.request.get(repo + "/file?path=Main.lean", { headers: { authorization } });
    assert.equal((await fromGit.json()).content, otherDraft);
    console.log("Passed file history readback, subsequent save and same-file Git conflict with an intact draft");
    await checkProjectFileNames(page, repo, pid, authorization);
}

async function checkProjectFileNames(page, repo, pid, authorization) {
    const headers = { authorization };
    const endpoint = repo + "/commit";
    const snapshot = async () => (await page.request.get(repo + "/files", { headers })).json();
    const before = await snapshot();
    const saved = Object.fromEntries(before.files.map(f => [f.path, f.content]));
    const oldId = encodeURIComponent("repo:" + pid + ":Helper.lean");
    await page.goto(new URL(repo).origin + "/app/files/" + oldId + "?project=" + pid);
    const editor = page.getByRole("textbox", { name: "Lean source" });
    await editor.locator(".cm-line").filter({ hasText: "theorem" }).first().waitFor();
    const draft = saved["Helper.lean"] + "\n-- keep through rename and reload";
    await editor.fill(draft);
    const menu = page.getByRole("button", { name: "File", exact: true });
    const dialog = page.getByRole("dialog");
    async function submit(name, button) {
        await dialog.getByLabel("Name", { exact: true }).fill(name);
        const response = page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST");
        await dialog.getByRole("button", { name: button, exact: true }).click();
        return response;
    }
    await menu.click();
    await page.getByRole("menuitem", { name: /New file in Proof pair/ }).click();
    const duplicate = await submit("Helper.lean", "Create");
    assert.equal(duplicate.request().postDataJSON().changes[0].create, true);
    assert.equal(duplicate.status(), 409);
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await menu.click();
    await page.getByRole("menuitem", { name: "Rename…", exact: true }).click();
    assert.equal((await submit("Main.lean", "Rename")).status(), 409);
    assert.equal((await snapshot()).head, before.head);
    const renamed = await submit("Renamed.lean", "Rename");
    assert.equal(renamed.status(), 200);
    const head = (await renamed.json()).head;
    await page.getByRole("tab", { name: "Renamed.lean", exact: true }).waitFor();
    assert.ok(decodeURIComponent(page.url()).includes(":Renamed.lean"));
    await page.reload();
    await editor.locator(".cm-line").filter({ hasText: "keep through rename and reload" }).first().waitFor();
    assert.equal((await editor.locator(".cm-line").allTextContents()).join("\n"), draft);
    const response = page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST");
    await menu.click();
    await page.getByRole("menuitem", { name: /^Save\s/ }).first().click();
    const edited = await response;
    assert.equal(edited.status(), 200);
    assert.equal(edited.request().postDataJSON().base, head);
    const after = Object.fromEntries((await snapshot()).files.map(f => [f.path, f.content]));
    assert.deepEqual(after, { "Main.lean": saved["Main.lean"], "Renamed.lean": draft });
    console.log("Passed signed-in filename collisions, draft recovery after rename and saving at the renamed Git revision");
}
