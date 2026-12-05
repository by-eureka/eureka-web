import assert from "node:assert/strict";

export async function checkSignedInProject(page, origin, environment) {
    await page.goto(origin + "/app/projects");
    await page.getByRole("button", { name: "New project", exact: true }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name", { exact: true }).fill("Proof pair");
    await dialog.getByLabel("Environment for analysis").selectOption(environment);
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
