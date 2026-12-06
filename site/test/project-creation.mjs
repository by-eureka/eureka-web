import assert from "node:assert/strict";

// The browser keeps the draft through a database rollback and an interrupted Git reply.
export async function checkProjectCreation(page, origin, database, headers, files) {
    const rest = database + "/rest/v1/";
    const rows = async path => {
        const response = await page.request.get(rest + path, { headers });
        assert.equal(response.status(), 200);
        return response.json();
    };
    const title = "Seeded proof collection";
    const projects = () => rows("engine_projects?name=eq." + encodeURIComponent(title));
    const disposable = await page.request.post(rest + "engine_files", { headers, data: { name: "Gone.lean", content: "#check Nat" } });
    assert.equal(disposable.status(), 201);
    const [gone] = await disposable.json();
    await page.goto(origin + "/app/projects");
    await page.getByRole("button", { name: "New project", exact: true }).first().click();
    const dialog = page.getByRole("dialog");
    const pick = file => dialog.locator("#pick-" + file.id);
    await dialog.getByLabel("Name", { exact: true }).fill(title);
    await pick(files[0]).check();
    await pick(files[2]).check();
    await pick(gone).check();
    const deleted = await page.request.delete(rest + "engine_files?id=eq." + gone.id, { headers });
    assert.ok(deleted.ok());
    const rejected = page.waitForResponse(r => r.request().method() === "POST" && new URL(r.url()).pathname.startsWith("/rest/v1/rpc/") && !r.ok());
    const create = dialog.getByRole("button", { name: "Create", exact: true });
    await create.click();
    await rejected;
    assert.deepEqual(await projects(), [], "a failed selection must not leave an empty project");
    await pick(gone).uncheck();
    await dialog.getByRole("listitem").filter({ has: page.locator("#pick-" + files[2].id) }).getByRole("button", { name: "Move up" }).click();

    const createPath = "/rest/v1/rpc/engine_create_project";
    let committed;
    await page.route(url => url.pathname === createPath, async route => {
        const response = await route.fetch();
        assert.ok(response.ok());
        committed = route.request().postDataJSON();
        await route.fulfill({ status: 503, json: { message: "Database reply interrupted" } });
    }, { times: 1 });
    await create.click();
    await dialog.getByRole("alert").filter({ hasText: "Database reply interrupted" }).waitFor();
    const pending = await projects();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].repo_ready, false);
    assert.equal(pending[0].id, committed.pid);
    const replay = data => page.request.post(database + createPath, { headers, data });
    for (const response of await Promise.all([replay(committed), replay(committed)])) {
        assert.ok(response.ok());
        assert.equal((await response.json()).id, committed.pid);
    }
    assert.equal((await replay({ ...committed, file_ids: [] })).ok(), false);
    let saved;
    const init = /\/repo\/[\da-f-]+\/init$/;
    await page.route(init, async route => {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        saved = await response.json();
        await route.fulfill({ status: 503, json: { error: "The Git reply was interrupted" } });
    }, { times: 1 });
    await create.click();
    await dialog.getByRole("alert").filter({ hasText: "Git reply was interrupted" }).waitFor();
    const [before] = await projects();
    assert.ok(before.repo_ready);
    assert.equal(before.head, saved.head);
    const retry = page.waitForResponse(r => init.test(r.url()));
    await dialog.getByRole("button", { name: "Retry Git setup" }).click();
    assert.deepEqual(await (await retry).json(), saved);
    await dialog.waitFor({ state: "hidden" });
    const projectRows = await projects();
    assert.equal(projectRows.length, 1);
    const [after] = projectRows;
    assert.deepEqual(after, before);
    const attached = await rows("engine_project_files?project_id=eq." + after.id + "&order=position");
    assert.deepEqual(attached.map(r => r.file_id), [files[2].id, files[0].id]);
    const events = await rows("engine_project_events?project_id=eq." + after.id + "&order=id");
    assert.deepEqual(events.map(e => e.type), ["created", "file_added", "file_added"]);
    const repository = async action => {
        const response = await page.request.get(origin + "/repo/" + after.id + "/" + action, { headers });
        assert.equal(response.status(), 200);
        return response.json();
    };
    assert.equal((await repository("log")).commits.length, 1);
    const snapshot = await repository("files");
    assert.equal(snapshot.head, after.head);
    assert.deepEqual(Object.fromEntries(snapshot.files.map(f => [f.path, f.content])),
        Object.fromEntries([files[2], files[0]].map(f => [f.name, f.content])));
    const row = page.getByRole("row").filter({ has: page.getByRole("link", { name: title, exact: true }) });
    await row.getByRole("link", { name: "+ file" }).click();
    await page.getByRole("tab", { name: "Files · 2", selected: true }).waitFor();
    await page.getByRole("link", { name: files[0].name, exact: true }).waitFor();

    const parallel = { ...committed, pid: crypto.randomUUID(), project_name: "Concurrent creation" };
    for (const response of await Promise.all([replay(parallel), replay(parallel)])) {
        assert.ok(response.ok());
        assert.equal((await response.json()).id, parallel.pid);
    }
    const activity = await rows("engine_project_events?project_id=eq." + parallel.pid + "&order=id");
    assert.deepEqual(activity.map(e => e.type), ["created", "file_added", "file_added"]);
    console.log("Passed signed-in project creation through database rollback, Git retry and ordered file readback");
}
