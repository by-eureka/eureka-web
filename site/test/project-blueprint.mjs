import assert from "node:assert/strict";
import { text } from "node:stream/consumers";

export async function checkProjectBlueprint(page, origin, environment) {
    const list = page.waitForRequest(r => new URL(r.url()).pathname === "/rest/v1/engine_projects");
    await page.goto(origin + "/app/projects");
    const request = await list;
    const database = new URL(request.url()).origin;
    assert.equal(new URL(database).hostname, "127.0.0.1");
    const headers = { authorization: await request.headerValue("authorization"), apikey: await request.headerValue("apikey") };
    const pid = crypto.randomUUID();
    const created = await page.request.post(database + "/rest/v1/rpc/engine_create_project", {
        headers, data: { pid, project_name: "Proof snapshots", details: "", env: environment, file_ids: [] },
    });
    assert.ok(created.ok());
    const repository = origin + "/repo/" + pid;
    const init = await page.request.post(repository + "/init", { headers, data: {} });
    assert.equal(init.status(), 200);
    let { head } = await init.json();
    const helperSource = "namespace Snapshot\n\n/-- A proved building block. -/\ntheorem helper : True := True.intro\n\nend Snapshot";
    async function saveAndAnalyze(proof, alreadyAnalyzed, helper = helperSource, { fromExplorer = false, afterClick } = {}) {
        const header = "-- Application module\nimport Lib.Helper\n";
        const source = proof ? [header, "namespace Snapshot", "/-- The result shown in the blueprint. -/\ntheorem result : True := by\n  " + proof,
            "end Snapshot"].join("\n\n") : header;
        const saved = await page.request.post(repository + "/commit", { headers, data: {
            base: head, message: "Update the proof", changes: [{ path: "Main.lean", content: source }, { path: "Lib/Helper.lean", content: helper }],
        } });
        assert.equal(saved.status(), 200);
        head = (await saved.json()).head;
        const projectPage = origin + "/app/projects/" + pid;
        await page.goto(fromExplorer ? origin + "/app/?project=" + pid : projectPage);
        if (fromExplorer) {
            const toggle = page.getByRole("button", { name: "Toggle Explorer", exact: true });
            if (await toggle.getAttribute("aria-pressed") === "false") await toggle.click();
            await page.getByRole("button", { name: "Actions for project Proof snapshots", exact: true }).click();
        } else {
            await page.getByRole("tab", { name: "Files · 2" }).waitFor();
        }
        const inserted = page.waitForResponse(r => r.request().method() === "POST" &&
            new URL(r.url()).pathname === "/rest/v1/engine_project_snapshots" && r.request().postDataJSON()?.project_id === pid);
        if (fromExplorer) await page.getByRole("menuitem", { name: "Analyze", exact: true }).click();
        else await page.getByRole("button", { name: alreadyAnalyzed ? "Analyze again" : "Analyze now", exact: true }).first().click();
        await afterClick?.();
        const reply = await inserted;
        assert.equal(reply.status(), 201);
        if (fromExplorer) await page.getByText("Proof snapshots analysed", { exact: true }).waitFor();
        else await page.getByText("Snapshot taken", { exact: true }).waitFor();
        return reply.json();
    }

    const environments = url => url.origin === origin && url.pathname === "/v1/environments";
    const catalog = Promise.withResolvers();
    const extractEnvironments = [];
    const capture = request => {
        if (request.url() === origin + "/api/v1/extract_decls" && request.method() === "POST") {
            extractEnvironments.push(request.postDataJSON().environment);
        }
    };
    const previousPrefs = await page.evaluate(() => {
        const previous = localStorage.getItem("wb.prefs");
        localStorage.setItem("wb.prefs", JSON.stringify({ ...JSON.parse(previous ?? "{}"), environment: "retired-engine" }));
        return previous;
    });
    await page.route(environments, async route => { await catalog.promise; await route.continue(); });
    page.on("request", capture);
    let initial;
    try {
        initial = await saveAndAnalyze(null, false, helperSource, { afterClick: async () => {
            await page.getByRole("button", { name: "Analysing…", exact: true }).waitFor();
            assert.deepEqual(extractEnvironments, []);
            catalog.resolve();
        } });
        assert.deepEqual(extractEnvironments, [environment, environment]);
    } finally {
        catalog.resolve();
        page.off("request", capture);
        await page.unroute(environments);
        await page.evaluate(previous => {
            if (previous === null) localStorage.removeItem("wb.prefs");
            else localStorage.setItem("wb.prefs", previous);
        }, previousPrefs);
    }
    assert.equal(initial.summary.theorems, 1);
    const unfinished = await saveAndAnalyze("sorry", true);
    assert.equal(unfinished.summary.sorries, 1);
    assert.equal(unfinished.declarations.find(d => d.name === "Snapshot.result").status, "sorry");
    const complete = await saveAndAnalyze("exact helper", true, helperSource, { fromExplorer: true });
    assert.equal(complete.project_id, pid);
    assert.equal(complete.summary.environment, environment);
    assert.equal(complete.summary.proved, 2);
    assert.deepEqual(complete.summary.problems, []);
    assert.deepEqual(complete.declarations.map(d => [d.name, d.file, d.line, d.docstring]).sort(), [
        ["Snapshot.helper", "Lib/Helper.lean", 4, "A proved building block."],
        ["Snapshot.result", "Main.lean", 8, "The result shown in the blueprint."],
    ]);
    assert.deepEqual(complete.declarations.find(d => d.name === "Snapshot.result").local_value_dependencies, ["Snapshot.helper"]);

    await page.goto(origin + "/app/projects/" + pid);
    await page.getByText("2 / 2 proved", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "Graph", exact: true }).click();
    const node = page.getByRole("button", { name: "Snapshot.result, theorem, proved", exact: true });
    await node.focus();
    await node.press("Enter");
    const panel = name => page.getByRole("complementary", { name: "Declaration " + name });
    await panel("Snapshot.result").getByRole("button", { name: "Snapshot.helper", exact: true }).click();
    await panel("Snapshot.helper").getByRole("button", { name: "Close panel" }).click();
    await page.getByRole("tab", { name: "Snapshots · 3" }).click();
    const compare = count => page.getByRole("row").filter({ has: page.getByRole("cell", { name: count, exact: true }) })
        .getByRole("button", { name: "compare", exact: true });
    const initialRead = url => url.pathname === "/rest/v1/engine_project_snapshots" && url.searchParams.get("id") === "eq." + initial.id;
    const release = Promise.withResolvers();
    await page.route(initialRead, async route => {
        const response = await route.fetch();
        await release.promise;
        await route.fulfill({ response });
    });
    try {
        const requested = page.waitForRequest(r => initialRead(new URL(r.url())));
        await compare("1/1").click();
        await requested;
        await compare("1/2").click();
        const change = page.getByText("Newly proved 1", { exact: true });
        await change.waitFor();
        const late = page.waitForResponse(r => initialRead(new URL(r.url())));
        release.resolve();
        const response = await late;
        assert.equal(response.status(), 200);
        await response.finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.ok(await change.isVisible());
        assert.ok(await page.getByText("Added 0", { exact: true }).isVisible());
    } finally {
        release.resolve();
        await page.unroute(initialRead);
    }
    await page.getByRole("tabpanel").getByRole("button", { name: "Snapshot.result", exact: true }).click();
    await panel("Snapshot.result").waitFor();

    async function exported(label) {
        const ready = page.waitForEvent("download");
        await page.getByRole("button", { name: label, exact: true }).click();
        return text(await (await ready).createReadStream());
    }
    const exportedSnapshot = JSON.parse(await exported("Snapshot .json"));
    assert.equal(exportedSnapshot.snapshot.id, complete.id);
    assert.deepEqual(exportedSnapshot.snapshot.declarations, complete.declarations);
    const markdown = await exported("Blueprint .md");
    assert.ok(markdown.includes("2 proved") && markdown.includes("## Main.lean"));
    assert.ok(markdown.includes("Depends on: `Snapshot.helper`"));
    const cycle = await saveAndAnalyze("exact helper", true, "import Main\n\n" + helperSource);
    assert.deepEqual(cycle.declarations, []);
    assert.deepEqual(cycle.summary.problems.map(p => p.file).sort(), ["Lib/Helper.lean", "Main.lean"]);
    await page.getByText("2 analysis problems", { exact: true }).click();
    await page.getByText(/Circular project import: Main → Lib.Helper → Main\./).waitFor();
    console.log("Passed two-module Git revisions through compiled Lean, saved snapshot locations, graph navigation, comparisons, exports and a circular import");
}
