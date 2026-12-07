import assert from "node:assert/strict";
import { exampleBody } from "../src/app/lib/form.js";
import { checkProjectCollaboration, newVisitorContext } from "./project-collaboration.mjs";
import { checkProjectCreation } from "./project-creation.mjs";

export async function checkStarterProject(page, origin) {
    await page.goto(origin + "/app/");
    const welcome = page.getByRole("region", { name: "Start your first project" });
    // Capture the real Git reply before the workbench navigates and Chromium releases its body.
    let head, project;
    await page.route(/\/repo\/[\da-f-]+\/commit$/, async route => {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        ({ head } = await response.json());
        project = new URL(response.url()).pathname.split("/")[2];
        await route.fulfill({ response });
    }, { times: 1 });
    await welcome.getByRole("button", { name: /Try a small example/ }).click();
    await page.waitForURL(url => Boolean(project) && url.searchParams.get("project") === project && url.searchParams.get("eureka") === "1");
    assert.match(head, /^[a-f0-9]{40}$/);
    const snapshot = await reloadProjectFiles(page, "/repo/" + project);
    assert.equal(snapshot.head, head);
    const files = Object.fromEntries(snapshot.files.map(f => [f.path, f.content]));
    assert.deepEqual(Object.keys(files).sort(), ["Demo/Basic.lean", "Demo/Main.lean", "sources/notes.tex"]);
    assert.match(files["Demo/Basic.lean"], /theorem double_add/);
    assert.match(files["Demo/Main.lean"], /import Demo.Basic/);
    assert.match(files["sources/notes.tex"], /Doubling/);
    await page.goto(origin + "/app/files/" + encodeURIComponent("repo:" + project + ":Demo/Main.lean") + "?project=" + project);
    const editor = page.getByRole("textbox", { name: "Lean source" });
    await editor.locator(".cm-line").filter({ hasText: "theorem double_even" }).waitFor();
    assert.equal((await editor.locator(".cm-line").allTextContents()).join("\n").trimEnd(), files["Demo/Main.lean"].trimEnd());
}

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
    await checkProjectCollaboration(page, origin, project, Boolean(environment));
    await page.goto(origin + "/app/?project=" + project);
    const fileMenu = page.getByRole("button", { name: "File", exact: true });
    const source = page.getByRole("textbox", { name: "Lean source", exact: true });
    await page.getByRole("tab", { name: "Main.lean", exact: true }).waitFor();
    await checkPersonalFileSharing(page, origin);
    await page.goto(origin + "/app/?project=" + project);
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

async function checkPersonalFileSharing(page, origin) {
    const menu = page.getByRole("button", { name: "File", exact: true });
    const source = "example : True := trivial\n-- signed-in sharing check";
    await page.getByRole("textbox", { name: "Lean source" }).fill(source);
    await menu.click();
    assert.ok(await page.getByRole("menuitem", { name: "Make public" }).isDisabled());
    await page.getByRole("menuitem", { name: /Save a copy/ }).click();
    const dialog = page.getByRole("dialog", { name: "Save a copy" });
    await dialog.getByLabel("Name", { exact: true }).fill("Sharing check.lean");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    const personal = page.getByRole("tab", { name: "Sharing check.lean", exact: true });
    await personal.waitFor();
    const id = await personal.getAttribute("data-file-id");
    assert.ok(id);
    const reader = await newVisitorContext(page, origin);
    try {
        const signIn = await reader.newPage();
        const allowed = [origin, process.env.EUREKA_TEST_SUPABASE, process.env.EUREKA_TEST_TENANT];
        const link = origin + "/app/files/" + id;
        await signIn.goto(link);
        await signIn.getByRole("link", { name: "Sign in with TACC", exact: true }).click();
        await signIn.getByRole("button", { name: "proof-visitor@example.test", exact: true }).waitFor();
        await signIn.close();
        async function readSharedFile(visible) {
            // Listen on a fresh tab so a request from the preceding navigation cannot satisfy this read.
            const visitor = await reader.newPage();
            const read = visitor.waitForResponse(response => {
                const url = new URL(response.url());
                return url.pathname === "/rest/v1/engine_files" && url.searchParams.get("id") === "eq." + id;
            });
            await visitor.goto(link);
            const reply = await read;
            assert.equal(reply.status(), 200);
            const body = await reply.json();
            const rows = Array.isArray(body) ? body : body ? [body] : [];
            assert.deepEqual(rows.map(row => row.content), visible ? [source] : []);
            if (visible) {
                await visitor.waitForFunction(expected => document.querySelector(".cm-content")?.textContent.includes(expected), "signed-in sharing check");
                await checkReaderEditor(visitor, source);
            }
            await visitor.close();
        }
        await readSharedFile(false);
        for (const visible of [true, false]) {
            const updated = page.waitForResponse(response => response.request().method() === "PATCH" &&
                new URL(response.url()).searchParams.get("id") === "eq." + id);
            await menu.click();
            await page.getByRole("menuitem", { name: visible ? "Make public" : "Make private" }).click();
            assert.ok((await updated).ok());
            await readSharedFile(visible);
            if (visible) {
                const anonymous = await page.context().browser().newContext({ serviceWorkers: "block" });
                try {
                    await anonymous.route(url => !allowed.includes(url.origin), route => route.abort());
                    const signedOut = await anonymous.newPage();
                    await signedOut.goto(link);
                    await signedOut.getByRole("heading", { name: "Sign in to use Eureka", exact: true }).waitFor();
                } finally { await anonymous.close(); }
            }
        }
        console.log("Passed private, public and revoked personal-file reads with two TACC accounts and a signed-out session");
    } finally { await reader.close(); }
}

async function checkReaderEditor(page, sharedSource) {
    const editor = page.getByRole("textbox", { name: "Lean source", exact: true });
    await page.getByText("read-only", { exact: true }).waitFor();
    assert.equal(await editor.getAttribute("contenteditable"), "false");
    assert.equal(await editor.innerText(), sharedSource);
    const symbols = page.getByRole("button", { name: "Ω symbols", exact: true });
    if (await symbols.getAttribute("aria-pressed") !== "true") await symbols.click();
    const insert = page.getByRole("button", { name: /^Insert / }).first();
    assert.ok(await insert.isDisabled());
    await page.getByRole("button", { name: "File", exact: true }).click();
    await page.getByRole("menuitem", { name: "New", exact: true }).click();
    await editor.fill("example : True := trivial");
    await editor.press("End");
    await insert.click();
    const draft = await editor.innerText();
    assert.ok(draft.startsWith("example : True := trivial") && draft.length > "example : True := trivial".length);
    const wrap = page.getByRole("button", { name: "wrap", exact: true });
    const wasWrapped = await wrap.getAttribute("aria-pressed") === "true";
    await wrap.click();
    await page.getByRole("tab", { name: "Sharing check.lean", exact: true }).getByRole("button").first().click();
    assert.equal(await editor.getAttribute("contenteditable"), "false");
    assert.equal(await editor.innerText(), sharedSource);
    assert.ok(await insert.isDisabled());
    assert.equal(await editor.evaluate(el => el.classList.contains("cm-lineWrapping")), !wasWrapped);
    const pending = Promise.withResolvers(), release = Promise.withResolvers();
    const inserts = "**/rest/v1/engine_files*";
    const holdCopy = async route => {
        if (route.request().method() !== "POST") return route.fallback();
        try {
            const response = await route.fetch();
            assert.equal(response.status(), 201);
            pending.resolve(await response.json());
            await release.promise;
            await route.fulfill({ response });
        } catch (error) { pending.reject(error); throw error; }
    };
    await page.route(inserts, holdCopy);
    let copy;
    try {
        const posted = page.waitForRequest(r => r.method() === "POST" && new URL(r.url()).pathname === "/rest/v1/engine_files");
        await page.getByRole("button", { name: "Fork to my files" }).click();
        await posted;
        copy = await pending.promise;
        assert.equal(copy.content, sharedSource);
        assert.equal(copy.is_public, false);
        await page.getByRole("tab", { name: "Untitled.lean", exact: true }).getByRole("button").first().click();
    } finally { release.resolve(); }
    const copiedTab = page.getByRole("tab", { name: copy.name, exact: true });
    await copiedTab.waitFor();
    await page.unroute(inserts, holdCopy);
    assert.equal(await copiedTab.getAttribute("aria-selected"), "false");
    assert.equal(await editor.innerText(), draft);
    assert.equal(await editor.getAttribute("contenteditable"), "true");
    await copiedTab.getByRole("button").first().click();
    const reread = page.waitForResponse(r => r.request().method() === "GET" &&
        new URL(r.url()).searchParams.get("id") === "eq." + copy.id);
    await page.reload();
    const reply = await reread;
    assert.equal(reply.status(), 200);
    const result = await reply.json();
    const rows = Array.isArray(result) ? result : [result];
    assert.deepEqual(rows.map(row => [row.id, row.content, row.is_public]), [[copy.id, sharedSource, false]]);
    await page.waitForFunction(expected => document.querySelector(".cm-content")?.innerText === expected, sharedSource);
    assert.equal(await editor.getAttribute("contenteditable"), "true");
    console.log("Passed a delayed personal fork with the newer draft in focus and the copy read back after reload");
}

async function checkProjectWithEngine(page, origin, environment, source, helper) {
    const prefix = helper + "\n\nexample : ", suffix = " n : Nat, n = n := fun _ => rfl";
    const quantified = prefix + "∀" + suffix;
    await source.fill("");
    await page.keyboard.insertText(prefix);
    const symbols = page.getByRole("button", { name: "Ω symbols", exact: true });
    const alreadyOpen = await symbols.getAttribute("aria-pressed") === "true";
    if (!alreadyOpen) await symbols.click();
    const picker = page.getByRole("region", { name: "Symbol palette" });
    await picker.getByRole("tab", { name: "Logic", exact: true }).click();
    await picker.getByRole("button", { name: /^Insert ∀,/ }).click();
    await page.keyboard.insertText(suffix);
    assert.equal((await source.locator(".cm-line").allTextContents()).join("\n"), quantified);
    if (!alreadyOpen) await picker.getByRole("button", { name: "Hide palette" }).click();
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

    for (const result of await checkBoth(quantified)) {
        assert.equal(result.okay, true, "Lean should accept both files, including the module that imports the open draft");
        assert.deepEqual(result.failed_declarations, []);
        assert.equal(result.info.environment, environment);
    }
    await page.getByText("All 2 files check", { exact: true }).waitFor();
    assert.equal((await source.locator(".cm-line").allTextContents()).join("\n"), quantified);
    console.log("Passed the palette-inserted quantifier through both real Lean project checks");

    const broken = "theorem helper_result : False := by trivial";
    await source.fill(broken);
    await page.getByRole("tab", { name: "Main.lean", exact: true }).getByRole("button").first().click();
    const rejected = await checkBoth(broken);
    for (const result of rejected) {
        assert.equal(result.okay, false, "The broken draft must fail in both modules");
        assert.ok(result.failed_declarations.includes("helper_result"));
    }
    await page.getByText("2 of 2 files did not pass", { exact: true }).waitFor();
    const problems = page.getByRole("region", { name: "Problems" });
    for (const file of ["Helper.lean", "Main.lean"]) {
        await problems.getByText(file, { exact: true }).waitFor();
    }
    // The helper draft is a single ASCII line, so the returned column is also the editor offset.
    const helperError = rejected[1].lean_messages.errors[0];
    const position = /:(\d+):(\d+)(?:-\d+:\d+)?: error:/.exec(helperError);
    assert.ok(position && Number(position[2]) > 0, helperError);
    const heading = problems.getByRole("listitem").filter({ has: page.getByText("Helper.lean", { exact: true }) });
    await heading.locator("xpath=following-sibling::li[1]").getByRole("button").click();
    await page.locator('[role="tab"][aria-selected="true"]').filter({ hasText: "Helper.lean" }).waitFor();
    await page.getByText("Ln 1, Col " + (Number(position[2]) + 1), { exact: true }).waitFor();
    assert.equal(await source.innerText(), broken);
    console.log("Passed signed-in Git project checks for a valid and a broken unsaved dependency");

    const catalog = await (await page.request.get(origin + "/v1/tools")).json();
    const example = exampleBody(catalog.merge);
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitem", { name: "Options for merge" }).click();
    const panel = page.getByRole("form", { name: "merge arguments" });
    await panel.getByRole("button", { name: "Load example" }).click();
    assert.equal(await source.innerText(), example.documents[0]);
    assert.equal(await panel.getByLabel("Document 1", { exact: true }).inputValue(), example.documents[1]);
    // The example uses core Lean declarations. Select the installed fixture worker explicitly.
    await page.getByLabel("Environment", { exact: true }).selectOption(environment);
    const merged = page.waitForResponse(r => r.url() === origin + "/api/v1/merge" && r.request().method() === "POST");
    await panel.getByRole("button", { name: "Run merge" }).click();
    const reply = await merged;
    assert.equal(reply.status(), 200);
    assert.deepEqual(reply.request().postDataJSON().documents, example.documents);
    const result = await reply.json();
    assert.equal(result.info.environment, environment);
    assert.match(result.content, /theorem A\b/);
    assert.match(result.content, /theorem D\b/);
    await panel.getByRole("button", { name: "Close arguments" }).click();
    await page.getByRole("tab", { name: "Helper.lean", exact: true }).getByRole("button").first().click();
    assert.equal(await source.innerText(), broken);
    console.log("Passed the published two-document merge example through the real Lean worker and preserved the project draft");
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

    const { files } = await reloadProjectFiles(page, new URL(repo).pathname);
    for (const [path, content] of [["Helper.lean", firstText], ["Main.lean", secondText]]) {
        assert.equal(files.find(f => f.path === path)?.content, content, path + " in the committed project");
    }
    console.log("Passed a delayed Git save across tabs and reloaded both committed files");
    await restoreProjectVersion(page, repo, earlier, previous,
        { "Helper.lean": firstText, "Main.lean": main });
}

async function reloadProjectFiles(page, repoPath) {
    // The old page may already have a files request in flight after a save or restore.
    const nextFiles = page.waitForEvent("framenavigated", frame => frame === page.mainFrame())
        .then(() => page.waitForRequest(request => new URL(request.url()).pathname === repoPath + "/files" && request.method() === "GET"));
    const [request] = await Promise.all([nextFiles, page.reload()]);
    const response = await request.response();
    assert.equal(response?.status(), 200);
    return response.json();
}

async function restoreProjectVersion(page, repo, earlier, previous, expected) {
    const { origin, pathname: repoPath } = new URL(repo);
    const pid = repoPath.split("/")[2];
    await page.goto(origin + "/app/files/" + encodeURIComponent("repo:" + pid + ":Helper.lean") + "?project=" + pid);
    const historyReply = response => new URL(response.url()).pathname === repoPath + "/log" && response.ok();
    const filteredReply = response => historyReply(response) && new URL(response.url()).searchParams.get("path") === "Helper.lean";
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    const filtered = page.waitForResponse(filteredReply);
    await page.getByRole("checkbox", { name: /only Helper\.lean/ }).check();
    const response = await filtered;
    const { head: seen, commits } = await response.json();
    assert.equal(seen, previous);
    assert.equal(commits[0].commit, earlier);
    const authorization = await response.request().headerValue("authorization");
    const versions = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: "See what changed" }) });
    const restoreUrl = repo + "/restore";
    const clickRestore = async () => {
        const reply = page.waitForResponse(r => r.url() === restoreUrl && r.request().method() === "POST");
        page.once("dialog", dialog => dialog.accept());
        await versions.first().getByRole("button", { name: "Restore this version" }).click();
        return reply;
    };
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    await page.route(restoreUrl, async route => { entered.resolve(); await release.promise; await route.continue(); }, { times: 1 });
    const stale = clickRestore();
    let concurrent, refreshed;
    try {
        await Promise.race([entered.promise, stale]);
        const edit = await page.request.post(repo + "/commit", { headers: { authorization },
            data: { base: seen, changes: [{ path: "Main.lean", content: "-- saved during review\n" }] } });
        assert.equal(edit.status(), 200);
        concurrent = (await edit.json()).head;
        refreshed = page.waitForResponse(async r => filteredReply(r) && (await r.json()).head === concurrent);
    } finally { release.resolve(); }
    const conflict = await stale;
    assert.equal(conflict.request().postDataJSON().base, seen);
    assert.equal(conflict.status(), 409);
    const file = await page.request.get(repo + "/file?path=Main.lean", { headers: { authorization } });
    assert.equal((await file.json()).content, "-- saved during review\n");
    await refreshed;
    const restored = await clickRestore();
    assert.equal(restored.status(), 200);
    assert.deepEqual(restored.request().postDataJSON(), { commit: earlier, base: concurrent });
    const { head, changed } = await restored.json();
    assert.ok(changed && head !== earlier && head !== previous);
    await page.getByRole("checkbox", { name: /only Helper\.lean/ }).uncheck();
    await page.getByText("Restore the version of " + earlier.slice(0, 10), { exact: true }).waitFor();
    const snapshot = await reloadProjectFiles(page, repoPath);
    assert.equal(snapshot.head, head);
    assert.deepEqual(Object.fromEntries(snapshot.files.map(f => [f.path, f.content])), expected);
    console.log("Passed signed-in filtered history, concurrent restore conflict, retry and both restored files");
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
    const quickOpen = async path => {
        await page.keyboard.press("Control+p");
        const picker = page.getByRole("dialog", { name: "Open a project file" });
        const search = picker.getByRole("textbox");
        await search.fill(path);
        const match = picker.getByRole("option").filter({ hasText: "Proof pair" });
        await match.getByText(path, { exact: true }).waitFor();
        assert.equal(await match.getAttribute("aria-selected"), "true");
        await search.press("Enter");
        await page.getByRole("tab", { name: path, selected: true, exact: true }).waitFor();
        await page.waitForURL(url => decodeURIComponent(url.pathname).endsWith(":" + path) && url.searchParams.get("project") === pid);
    };
    const sidebar = page.getByRole("button", { name: "Toggle Explorer" });
    if (await sidebar.getAttribute("aria-pressed") === "true") await sidebar.click();
    await quickOpen("Helper.lean");
    await quickOpen("Main.lean");
    await page.route(url => url.pathname === pathname + "/file" && url.searchParams.has("ref"),
        route => route.fulfill({ status: 503, json: { error: "Snapshot interrupted" } }), { times: 1 });
    const dialog = await history();
    await dialog.getByRole("alert").filter({ hasText: "Snapshot interrupted" }).waitFor();
    await dialog.getByRole("button", { name: "Retry", exact: true }).click();
    await dialog.getByText(/ · latest$/).waitFor();
    assert.ok(await dialog.getByRole("listitem").count() > 1);
    await dialog.getByRole("listitem").nth(1).getByRole("button").click();
    const prior = await dialog.locator("pre code").textContent();
    const restore = dialog.getByRole("button", { name: "Restore into editor" });
    await restore.press("Alt+ArrowRight");
    await page.getByRole("tab", { name: "Main.lean", selected: true, exact: true }).waitFor();
    await restore.click();
    assert.equal((await editor.locator(".cm-line").allTextContents()).join("\n"), prior);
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
    await page.keyboard.press("Alt+ArrowLeft");
    await page.getByRole("tab", { name: "Helper.lean", selected: true, exact: true }).waitFor();
    await page.reload();
    await editor.locator(".cm-line").filter({ hasText: "helper" }).first().waitFor();
    const authorization = await saved.request().headerValue("authorization");
    const other = await page.request.post(repo + "/commit", { headers: { authorization },
        data: { base: head, changes: [{ path: "Main.lean", content: otherDraft }] } });
    assert.equal(other.status(), 200);
    const remote = (await other.json()).head;
    await quickOpen("Main.lean");
    await editor.locator(".cm-line").filter({ hasText: "my unsaved change" }).waitFor();
    const tree = page.waitForResponse(r => new URL(r.url()).pathname === pathname + "/tree" && r.ok());
    await sidebar.click();
    assert.equal((await (await tree).json()).head, remote);
    const conflict = await save();
    assert.equal(conflict.request().postDataJSON().base, head);
    assert.equal(conflict.status(), 409);
    assert.equal((await editor.locator(".cm-line").allTextContents()).join("\n"), localDraft);
    await page.getByRole("treeitem", { name: "Proof pair", exact: true })
        .getByRole("button", { name: "Actions for Main.lean", exact: true }).click();
    page.once("dialog", dialog => dialog.accept());
    const deleting = page.waitForResponse(r => r.url() === repo + "/commit" && r.request().method() === "POST");
    await page.getByRole("menuitem", { name: "Delete…", exact: true }).click();
    const refused = await deleting;
    assert.deepEqual(refused.request().postDataJSON().changes, [{ path: "Main.lean", delete: true }]);
    assert.equal(refused.request().postDataJSON().base, head);
    assert.equal(refused.status(), 409);
    assert.equal((await editor.locator(".cm-line").allTextContents()).join("\n"), localDraft);
    const fromGit = await page.request.get(repo + "/file?path=Main.lean", { headers: { authorization } });
    assert.equal(fromGit.status(), 200);
    const stored = await fromGit.json();
    assert.equal(stored.head, remote);
    assert.equal(stored.content, otherDraft);
    console.log("Passed file history readback and conflicting saves and deletes with the local draft and remote commit intact");
    await checkProjectFileNames(page, repo, pid, authorization);
    await checkProjectPageFiles(page, repo, pid, authorization);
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

async function checkProjectPageFiles(page, repo, pid, authorization) {
    const origin = new URL(repo).origin;
    const projectUrl = origin + "/app/projects/" + pid;
    const filesTab = page.getByRole("tab", { name: /^Files ·/ });
    const add = page.getByRole("button", { name: "Add file", exact: true }).first();
    const dialog = page.getByRole("dialog");
    const headers = { authorization };
    const snapshot = async () => (await page.request.get(repo + "/files", { headers })).json();
    const before = await snapshot();
    await page.goto(projectUrl);
    await filesTab.click();
    const pickerRequest = page.waitForRequest(r => new URL(r.url()).pathname === "/rest/v1/engine_files");
    await add.click();
    const read = await pickerRequest;
    await dialog.getByRole("button", { name: "Cancel" }).click();
    const rest = new URL(read.url());
    assert.equal(rest.hostname, "127.0.0.1");
    const tableUrl = rest.origin + rest.pathname;
    const apiHeaders = { authorization, apikey: await read.headerValue("apikey"), Prefer: "return=representation" };
    const samples = [{ name: "Imported.lean", content: "theorem imported : True := by trivial" },
        { name: "Main.lean", content: "-- name collision" }, { name: "FromExplorer.lean", content: "#check Nat" }];
    const fixture = await page.request.post(tableUrl, { headers: apiHeaders, data: samples });
    assert.equal(fixture.status(), 201);
    const records = await fixture.json();
    const select = name => dialog.locator("label").filter({ has: page.getByText(name, { exact: true }) }).getByRole("checkbox");
    await add.click();
    await select("Imported.lean").check(); await select("Main.lean").check();
    const commit = () => page.waitForResponse(r => r.url() === repo + "/commit" && r.request().method() === "POST", { timeout: 8000 });
    const collision = commit();
    await dialog.getByRole("button", { name: "Add 2 files" }).click();
    assert.equal((await collision).status(), 409);
    assert.equal((await snapshot()).head, before.head);
    await select("Main.lean").uncheck();
    const accepted = commit();
    await dialog.getByRole("button", { name: "Add 1 file" }).click();
    assert.equal((await accepted).status(), 200);
    await dialog.waitFor({ state: "hidden" });

    await add.click();
    await dialog.getByLabel("New file in this project").fill("More/New");
    const created = commit();
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    assert.equal((await created).status(), 200);
    await page.getByRole("tab", { name: "More/New.lean", exact: true }).waitFor();
    const explorer = page.getByRole("navigation", { name: "Explorer" });
    await explorer.getByRole("button", { name: "Actions for FromExplorer.lean", exact: true }).click();
    const copied = commit();
    await page.getByRole("menuitem", { name: "Proof pair", exact: true }).click();
    assert.equal((await copied).status(), 200);
    await checkExplorerSelection(page, repo, explorer);

    await page.goto(projectUrl);
    await filesTab.click();
    for (const name of ["Imported.lean", "More/New.lean", "FromExplorer.lean"]) {
        await page.getByRole("link", { name, exact: true }).waitFor();
    }
    const imported = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: "Imported.lean", exact: true }) });
    page.once("dialog", prompt => prompt.accept());
    const removed = commit();
    await imported.getByRole("button", { name: "Remove from project" }).click();
    assert.equal((await removed).status(), 200);
    const after = Object.fromEntries((await snapshot()).files.map(f => [f.path, f.content]));
    assert.equal(after["FromExplorer.lean"], samples[2].content);
    assert.equal(after["Imported.lean"], undefined);
    for (const file of before.files) assert.equal(after[file.path], file.content);
    const original = await page.request.get(tableUrl + "?id=eq." + records[0].id, { headers: apiHeaders });
    assert.equal((await original.json())[0].content, samples[0].content);
    console.log("Passed atomic Git imports, file creation and removal on the project page and copying from the Explorer");
    await checkSavedFileProject(page, origin, rest.origin, apiHeaders, records, pid);
    await checkProjectCreation(page, origin, rest.origin, apiHeaders, records);
}

async function checkExplorerSelection(page, repo, explorer) {
    const pattern = repo + "/file?**";
    const open = name => explorer.getByRole("tree", { name: "Projects" }).getByRole("treeitem", { name, exact: true }).getByRole("button", { name, exact: true }).click();
    async function whileOpening(check) {
        const fetching = Promise.withResolvers(), finish = Promise.withResolvers();
        const listener = async route => {
            if (new URL(route.request().url()).searchParams.get("path") !== "Imported.lean") return route.continue();
            const response = await route.fetch();
            fetching.resolve(); await finish.promise;
            await route.fulfill({ response });
        };
        await page.route(pattern, listener);
        try {
            await open("Imported.lean");
            await fetching.promise;
            await check(finish.resolve);
        } finally {
            finish.resolve();
            await page.unroute(pattern, listener);
        }
    }
    await whileOpening(async release => {
        await open("FromExplorer.lean");
        await page.getByRole("tab", { name: "FromExplorer.lean", selected: true }).waitFor();
        const finished = page.waitForResponse(r => r.url().startsWith(repo + "/file?") && new URL(r.url()).searchParams.get("path") === "Imported.lean");
        release();
        const response = await finished; await response.finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await page.getByRole("tab", { name: "FromExplorer.lean", selected: true }).count(), 1);
        assert.equal(await page.getByRole("tab", { name: "Imported.lean" }).count(), 0);
    });
    await whileOpening(async release => {
        await page.getByTitle("Ask Eureka about the declaration or lines at the cursor (⌘I)").click();
        const dialog = page.getByRole("dialog", { name: "Ask Eureka" });
        assert.equal(await dialog.count(), 0, "A request cannot target the previous editor while the selected file is loading");
        release();
        await page.getByRole("tab", { name: "Imported.lean", selected: true }).waitFor();
        await dialog.getByRole("button", { name: "this file", exact: true }).click();
        await dialog.getByText("Imported.lean", { exact: true }).waitFor();
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        console.log("Passed opening a workbench request while the selected Git file is loading");
    });
}

async function checkSavedFileProject(page, origin, database, headers, records, gitProject) {
    const api = database + "/rest/v1";
    const created = await page.request.post(api + "/engine_projects", { headers, data: { name: "Saved-file project" } });
    assert.equal(created.status(), 201);
    const [{ id }] = await created.json();
    const edit = (entries, replace = false) => page.request.post(api + "/rpc/engine_edit_project_files", {
        headers, data: { pid: id, entries, replace_selection: replace } });
    const rows = async table => {
        const response = await page.request.get(api + "/" + table + "?project_id=eq." + id +
            (table === "engine_project_files" ? "&order=position" : "&order=id"), { headers });
        assert.equal(response.status(), 200); return response.json();
    };
    const attachments = () => rows("engine_project_files");
    const ids = records.map(f => f.id);
    assert.ok((await edit([{ id: ids[0] }], true)).ok());
    const changes = await Promise.all([edit([{ id: ids[1] }]), edit([{ id: ids[2] }])]);
    assert.ok(changes.every(r => r.ok()));
    assert.deepEqual((await attachments()).map(r => r.position), [0, 1, 2]);
    assert.ok((await edit([{ id: ids[2] }, { id: ids[2] }, { id: ids[0] }], true)).ok());
    const ordered = await attachments(), events = await rows("engine_project_events");
    assert.deepEqual(ordered.map(r => [r.file_id, r.position]), [[ids[2], 0], [ids[0], 1]]);
    // A deleted picker entry makes the entire replacement fail, including its events.
    assert.equal((await edit([{ id: ids[1] }, { id: "00000000-0000-4000-8000-000000000000" }], true)).ok(), false);
    assert.deepEqual(await attachments(), ordered);
    assert.deepEqual(await rows("engine_project_events"), events);

    // A Git file attached to a saved-file project becomes one personal file, even on retry.
    await page.goto(origin + "/app/?project=" + gitProject);
    const explorer = page.getByRole("navigation", { name: "Explorer" });
    const source = explorer.getByRole("tree", { name: "Projects" }).getByRole("treeitem", { name: "FromExplorer.lean", exact: true });
    for (let i = 0; i < 2; i++) {
        await source.getByRole("button", { name: "Actions for FromExplorer.lean" }).click();
        const saved = page.waitForResponse(r => new URL(r.url()).pathname === "/rest/v1/rpc/engine_edit_project_files");
        await page.getByRole("menuitem", { name: "Saved-file project", exact: true }).click();
        assert.ok((await saved).ok());
    }
    const copies = (await attachments()).filter(f => f.source_repo_file === "repo:" + gitProject + ":FromExplorer.lean");
    assert.equal(copies.length, 1);
    const copy = await page.request.get(api + "/engine_files?id=eq." + copies[0].file_id, { headers });
    assert.equal((await copy.json())[0].content, "#check Nat");
    await page.goto(origin + "/app/projects/" + id);
    await page.getByRole("tab", { name: /^Files ·/ }).click();
    await page.getByRole("button", { name: "Add file", exact: true }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("New file in this project").fill("FirstSaved");
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === "/rest/v1/rpc/engine_create_attached_file");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    const savedResponse = await saved;
    assert.ok(savedResponse.ok());
    const newFile = await savedResponse.json();
    await page.getByRole("tab", { name: "FirstSaved.lean", exact: true }).waitFor();
    assert.ok((await attachments()).some(r => r.file_id === newFile.id));
    const versions = await page.request.get(api + "/engine_file_versions?file_id=eq." + newFile.id, { headers });
    assert.equal((await versions.json())[0].content, newFile.content);
    console.log("Passed concurrent appends, ordered replacement, rollback, Git copy retries and initial versions for saved-file projects");
    await checkSharedQuickOpen(page, origin, api, headers, id, newFile);
    await checkDelayedFileLink(page, origin, gitProject, newFile.id);
}

async function checkSharedQuickOpen(page, origin, api, headers, first, file) {
    const second = crypto.randomUUID();
    const response = await page.request.post(api + "/rpc/engine_create_project", { headers, data: {
        pid: second, project_name: "Second proof collection", details: "", env: null, file_ids: [file.id],
    } });
    assert.ok(response.ok());
    await page.goto(origin + "/app/?project=" + first);
    const explorer = page.getByRole("button", { name: "Toggle Explorer" });
    await explorer.waitFor();
    if (await explorer.getAttribute("aria-pressed") === "true") await explorer.click();
    for (const [id, label] of [[second, "Second proof collection"], [first, "Saved-file project"]]) {
        await page.keyboard.press("Control+p");
        const picker = page.getByRole("dialog", { name: "Open a project file" });
        await picker.getByRole("textbox").fill(file.name);
        const options = picker.getByRole("option");
        const chosen = options.filter({ has: page.getByText(label, { exact: true }) });
        await chosen.getByRole("button").waitFor();
        assert.equal(await options.count(), 2);
        await chosen.getByRole("button").click();
        await page.waitForURL(url => url.pathname.endsWith("/" + file.id) && url.searchParams.get("project") === id);
        await page.getByRole("button", { name: "New tab", exact: true }).click();
        const tab = page.getByRole("tab", { name: file.name, exact: true });
        await tab.getByRole("button").first().click();
        assert.equal(new URL(page.url()).searchParams.get("project"), id);
        assert.equal((await page.getByRole("textbox", { name: "Lean source" }).locator(".cm-line").allTextContents()).join("\n"), file.content);
    }
    console.log("Passed keyboard file search and tab return for a saved file attached to two projects");
}

async function checkDelayedFileLink(page, origin, project, linkedId) {
    const isLinked = url => url.pathname === "/rest/v1/engine_files" && url.searchParams.get("id") === "eq." + linkedId;
    const requested = Promise.withResolvers(), release = Promise.withResolvers();
    const hold = async route => {
        const response = await route.fetch();
        requested.resolve(response.status());
        await release.promise;
        await route.fulfill({ response });
    };
    await page.route(isLinked, hold);
    const path = "FromExplorer.lean", repoPath = "/repo/" + project;
    const draft = "#check Nat\nexample : Nat := 7";
    const editor = page.getByRole("textbox", { name: "Lean source" });
    let base;
    try {
        await page.goto(origin + "/app/files/" + linkedId, { waitUntil: "domcontentloaded" });
        assert.equal(await requested.promise, 200);
        await page.keyboard.press("Control+p");
        const picker = page.getByRole("dialog", { name: "Open a project file" });
        await picker.getByRole("textbox").fill(path);
        const opened = page.waitForResponse(r => {
            const url = new URL(r.url());
            return url.pathname === repoPath + "/file" && url.searchParams.get("path") === path;
        });
        await picker.getByRole("option").filter({ has: page.getByText("Proof pair", { exact: true }) }).getByRole("button").click();
        const response = await opened;
        assert.equal(response.status(), 200);
        ({ head: base } = await response.json());
        assert.match(base, /^[a-f0-9]{40}$/);
        await page.getByRole("tab", { name: path, exact: true, selected: true }).waitFor();
        await editor.fill(draft);
        const late = page.waitForResponse(r => isLinked(new URL(r.url())));
        release.resolve();
        await (await late).finished();
        await page.getByText("loading…", { exact: true }).waitFor({ state: "hidden" });
        assert.equal(new URL(page.url()).searchParams.get("project"), project);
        assert.equal(await editor.innerText(), draft);
    } finally {
        release.resolve();
        await page.unroute(isLinked, hold);
    }
    const save = page.waitForResponse(r => new URL(r.url()).pathname === repoPath + "/commit" && r.request().method() === "POST");
    await page.getByRole("button", { name: "File", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Save ⌘S$/ }).click();
    const response = await save;
    assert.equal(response.status(), 200);
    const payload = response.request().postDataJSON();
    assert.equal(payload.base, base);
    assert.deepEqual(payload.changes, [{ path, content: draft }]);
    const { head } = await response.json();
    const snapshot = await reloadProjectFiles(page, repoPath);
    assert.equal(snapshot.head, head);
    assert.equal(snapshot.files.find(f => f.path === path)?.content, draft);
    await page.getByRole("tab", { name: path, exact: true, selected: true }).waitFor();
    assert.equal((await editor.locator(".cm-line").allTextContents()).join("\n"), draft);
    console.log("Passed a delayed file link, switching to a Git draft, saving against its revision and reopening it");
}
