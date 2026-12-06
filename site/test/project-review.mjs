import assert from "node:assert/strict";
import { checkSourcePassage } from "./source-passage.mjs";

export async function checkProjectReview(page, origin, fixture, environment) {
    const { project, request, base, path, after } = fixture;
    const repo = origin + "/repo/" + project;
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
    const latest = await save([{ path, content: "-- collaborator's draft\n" }]);
    const accept = async () => {
        const result = page.waitForResponse(r => r.url() === endpoint + "/accept" && r.request().method() === "POST");
        await review.getByRole("button", { name: "Accept all" }).click();
        return result;
    };
    assert.equal((await accept()).status(), 409);
    await review.getByRole("alert").filter({ hasText: path }).waitFor();
    const getFile = async name => (await (await page.request.get(repo + "/file?path=" + name, { headers })).json()).content;
    assert.equal(await getFile(path), "-- collaborator's draft\n");
    const reload = page.waitForResponse(r => r.url() === endpoint && r.ok());
    await review.getByRole("button", { name: "Reload review" }).click();
    assert.equal((await (await reload).json()).head, latest);
    await save([{ path: "Other.lean", content: "-- unrelated edit\n" }]);
    const accepted = await accept();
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
    assert.equal(await getFile("Other.lean"), "-- unrelated edit\n");
    await checkSourcePassage(page, origin, project, headers, path);
    console.log("Passed worker suggestion delivery, stale review, reload and Git acceptance in signed-in Chromium");
}
