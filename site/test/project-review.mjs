import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { inviteVisitor, newVisitorContext } from "./project-collaboration.mjs";
import { checkSourcePassage } from "./source-passage.mjs";

export async function checkProjectReview(page, origin, fixture, environment) {
    const { project, request, base, path, after } = fixture;
    const repo = origin + "/repo/" + project;
    const stopped = environment ? stoppedSubscription(page, project) : null;
    const endpoint = repo + "/requests/" + request;
    await page.goto(origin + "/app/");
    await page.getByRole("link", { name: "Sign in with TACC", exact: true }).click();
    await page.getByRole("button", { name: "File", exact: true }).waitFor();
    await page.goto(origin + "/app/?project=" + project + "&eureka=1");
    const firstReview = page.waitForResponse(r => r.url() === endpoint && r.ok());
    await page.getByRole("button", { name: "Review the changes" }).click();
    const response = await firstReview;
    const headers = { authorization: await response.request().headerValue("authorization") };
    assert.equal((await response.json()).head, base);
    const review = page.getByRole("region", { name: "Review", exact: true });
    const save = async changes => {
        const result = await page.request.post(repo + "/commit", { headers, data: { changes } });
        assert.equal(result.status(), 200);
        return (await result.json()).head;
    };
    const concurrent = fixture.before + "-- collaborator's draft\n";
    const latest = await save([{ path, content: concurrent }]);
    const accept = async (button = "Accept all") => {
        const result = page.waitForResponse(r => r.url() === endpoint + "/accept" && r.request().method() === "POST");
        await review.getByRole("button", { name: button, exact: true }).click();
        return result;
    };
    assert.equal((await accept()).status(), 409);
    await review.getByRole("alert").filter({ hasText: path }).waitFor();
    const getFile = async name => (await (await page.request.get(repo + "/file?path=" + name, { headers })).json()).content;
    assert.equal(await getFile(path), concurrent);
    const reload = page.waitForResponse(r => r.url() === endpoint && r.ok());
    await review.getByRole("button", { name: "Reload review" }).click();
    assert.equal((await (await reload).json()).head, latest);
    const unrelated = "theorem unrelated : True := trivial\n";
    await save([{ path: "Other.lean", content: unrelated }]);
    const changes = review.getByRole("button", { name: "Accept", exact: true });
    await changes.first().waitFor();
    const count = await changes.count();
    await changes.first().press("Enter");
    await changes.nth(count - 1).waitFor({ state: "detached" });
    const linking = page.waitForResponse(r => r.request().method() === "POST" && new URL(r.url()).pathname === "/rest/v1/project_links");
    const accepted = await accept("Keep what I left");
    assert.equal(accepted.status(), 200);
    assert.equal(accepted.request().postDataJSON().base, latest);
    const published = await accepted.json();
    const snapshot = await (await page.request.get(endpoint, { headers })).json();
    assert.equal(snapshot.request.status, "accepted");
    assert.equal(snapshot.request.accepted_commit, published.head);
    const acceptedText = await getFile(path);
    assert.equal(acceptedText, after);
    if (environment) {
        const verdict = await page.request.post(origin + "/api/v1/verify_proof", {
            headers, data: { environment, formal_statement: fixture.before, content: acceptedText },
        });
        assert.equal(verdict.status(), 200);
        assert.equal((await verdict.json()).okay, true);
        console.log("Compiled Lean verified the accepted Git file against the original request");
    }
    assert.equal(await getFile("Other.lean"), unrelated);
    const inserted = await linking;
    assert.equal(inserted.status(), 201);
    const url = new URL(inserted.url());
    url.search = new URLSearchParams({ request_id: "eq." + request, select: "project_id,source_path,start_offset,end_offset,quote,label,decl,path" });
    const stored = await page.request.get(url.href, { headers: { ...headers, apikey: await inserted.request().headerValue("apikey") } });
    assert.equal(stored.status(), 200);
    assert.deepEqual(await stored.json(), [{ project_id: project, source_path: fixture.source.path,
        start_offset: fixture.source.start, end_offset: fixture.source.end, quote: fixture.source.quote,
        label: fixture.source.label, decl: "Paper.claim", path: fixture.linked }]);
    await page.goto(origin + "/app/?project=" + project);
    await page.getByRole("tab", { name: "Sources", exact: true }).click();
    await page.getByRole("tabpanel").getByRole("button", { name: "review.tex", exact: true }).click();
    await page.getByRole("button", { name: "Paper.claim", exact: true }).click();
    await page.getByRole("tab", { name: fixture.linked, selected: true }).waitFor();
    const expectedLine = fixture.formalized.split("\n").lastIndexOf("theorem claim : True := trivial") + 1;
    await page.getByText("Ln " + expectedLine + ", Col 1", { exact: true }).waitFor();
    if (environment) {
        const compiled = await page.request.post(origin + "/api/v1/check", { headers, data: { environment, content: await getFile(fixture.linked) } });
        assert.equal(compiled.status(), 200);
        assert.equal((await compiled.json()).okay, true);
    }
    console.log("Passed persisted passage link, same-name declaration navigation and accepted source readback");
    await checkThreadReply(page, repo, headers, snapshot.request, stopped);
    await checkSourcePassage(page, origin, project, headers, path);
    await checkDelayedAsk(page, origin, project, path, headers);
    console.log("Passed worker suggestion delivery, stale review, reload and Git acceptance in signed-in Chromium");
}

async function checkDelayedAsk(page, origin, project, path, headers) {
    const repo = origin + "/repo/" + project;
    const endpoint = repo + "/requests";
    const file = encodeURIComponent(`repo:${project}:${path}`);
    await page.goto(`${origin}/app/files/${file}?project=${project}`);
    await page.getByRole("tab", { name: path.split("/").at(-1), selected: true }).waitFor();
    const eureka = page.getByRole("tab", { name: "Eureka", exact: true });
    const open = page.getByTitle("Ask Eureka about the declaration or lines at the cursor (⌘I)");
    const draft = page.getByRole("dialog", { name: "Ask Eureka" });
    const prompt = "Review the saved theorem.";
    const followUp = "Draft a separate corollary here.";
    const received = Promise.withResolvers(), release = Promise.withResolvers();
    const hold = async route => {
        try {
            const response = await route.fetch();
            assert.equal(response.status(), 200);
            received.resolve(await response.json());
            await release.promise;
            await route.fulfill({ response });
        } catch (error) {
            received.reject(error);
            throw error;
        }
    };
    await page.route(endpoint, hold, { times: 1 });
    try {
        await open.click();
        await draft.getByRole("button", { name: "Review", exact: true }).click();
        const input = draft.getByRole("textbox");
        await input.fill(prompt);
        await input.press("Control+Enter");
        const accepted = await received.promise;
        assert.equal(accepted.workflow, "review");
        assert.equal(accepted.prompt, prompt);
        assert.ok(accepted.job_id);

        await draft.getByRole("button", { name: "Dismiss", exact: true }).click();
        await open.click();
        await draft.getByRole("button", { name: "Draft here", exact: true }).click();
        await draft.getByRole("textbox").fill(followUp);
        const delivered = page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST");
        release.resolve();
        await (await delivered).finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

        assert.equal(await draft.getByRole("textbox").inputValue({ timeout: 2500 }), followUp);
        assert.equal(await eureka.getAttribute("aria-selected"), "false");
        const persisted = await page.request.get(`${endpoint}/${accepted.id}`, { headers });
        assert.equal(persisted.status(), 200);
        const { request } = await persisted.json();
        assert.equal(request.job_id, accepted.job_id);
        assert.equal(request.prompt, prompt);
        await draft.getByRole("button", { name: "Cancel", exact: true }).click();
        await eureka.click();
        await page.getByText(prompt, { exact: true }).waitFor();
    } finally {
        release.resolve();
        await page.unroute(endpoint, hold);
    }
    console.log("Passed a delayed project submission without losing the new Ask Eureka draft");
}

function stoppedSubscription(page, project) {
    // Observe the workbench's own subscription on the disposable Realtime service.
    const result = Promise.withResolvers();
    page.on("websocket", socket => {
        if (!new URL(socket.url()).pathname.endsWith("/realtime/v1/websocket")) return;
        socket.on("framereceived", ({ payload }) => {
            if (typeof payload !== "string") return;
            const frame = JSON.parse(payload);
            const [, , topic, event, packet] = frame;
            if (topic !== "realtime:project-" + project || event !== "postgres_changes") return;
            const change = packet.data;
            if (change.table === "project_requests" && change.record?.status === "cancelled") result.resolve(change.record.id);
        });
    });
    return result.promise;
}

async function checkThreadReply(page, repo, headers, root, stopped) {
    await page.getByRole("tab", { name: "Eureka", exact: true }).click();
    const thread = page.getByRole("listitem").filter({ has: page.locator('a[href$="/' + root.job_id + '"]') });
    const reply = thread.getByRole("textbox", { name: "Reply to this thread" });
    const prompt = "Try a shorter proof in the same file.";
    await reply.fill(prompt);
    const posted = page.waitForResponse(r => r.request().method() === "POST" && r.url() === repo + "/requests");
    await thread.getByRole("button", { name: "Send", exact: true }).click();
    const response = await posted;
    assert.equal(response.status(), 200);
    const { id, job_id } = await response.json();
    const endpoint = repo + "/requests/" + id;
    await thread.getByText(prompt, { exact: true }).waitFor();
    await checkSharedJobStop(page, repo, job_id, async () => {
        const stop = page.waitForResponse(r => r.url() === endpoint + "/cancel" && r.request().method() === "POST");
        await thread.getByRole("button", { name: "Stop", exact: true }).click();
        assert.equal((await stop).status(), 200);
        await thread.getByText("Stopped", { exact: true }).waitFor({ timeout: 20000 });
    });
    await reply.waitFor();
    const saved = await page.request.get(endpoint, { headers });
    assert.equal(saved.status(), 200);
    const { request } = await saved.json();
    assert.ok(job_id);
    assert.equal(request.job_id, job_id);
    assert.equal(request.parent_id, root.id);
    assert.equal(request.branch, root.branch);
    assert.equal(request.base_commit, root.base_commit);
    assert.deepEqual(request.scope, root.scope);
    assert.equal(request.status, "cancelled");
    if (stopped) {
        assert.equal(await Promise.race([stopped, delay(15000, null, { ref: false })]), id,
            "Expected the terminal request on the project's Realtime subscription");
        console.log("Passed Realtime delivery of the cancelled project request");
    }
    console.log("Passed signed-in Git follow-up, worker cancellation and live thread readback");
}

// An owner can leave the confirmation dialog open while the worker finishes from another tab.
async function checkSharedJobStop(page, repo, jobId, stopFromThread) {
    const { origin, pathname } = new URL(repo);
    const projectUrl = origin + "/app/projects/" + pathname.split("/").at(-1);
    const jobUrl = origin + "/app/prove/" + jobId;
    const owner = await page.context().newPage();
    const visitorContext = await newVisitorContext(page, origin);
    try {
        await owner.goto(projectUrl);
        await owner.getByRole("tab", { name: /^People/ }).click();
        await inviteVisitor(owner);
        const visitor = await visitorContext.newPage();
        await visitor.goto(projectUrl);
        await visitor.getByRole("link", { name: "Sign in with TACC", exact: true }).click();
        await visitor.getByRole("tab", { name: /^People/ }).click();
        await visitor.getByText(/You are an editor here/).waitFor();
        await visitor.goto(jobUrl);
        await visitor.getByText(/Waiting for a prover slot/).waitFor();
        assert.equal(await visitor.getByRole("button", { name: "Stop", exact: true }).count(), 0);

        await owner.goto(jobUrl);
        const confirmation = owner.waitForEvent("dialog");
        const click = owner.getByRole("button", { name: "Stop", exact: true }).click();
        const dialog = await confirmation;
        let patch;
        try {
            assert.equal(dialog.message(), "Remove this job from the queue?");
            await stopFromThread();
            patch = owner.waitForResponse(r => r.request().method() === "PATCH" &&
                new URL(r.url()).pathname === "/rest/v1/jobs" && new URL(r.url()).searchParams.get("id") === "eq." + jobId);
        } finally {
            await dialog.accept();
            await click;
        }
        const result = await patch;
        assert.equal(result.status(), 200);
        assert.deepEqual(await result.json(), [], "Postgres must acknowledge zero updates to the finished job");
        await owner.getByText("Stopped", { exact: true }).waitFor();
        await visitor.reload();
        await visitor.getByText("Stopped", { exact: true }).waitFor();
        console.log("Passed shared proof readback and a stop confirmed after the worker had already finished");
    } finally {
        await visitorContext.close();
        await owner.close();
    }
}
