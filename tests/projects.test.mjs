import assert from "node:assert/strict";
import { test } from "node:test";
import { auth, loadPortalModule, transport } from "./portal-data.mjs";

const p = await loadPortalModule("app/data/projects.js");
const explorer = await loadPortalModule("app/data/explorer.js");
const repo = await loadPortalModule("app/data/repo.js");
const owner = { id: "owner", email: "Owner@Example.test" };
const project = { id: "p", name: "Geometry", user_id: owner.id };
const failed = (status = 400) => Response.json({ message: "unavailable", error: "unavailable" }, { status });

test("project creation, init and renaming record only the events that took place", async t => {
    auth.session = { user: owner };
    let offline = false;
    const requests = transport(t, ({ method, path, body, query }) => {
        if (path.endsWith("/init")) return offline ? failed(503) : Response.json({ head: "initial" });
        if (path.endsWith("/engine_project_events") || method === "DELETE") return new Response(null, { status: 204 });
        if (path.endsWith("/rpc/engine_create_project")) return Response.json({ ...project, id: body.pid, name: body.project_name });
        if (method === "PATCH") return Response.json({ ...project, ...body });
        return Response.json(query.get("id") ? [project] : [project, { id: "second" }]);
    });
    assert.equal((await p.listProjects()).length, 2);
    assert.equal(requests[0].query.get("order"), "updated_at.desc");
    assert.deepEqual(await p.getProject("p"), project);
    const created = await p.createProject({ name: project.name });
    assert.equal(created.head, "initial"); assert.equal(created.repo_ready, true);
    const seeded = await p.createProject({ name: "Later", environment: "core", description: "notes" }, { id: "same-draft", fileIds: ["b", "a"], init: false });
    const inserts = requests.filter(r => r.path.endsWith("/rpc/engine_create_project"));
    assert.deepEqual(inserts[1].body, { pid: "same-draft", project_name: "Later", details: "notes", env: "core", file_ids: ["b", "a"] });
    assert.ok(inserts[0].body.pid);
    assert.equal(seeded.repo_ready, undefined);
    offline = true;
    t.mock.method(console, "warn", () => {});
    await assert.rejects(p.startRepository(seeded), e => e.status === 503);
    assert.equal((await p.createProject({ name: "Offline welcome" })).name, "Offline welcome");
    await p.updateProject("p", { name: "Changed" }, { previousName: project.name });
    await p.updateProject("p", { name: "Changed" }, { previousName: "Changed" });
    await p.updateProject("p", { name: "Unknown" });
    await p.updateProject("p", { environment: "next" });
    await p.deleteProject("p");
    const events = requests.filter(r => r.path.endsWith("/engine_project_events"));
    assert.deepEqual(events.map(r => r.body.type), ["renamed"]);
    assert.deepEqual(events.at(-1).body.payload, { from: project.name, to: "Changed" });
    assert.equal(requests.at(-1).method, "DELETE");
});

test("Git projects read from the same revision and legacy projects preserve position and missing-file handling", async t => {
    let state = "ready";
    transport(t, ({ path }) => {
        if (path.endsWith("/files")) {
            if (state === "absent") return failed(404);
            if (state === "down") return failed(503);
            return Response.json({ head: state === "ready" ? "commit" : null, owner: owner.id,
                files: [{ path: "Main.lean", content: "proof" }, { path: "sources/note.md", content: "notes" }] });
        }
        return Response.json(state === "empty" ? null : [{ engine_files: null }, { position: 4, engine_files: { id: "saved" } }]);
    });
    const [lean] = await p.projectFiles("p");
    assert.equal(lean.repo.head, "commit"); assert.equal(lean.content, "proof");
    assert.deepEqual((await p.projectFiles("p", { all: true })).map(f => [f.name, f.position]), [["Main.lean", 0], ["sources/note.md", 1]]);
    for (state of ["new", "absent"]) assert.deepEqual(await p.projectFiles("p"), [{ id: "saved", position: 4 }]);
    state = "empty"; assert.deepEqual(await p.projectFiles("p"), []);
    state = "down"; await assert.rejects(p.projectFiles("p"), e => e.status === 503);
});

test("file transfers use a pinned Git source and put one create-only commit on the chosen destination", async t => {
    let available = true;
    const calls = transport(t, ({ path, query, body }) => {
        if (path.endsWith("/file")) { assert.equal(query.get("ref"), "from-head"); return Response.json({ head: "from-head", content: "git text" }); }
        if (path.endsWith("/engine_files")) return Response.json(available ? [{ id: "saved", name: "Intro", content: "saved text" }] : []);
        if (path.endsWith("/commit")) return Response.json({ head: "new-head" });
        if (path.endsWith("/engine_create_attached_file")) return Response.json({ id: "created", name: body.filename });
        return new Response(null, { status: 204 });
    });
    const gitFile = { id: repo.repoId("from", "Books/Notes.md"), name: "Books/Notes.md", repo: { pid: "from", path: "Books/Notes.md", head: "from-head" } };
    const saved = { id: "saved", name: "Intro" };
    await p.addSelectedFiles({ id: "to", repo: true }, []);
    assert.equal(calls.length, 0);
    await p.addSelectedFiles({ id: "to", repo_ready: true }, [saved, gitFile]);
    assert.deepEqual(calls.at(-1).body.changes, [{ path: "Intro.lean", content: "saved text", create: true },
        { path: gitFile.name, content: "git text", create: true }]);
    await p.addSelectedFiles({ id: "legacy", repo_ready: false }, [saved, gitFile]);
    assert.deepEqual(calls.at(-1).body, { pid: "legacy", replace_selection: false,
        entries: [{ id: "saved" }, { source: gitFile.id, name: gitFile.name, content: "git text" }] });
    await p.addSelectedFiles({ id: "legacy" }, [saved]);
    assert.deepEqual(calls.at(-1).body.entries, [{ id: "saved" }]);
    await p.setProjectFiles("legacy", ["a", "b"]);
    assert.deepEqual(calls.at(-1).body, { pid: "legacy", entries: [{ id: "a" }, { id: "b" }], replace_selection: true });
    assert.equal((await p.createAttachedFile("legacy", { name: "New.lean", content: "", environment: "core" })).id, "created");
    const fresh = await p.createProjectFile("to", "New.lean", "#check Nat");
    assert.equal(fresh.repo.head, "new-head");
    assert.deepEqual(calls.at(-1).body.changes, [{ path: "New.lean", content: "#check Nat", create: true }]);
    available = false;
    const commits = calls.filter(r => r.path.endsWith("/commit")).length;
    await assert.rejects(p.addSelectedFiles({ id: "to", repo: true }, [saved]), /Could not read Intro/);
    assert.equal(calls.filter(r => r.path.endsWith("/commit")).length, commits);
});

test("snapshot reads find the newest record even when another project fills the first page", async t => {
    let empty = false;
    const requests = transport(t, ({ path, query }) => {
        if (empty) return Response.json(null);
        if (path.endsWith("/engine_project_files")) return Response.json([{ project_id: "A" }, { project_id: "A" }, { project_id: "B" }]);
        if (query.has("id")) return Response.json([{ id: "one" }]);
        if (query.get("project_id") === "eq.missing") return Response.json([]);
        if (query.get("project_id")?.startsWith("eq.")) return Response.json([{ id: "older", project_id: "B" }]);
        return Response.json(Array.from({ length: 500 }, (_, id) => ({ id, project_id: "A" })));
    });
    assert.equal((await p.latestSummaries([])).size, 0); assert.equal((await p.fileCounts([])).size, 0);
    assert.equal(requests.length, 0);
    const summaries = await p.latestSummaries(["A", "B", "missing"]);
    assert.equal(summaries.get("A").id, 0); assert.equal(summaries.get("B").id, "older");
    assert.equal(summaries.has("missing"), false);
    assert.equal((await p.latestSnapshot("B")).id, "older");
    assert.equal((await p.getSnapshot("one")).id, "one");
    assert.equal((await p.listSnapshots("B")).length, 1);
    assert.equal(requests.at(-1).query.get("limit"), "50");
    assert.deepEqual(Object.fromEntries(await p.fileCounts(["A", "B"])), { A: 2, B: 1 });
    empty = true;
    assert.deepEqual(await p.listProjects(), []); assert.deepEqual(await p.listSnapshots("A", 2), []);
    assert.equal((await p.latestSummaries(["A"])).size, 0); assert.equal((await p.fileCounts(["A"])).size, 0);
});

test("storage failures propagate to callers without a successful activity event", async t => {
    auth.session = { user: owner };
    const calls = transport(t, () => failed());
    for (const op of [() => p.listProjects(), () => p.getProject("p"), () => p.createProject({ name: "X" }),
        () => p.updateProject("p", {}), () => p.deleteProject("p"), () => p.setProjectFiles("p", []),
        () => p.addProjectFiles("p", ["x"]), () => p.createAttachedFile("p", { name: "x", content: "" }),
        () => p.removeProjectFile("p", "x"), () => p.listSnapshots("p"), () => p.latestSnapshot("p"),
        () => p.getSnapshot("s"), () => p.latestSummaries(["p"]), () => p.fileCounts(["p"])]) {
        await assert.rejects(op(), e => e.message === "unavailable");
    }
    assert.equal(calls.some(r => r.path.endsWith("/engine_project_events")), false);
});

test("detaching a saved file leaves it readable and records which project lost the attachment", async t => {
    auth.session = { user: owner };
    const calls = transport(t, () => new Response(null, { status: 204 }));
    await p.removeProjectFile("p", "saved", "Notes.lean");
    assert.equal(calls[0].path, "/rest/v1/engine_project_files");
    assert.deepEqual(Object.fromEntries(calls[0].query), { project_id: "eq.p", file_id: "eq.saved" });
    assert.deepEqual(calls[1].body.payload, { file_id: "saved", name: "Notes.lean" });
});

test("Explorer combines owned and shared projects, Git trees, loose files and ordered saved attachments", async t => {
    let state = "normal";
    const published = { id: "public", user_id: "stranger", name: "Public" };
    const shared = { id: "g", user_id: "collaborator", name: "Git", repo_ready: true };
    const calls = transport(t, ({ path }) => {
        if (path.endsWith("/tree")) return state === "no-tree" ? failed(503) : Response.json({ head: "git-head", files: [{ path: "X.lean", size: 4 }] });
        if (path.endsWith("/engine_projects")) return Response.json(state === "empty" ? [published] : [project, shared, published]);
        if (path.endsWith("/engine_project_members")) return Response.json([{ project_id: "g", role: "editor" }]);
        if (path.endsWith("/engine_files")) return Response.json([{ id: "a", user_id: "owner" }, { id: "b", user_id: "owner" }, { id: "c", user_id: "someone" }]);
        if (path.endsWith("/engine_project_snapshots")) return Response.json([{ project_id: "p", summary: { proved: 1 } }]);
        if (state === "failed") return failed();
        return Response.json(state === "null" ? null : [{ project_id: "unknown" }, { project_id: "p", engine_files: null },
            { project_id: "p", file_id: "a", engine_files: { id: "a", name: "Old" }, position: 3 }]);
    });
    auth.session = null; assert.deepEqual(await explorer.loadExplorer(), { projects: [], files: [] }); assert.equal(calls.length, 0);
    auth.session = { user: owner };
    const loaded = await explorer.loadExplorer();
    assert.deepEqual(loaded.projects.map(x => [x.id, x.role]), [["p", "owner"], ["g", "editor"]]);
    assert.deepEqual(loaded.projects[0].files, [{ id: "a", name: "Old", position: 3 }]);
    assert.equal(loaded.projects[0].summary.proved, 1);
    assert.equal(loaded.projects[1].files[0].repo.head, "git-head");
    assert.deepEqual(loaded.files.map(f => f.id), ["b"]);
    state = "no-tree"; t.mock.method(console, "warn", () => {}); assert.equal((await explorer.loadExplorer()).projects[1].files.length, 0);
    state = "null"; assert.equal((await explorer.loadExplorer()).projects[0].files.length, 0);
    state = "empty"; assert.deepEqual((await explorer.loadExplorer()).projects, []);
    state = "failed"; await assert.rejects(explorer.loadExplorer(), e => e.message === "unavailable");
});

test("Explorer tree ordering, status dots and filter scores distinguish exact and fuzzy matches", () => {
    const names = ["Zoo.lean", "Pkg/Two.lean", "Pkg/One.lean", "Pkg"];
    const tree = explorer.toTree(names.map((name, id) => ({ name, id })));
    assert.deepEqual(tree.map(n => [n.name, n.file?.id]), [["Pkg", undefined], ["Pkg", 3], ["Zoo.lean", 0]]);
    assert.deepEqual(tree[0].children.map(f => f.path), ["Pkg/One.lean", "Pkg/Two.lean"]);
    const summary = { by_file: { ok: {}, pending: { sorries: 1 }, bad: { errors: 1, sorries: 2 }, worse: { errors: 3 } } };
    assert.deepEqual(["none", "ok", "pending", "bad", "worse"].map(n => explorer.fileStatus(summary, n).label), ["not analysed", "ok", "1 sorry", "1 error", "3 errors"]);
    assert.deepEqual(["", " pkg ", "two", "pkw", "zz"].map(q => explorer.fuzzy("Pkg/Two", q)), [1, 4, 3, 1, 0]);
});

test("analysis records the checked revision, progress and newly proved declarations", async t => {
    const file = { id: "main", name: "Main.lean", updated_at: "2026-04-01", content: "theorem demo : True := trivial" };
    const progress = [];
    const calls = transport(t, ({ path, method, body }) => {
        if (path.startsWith("/api/")) {
            assert.deepEqual(body, { content: file.content, environment: "core" });
            if (path.endsWith("/extract_decls")) return Response.json({ content: file.content, documents: {
                demo: { kind: "theorem", line_pos: 1, end_line_pos: 1, declaration: file.content },
            } });
            return Response.json({ content: file.content, lean_messages: {} });
        }
        if (path.endsWith("/engine_project_snapshots")) return Response.json(method === "GET"
            ? [{ declarations: [{ name: "demo", file: file.name, status: "sorry" }] }] : { ...body, id: "new" });
        if (method === "PATCH") return Response.json({ ...project, ...body });
        return new Response(null, { status: 204 });
    });
    const snap = await p.analyzeProject(project, [file], "core", step => progress.push(step));
    assert.deepEqual(progress, ["extract_decls", "check"].map(step => ({ index: 0, total: 1, file: file.name, step })));
    assert.deepEqual(snap.summary.files, [{ id: file.id, name: file.name, updated_at: file.updated_at }]);
    assert.deepEqual(snap.summary.problems, []); assert.equal(snap.summary.proved, 1);
    assert.equal(snap.declarations[0].file_id, file.id);
    assert.deepEqual(calls.filter(r => r.path.endsWith("/engine_project_events")).map(r => [r.body.type, r.body.payload]), [
        ["proved", { name: "demo", file: file.name }],
        ["analyzed", { declarations: 1, theorems: 1, proved: 1, sorries: 0, errors: 0, environment: "core", snapshot_id: "new" }],
    ]);
});

test("snapshot analysis resolves local imports and attributes declarations and messages to their original files", async t => {
    const helper = { id: "lib", name: "Lib/Helper.lean", content: "theorem helper : True := True.intro" };
    const main = { id: "main", name: "Main.lean", content: "-- application\r\npublic import Lib.Helper\r\n\r\n/-- The application. -/\r\ntheorem answer : True := helper" };
    const cycle = { id: "cycle", name: "Cycle.lean", content: "import Cycle\nexample : True := trivial" };
    const headersOnly = { id: "imports", name: "Imports.lean", content: "import Lib.Helper\n" };
    const calls = transport(t, ({ path, method, body }) => {
        if (path.startsWith("/api/")) {
            const content = "import Init\n" + body.content.replaceAll("\r\n", "\n");
            const documents = {};
            for (const [index, line] of content.split("\n").entries()) {
                if (line.startsWith("theorem ")) {
                    const name = line.split(" ")[1];
                    documents[name] = { kind: "theorem", line_pos: index + 1, end_line_pos: index + 1,
                        local_value_dependencies: name === "answer" ? ["helper"] : [] };
                }
            }
            if (path.endsWith("/extract_decls")) return Response.json({ content, documents });
            const line = documents.answer?.line_pos;
            return Response.json({ content, lean_messages: { warnings: line ? [`-:${line}:0: warning: unused in proof`] : [] } });
        }
        if (path.endsWith("/engine_project_snapshots")) return Response.json(method === "GET" ? [] : { ...body, id: "blueprint" });
        if (method === "PATCH") return Response.json(project);
        return new Response(null, { status: 204 });
    });
    const result = await p.analyzeProject(project, [main, helper, cycle, headersOnly], "core");
    const toolCalls = calls.filter(c => c.path.startsWith("/api/"));
    assert.equal(toolCalls.length, 6);
    for (const call of toolCalls.slice(0, 2)) {
        assert.ok(call.body.content.includes(helper.content));
        assert.ok(!call.body.content.includes("import Lib.Helper"));
    }
    assert.deepEqual(result.declarations.map(d => [d.name, d.file_id, d.line, d.end_line, d.warnings]), [
        ["answer", "main", 5, 5, 1], ["helper", "lib", 1, 1, 0],
    ]);
    assert.equal(result.declarations[0].docstring, "The application.");
    assert.deepEqual(result.declarations[0].local_value_dependencies, ["helper"]);
    assert.equal(result.summary.theorems, 2);
    assert.equal(result.summary.by_file["Imports.lean"].declarations, 0);
    assert.deepEqual(result.summary.problems, [{ file: "Cycle.lean", step: "imports", message: "Circular project import: Cycle → Cycle." }]);
});

test("analysis preserves per-file engine failures and propagates snapshot storage failures", async t => {
    let writable = true;
    const files = ["Bad.lean", "Offline.lean"].map(name => ({ id: name, name, content: name }));
    const requests = transport(t, ({ path, method, body }) => {
        if (path.endsWith("/extract_decls")) return Response.json(body.content === "Bad.lean" ? { user_error: "parse failed" } : { documents: {} });
        if (path.endsWith("/check")) {
            if (body.content === "Offline.lean") throw new TypeError("offline");
            return Response.json({ internal_error: "compiler failed" });
        }
        if (path.endsWith("/engine_project_snapshots")) return method === "GET" ? Response.json([]) :
            writable ? Response.json({ ...body, id: "partial" }) : failed();
        if (method === "PATCH") return Response.json(project);
        return new Response(null, { status: 204 });
    });
    const result = await p.analyzeProject(project, files, "core");
    assert.deepEqual(result.summary.problems.map(r => [r.file, r.step, r.message]), [
        ["Bad.lean", "check", "compiler failed"], ["Bad.lean", "extract_decls", "parse failed"],
        ["Offline.lean", "check", "Could not reach the engine. Check your connection and try again."],
    ]);
    writable = false;
    await assert.rejects(p.analyzeProject(project, [], "core"), e => e.message === "unavailable");
    assert.equal(requests.filter(r => r.path.endsWith("/engine_project_events")).length, 1);
});

test("cancelling a check or a pending snapshot lookup leaves the last saved analysis intact", async t => {
    let stage = "check", controller = new AbortController();
    const calls = transport(t, ({ path }) => {
        if (stage === "check" && path.endsWith("/check")) { controller.abort(); throw controller.signal.reason; }
        if (stage === "history" && path.endsWith("/engine_project_snapshots")) { controller.abort(); return Response.json([]); }
        return Response.json({});
    });
    const run = () => p.analyzeProject(project, [{ id: "f", name: "F", content: "" }], "core", undefined, { signal: controller.signal });
    await assert.rejects(run(), e => e.kind === "aborted");
    const count = calls.length;
    await assert.rejects(run(), { name: "AbortError" }); assert.equal(calls.length, count);
    stage = "history"; controller = new AbortController();
    await assert.rejects(run(), { name: "AbortError" });
    assert.equal(calls.some(r => r.path.startsWith("/rest/") && r.method !== "GET"), false);
});

test("errors loading saved project files and overflow snapshot summaries remain visible to callers", async t => {
    transport(t, ({ path, query }) => {
        if (path.endsWith("/files")) return failed(404);
        if (query.get("project_id")?.startsWith("in.")) return Response.json(Array.from({ length: 500 }, () => ({ project_id: "a" })));
        return failed(503);
    });
    for (const read of [p.projectFiles("a"), p.latestSummaries(["a", "b"])])
        await assert.rejects(read, e => e.message === "unavailable");
});
