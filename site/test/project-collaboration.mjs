import assert from "node:assert/strict";

const email = "proof-visitor@example.test";

export async function newVisitorContext(page, origin) {
    const context = await page.context().browser().newContext({ serviceWorkers: "block" });
    const tenant = process.env.EUREKA_TEST_TENANT;
    const allowed = [origin, process.env.EUREKA_TEST_SUPABASE, tenant];
    try {
        await context.addCookies([{ name: "eureka_test_account", value: "visitor",
            domain: new URL(tenant).hostname, path: "/v3/oauth2/authorize" }]);
        await context.route("**/*", route => allowed.includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
        return context;
    } catch (error) {
        await context.close();
        throw error;
    }
}

function people(page) {
    return page.getByRole("tab", { name: /^People/ }).click();
}

export async function inviteVisitor(owner) {
    await owner.getByLabel("Email address").fill(email.toUpperCase());
    await owner.getByRole("button", { name: "Invite", exact: true }).click();
    await owner.getByLabel("Role of " + email).waitFor();
}

async function remove(owner) {
    owner.once("dialog", dialog => dialog.accept());
    await owner.getByRole("button", { name: "Remove", exact: true }).click();
}

export async function checkProjectCollaboration(owner, origin, project, realtime) {
    const url = origin + "/app/projects/" + project;
    await owner.goto(url);
    await people(owner);
    await inviteVisitor(owner);
    await owner.getByText("pending", { exact: true }).waitFor();

    // Lose the membership write. A fresh page must show the original member and invitation.
    const removal = "**/rest/v1/rpc/engine_remove_project_member";
    await owner.route(removal, route => route.fulfill({ status: 503, json: { message: "Membership update unavailable" } }), { times: 1 });
    await remove(owner);
    await owner.getByText("Membership update unavailable", { exact: true }).waitFor();
    await owner.reload();
    await people(owner);
    assert.equal(await owner.getByLabel("Role of " + email).inputValue(), "editor");
    await owner.getByRole("tab", { name: /^Activity/ }).click();
    await owner.getByText("invited " + email + " as editor", { exact: false }).waitFor();
    assert.equal(await owner.getByText("removed " + email, { exact: false }).count(), 0,
        "A failed membership removal must not add an activity entry");

    await people(owner);
    const context = await newVisitorContext(owner, origin);
    try {
        const visitor = await context.newPage();
        await visitor.goto(url);
        const [claimed] = await Promise.all([
            visitor.waitForResponse(r => r.url().endsWith("/rest/v1/rpc/engine_claim_memberships")),
            visitor.getByRole("link", { name: "Sign in with TACC", exact: true }).click(),
        ]);
        assert.equal(claimed.status(), 200);
        assert.equal(await claimed.json(), 1);
        await people(visitor);
        await visitor.getByText(/You are an editor here/).waitFor();
        async function refreshIfOffline(page) {
            if (!realtime) { await page.reload(); await people(page); }
        }
        await refreshIfOffline(owner);
        await owner.getByText("pending", { exact: true }).waitFor({ state: "hidden" });

        const note = "Please check the doubling proof before publishing.";
        await visitor.getByLabel("Project note").fill(note);
        await visitor.getByLabel("Kind", { exact: true }).selectOption("todo");
        await visitor.getByRole("button", { name: "Post", exact: true }).click();
        await visitor.getByText(note, { exact: true }).waitFor();
        await refreshIfOffline(owner);
        const entry = owner.getByRole("listitem").filter({ hasText: note });
        await entry.getByRole("button", { name: "Mark done" }).click();
        await entry.getByRole("button", { name: "Reopen" }).waitFor();
        await refreshIfOffline(visitor);
        await visitor.getByRole("listitem").filter({ hasText: note }).getByRole("button", { name: "Reopen" }).waitFor();

        const [changed] = await Promise.all([
            owner.waitForResponse(r => r.url().endsWith("/rest/v1/rpc/engine_set_project_member_role")),
            owner.getByLabel("Role of " + email).selectOption("viewer"),
        ]);
        assert.ok(changed.ok());
        await repeatRequest(owner, changed);
        await refreshIfOffline(visitor);
        await visitor.getByText(/You are a viewer here/).waitFor();
        await owner.getByRole("tab", { name: /^Activity/ }).click();
        const change = owner.getByText("changed " + email + "'s role to viewer", { exact: false });
        await change.waitFor();
        assert.equal(await change.count(), 1);

        visitor.once("dialog", dialog => dialog.accept());
        await visitor.getByRole("button", { name: "Leave", exact: true }).click();
        await visitor.waitForURL(origin + "/app/projects");
        if (!realtime) { await owner.reload(); await owner.getByRole("tab", { name: /^Activity/ }).click(); }
        await owner.getByText("left the project", { exact: false }).waitFor();
        await people(owner);
        await owner.getByRole("tab", { name: "People · 1", exact: true }).waitFor();

        await inviteVisitor(owner);
        const [removed] = await Promise.all([owner.waitForResponse(r => r.url().endsWith("/rest/v1/rpc/engine_remove_project_member")), remove(owner)]);
        assert.ok(removed.ok());
        await repeatRequest(owner, removed);
        await owner.reload();
        await owner.getByRole("tab", { name: /^Activity/ }).click();
        const departed = owner.getByText("removed " + email, { exact: false });
        await departed.waitFor();
        assert.equal(await departed.count(), 1);
        assert.equal(await owner.getByText("left the project", { exact: false }).count(), 1);
        assert.equal(await owner.getByText("invited " + email + " as editor", { exact: false }).count(), 2);
        assert.equal(await change.count(), 1);
        console.log("Passed two-account invitation, claim, note, role change, departure and idempotent membership activity" +
                    (realtime ? " over Realtime" : " after reload"));
    } finally { await context.close(); }
}

async function repeatRequest(page, response) {
    const request = response.request();
    const { authorization, apikey } = await request.allHeaders();
    const replay = await page.request.post(response.url(), { headers: { authorization, apikey }, data: request.postDataJSON() });
    assert.ok(replay.ok(), "Retrying the same membership change must succeed");
}
