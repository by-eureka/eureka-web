import assert from "node:assert/strict";
import { test } from "node:test";
import { db, loadPortalModule, transport } from "./portal-data.mjs";

const repo = await loadPortalModule("app/data/repo.js");
const files = await loadPortalModule("app/data/files.js");
const { getFile, saveFile, listVersions } = files;

test("reading file versions out of order leaves the edit base at the current revision", async t => {
    const pid = "history", id = repo.repoId(pid, "Dir/A.lean");
    const release = Promise.withResolvers(), started = Promise.withResolvers();
    const requests = transport(t, async ({ path, query, body }) => {
        const ref = query.get("ref");
        if (path.endsWith("/file")) {
            if (ref === "old") { started.resolve(); await release.promise; }
            return Response.json({ content: ref || "working", head: ref || "live", owner: "alice" });
        }
        if (path.endsWith("/log")) return Response.json({ commits: [
            { commit: "new", files: [], subject: "second" }, { commit: "old", files: [], subject: "first" },
            { commit: "deleted", files: [{ path: "Dir/A.lean", status: "D" }] }] });
        assert.equal(path, "/repo/history/commit");
        return Response.json({ head: "saved", changed: true });
    });
    const current = await getFile(id);
    const versions = listVersions(id);
    await started.promise;
    release.resolve();
    assert.deepEqual((await versions).map(v => [v.id, v.content]), [["new", "new"], ["old", "old"]]);
    assert.equal(repo.headOf(pid), "live");
    const saved = await saveFile(id, { content: "next" }, current.content);
    assert.equal(requests.at(-1).body.base, "live");
    assert.equal(saved.repo.head, "saved");
    assert.equal(saved.user_id, "alice");
});

test("a dirty file uses the revision that supplied its text even after another live project read", async t => {
    const pid = "concurrent", id = repo.repoId(pid, "A.lean");
    const requests = transport(t, ({ path, body }) => {
        if (path.endsWith("/file")) return Response.json({ head: "initial", content: "first" });
        if (path.endsWith("/tree")) return Response.json({ head: "collaborator" });
        if (body.base === "initial") return Response.json({ error: "changed by someone else" }, { status: 409 });
        return Response.json({ head: "silently-overwritten" });
    });
    const opened = await getFile(id);
    await repo.repoTree(pid);
    await assert.rejects(saveFile(id, { content: "draft", base: opened.repo.head }, opened.content),
        { status: 409, message: "changed by someone else" });
    assert.equal(requests.at(-1).body.base, "initial");
    assert.equal(repo.headOf(pid), "collaborator");
});

test("Git routes preserve file IDs, explicit bases, permissions and operation payloads", async t => {
    const pid = "api", id = repo.repoId(pid, "docs/a:b.lean");
    assert.deepEqual(repo.parseRepoId(id), { pid, path: "docs/a:b.lean" });
    assert.ok(repo.isRepoId(id) && repo.isSource("sources/paper.txt") && repo.isLean("P.lean"));
    assert.equal(repo.isRepoId(null), false);
    t.mock.method(db.auth, "getSession", () => ({ data: { session: { access_token: "local-session" } } }));
    const requests = transport(t, ({ path }) => Response.json({ head: path.split("/").at(-1), owner: "alice", commits: [] }));
    await repo.repoFiles(pid); await repo.repoTree(pid, "old"); await repo.repoFiles(pid, "older");
    assert.equal(repo.headOf(pid), "files");
    assert.equal(repo.asFile(pid, "P.lean", "").user_id, "alice");
    assert.equal(repo.asFile("unseen", "P.lean", "").user_id, null);
    await repo.repoDiff(pid); await repo.repoDiff(pid, { from: "a", to: "b", parent: true });
    await repo.repoLog(pid); await repo.repoInit(pid); await repo.repoRestore(pid, "target");
    await repo.addSource(pid, { path: "sources/paper" });
    await repo.ask(pid, { prompt: "prove" }); await repo.suggestionOf(pid, "one"); await repo.resolveRequest(pid, "one", "accept");
    await repo.repoCommit(pid, [], { base: null }); await repo.repoCommit(pid, [], { base: "base", message: "save" });
    assert.ok(requests.every(r => r.headers.get("authorization") === "Bearer local-session"));
    assert.deepEqual(requests.slice(3, 6).map(r => Object.fromEntries(r.query)), [{}, { from: "a", to: "b", parent: "1" }, { limit: "100" }]);
    assert.deepEqual(requests.slice(6).map(r => [r.path.slice(9), r.method, r.body]), [
        ["/init", "POST", {}], ["/restore", "POST", { commit: "target" }], ["/sources", "POST", { path: "sources/paper" }],
        ["/requests", "POST", { prompt: "prove" }], ["/requests/one", "GET", null], ["/requests/one/accept", "POST", {}],
        ["/commit", "POST", { base: null, changes: [], message: "" }], ["/commit", "POST", { base: "base", changes: [], message: "save" }]]);
    assert.equal(repo.headOf(pid), "commit");
});

test("Git errors preserve status and message, including a non-JSON service outage", async t => {
    const requests = transport(t, (_, n) => n === 1 ? new Response("service offline", { status: 503 })
        : Response.json({ error: "conflicting edit" }, { status: 409 }));
    await assert.rejects(repo.repo("missing", "file"), { message: "The project service answered 503.", status: 503 });
    await assert.rejects(repo.repoCommit("missing", []), { message: "conflicting edit", status: 409 });
    assert.equal(repo.headOf("missing"), null);
    assert.equal(requests[0].headers.has("Authorization"), false);
});

test("request, progress and source-link queries use the expected project and ordering", async t => {
    const requests = transport(t, ({ method, path }) => method === "DELETE" ? new Response(null, { status: 204 })
        : Response.json(method === "POST" ? { id: "link" } : [{ id: path.split("/").at(-1) }]));
    assert.deepEqual(await repo.listRequests("p"), [{ id: "project_requests" }]);
    assert.deepEqual(await repo.jobProgress("job"), { id: "jobs" });
    assert.deepEqual(await repo.listLinks("p"), [{ id: "project_links" }]);
    assert.deepEqual(await repo.addLink({ project_id: "p", path: "paper" }), { id: "link" });
    await repo.removeLink("link");
    assert.deepEqual(requests.map(r => [r.path, r.query.get("project_id") || r.query.get("id"), r.query.get("order")]), [
        ["/rest/v1/project_requests", "eq.p", "created_at.desc"], ["/rest/v1/jobs", "eq.job", null],
        ["/rest/v1/project_links", "eq.p", "start_offset.asc"], ["/rest/v1/project_links", null, null],
        ["/rest/v1/project_links", "eq.link", null]]);
});

test("project subscriptions deliver deletions and live head changes, then release the channel", t => {
    const listeners = [];
    const channel = { on(kind, filter, fn) { listeners.push({ kind, filter, fn }); return this; }, subscribe() { return this; } };
    t.mock.method(db, "channel", () => channel);
    const remove = t.mock.method(db, "removeChannel", () => {});
    const onProject = t.mock.fn(), onRequest = t.mock.fn();
    const stop = repo.watchProject("p", { onProject, onRequest });
    assert.deepEqual(listeners.map(l => [l.kind, l.filter.table, l.filter.filter]), [
        ["postgres_changes", "project_requests", "project_id=eq.p"], ["postgres_changes", "engine_projects", "id=eq.p"]]);
    listeners[0].fn({ eventType: "INSERT", new: { id: "new" } });
    listeners[0].fn({ eventType: "DELETE", old: { id: "old" } });
    listeners[1].fn({ new: { head: "moved" } });
    assert.deepEqual(onRequest.mock.calls.map(c => c.arguments), [[{ id: "new" }, "INSERT"], [{ id: "old" }, "DELETE"]]);
    assert.deepEqual(onProject.mock.calls[0].arguments, [{ head: "moved" }]);
    stop();
    assert.deepEqual(remove.mock.calls[0].arguments, [channel]);
});

test("all project data operations surface PostgREST failures", async t => {
    transport(t, () => Response.json({ code: "42501", message: "unavailable" }, { status: 403 }));
    for (const act of [repo.listRequests, repo.jobProgress, repo.listLinks, repo.addLink, repo.addLinks, repo.removeLink,
        files.listFiles, files.listFileNames, files.getFile, () => files.createFile({ name: "A" }),
        () => files.saveFile("a", {}), files.deleteFile, files.listVersions])
        await assert.rejects(act("a"), { code: "42501" });
});

test("personal files and versions use ordered queries and snapshot only changed text", async t => {
    const requests = transport(t, r => {
        if (r.method === "DELETE" || r.path.endsWith("versions") && r.method === "POST") return new Response(null, { status: 204 });
        if (r.method !== "GET") return Response.json({ id: "file", ...r.body });
        if (r.query.get("id")) return Response.json([{ id: "file", content: "old" }]);
        return Response.json(r.path.endsWith("versions") ? [{ id: 1, content: "old" }] : [{ id: "file", name: "P.lean", content: "abc" }, { name: "empty" }]);
    });
    const listed = await files.listFiles();
    assert.deepEqual(listed.map(f => f.size), [3, 0]);
    await files.listFileNames();
    assert.match(requests[0].query.get("select"), /content/);
    assert.doesNotMatch(requests[1].query.get("select"), /content/);
    assert.equal(requests[0].query.get("order"), "updated_at.desc");
    assert.equal((await files.getFile("file")).content, "old");
    assert.deepEqual(await files.createFile({ name: "empty" }),
        { id: "file", name: "empty", environment: null, is_public: false, content: "" });
    const copy = await files.forkFile({ name: "P", content: "proof", environment: "lean" });
    assert.deepEqual(copy, { id: "file", name: "P (copy)", content: "proof", environment: "lean", is_public: false });
    await files.saveFile("file", { content: "new", name: "P2", environment: "stable", is_public: true }, "old");
    await files.saveFile("file", { content: "new" }, "new");
    await files.saveFile("file", { is_public: false });
    const snapshots = requests.filter(r => r.path.endsWith("versions") && r.method === "POST");
    assert.deepEqual(snapshots.map(r => r.body), [{ file_id: "file", content: "proof" }, { file_id: "file", content: "new" }]);
    assert.deepEqual(await files.listVersions("file"), [{ id: 1, content: "old" }]);
    assert.equal(requests.at(-1).query.get("file_id"), "eq.file");
    assert.equal(requests.at(-1).query.get("order"), "created_at.desc");
    await files.deleteFile("file");
    assert.equal(requests.at(-1).query.get("id"), "eq.file");
    assert.equal(requests.at(-1).method, "DELETE");
});

test("a repository save combines rename and edits, skips unchanged content and scopes deletion", async t => {
    const pid = "rename", id = repo.repoId(pid, "One.lean");
    const requests = transport(t, r => Response.json({ head: "new", content: "loaded" }));
    const saved = await saveFile(id, { name: "Two.lean", content: "draft", base: "before" }, "old");
    assert.equal(saved.id, repo.repoId(pid, "Two.lean"));
    assert.deepEqual(requests[0].body, { base: "before", message: "",
        changes: [{ path: "One.lean", rename: "Two.lean" }, { path: "Two.lean", content: "draft" }] });
    const unchanged = await saveFile(saved.id, { content: "draft", base: saved.repo.head }, "draft");
    assert.equal(unchanged.repo.head, "new");
    assert.equal(requests.length, 1);
    const renamed = await saveFile(saved.id, { name: "Three.lean" });
    assert.equal(renamed.content, "loaded");
    assert.equal(requests.at(-1).query.get("path"), "Three.lean");
    assert.equal(requests.at(-1).query.get("ref"), renamed.repo.head);
    const reloaded = await saveFile(renamed.id, { name: "Three.lean", base: "opened-revision" });
    assert.equal(reloaded.content, "loaded");
    assert.equal(reloaded.repo.head, "opened-revision");
    assert.equal(requests.at(-1).query.get("ref"), "opened-revision");
    await files.deleteFile(renamed.id, "read-before");
    assert.deepEqual(requests.at(-1).body, { changes: [{ path: "Three.lean", delete: true }], message: "Delete Three.lean", base: "read-before" });
});

test("browser drafts recover from missing or malformed storage and preserve per-file edits", t => {
    const values = new Map();
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
        getItem: k => values.get(k), setItem: (k, v) => values.set(k, v) } });
    t.after(() => original ? Object.defineProperty(globalThis, "localStorage", original) : delete globalThis.localStorage);
    assert.equal(files.loadDraft(), null);
    assert.deepEqual(files.loadDrafts(), {});
    const draft = { text: "theorem test : True := trivial" };
    files.saveDraft(draft);
    files.saveDrafts({ one: { ...draft, base: "revision" } });
    assert.deepEqual(files.loadDraft(), draft);
    assert.deepEqual(files.loadDrafts().one, { ...draft, base: "revision" });
    values.set("wb.draft", "}");
    values.set("wb.drafts", "null");
    assert.equal(files.loadDraft(), null);
    assert.deepEqual(files.loadDrafts(), {});
    values.set("wb.drafts", "corrupt");
    assert.deepEqual(files.loadDrafts(), {});
    t.mock.method(globalThis.localStorage, "setItem", () => { throw Error("QuotaExceededError"); });
    files.saveDraft(draft);
    files.saveDrafts({});
});

test("empty file and project lists handle an empty response body", async t => {
    transport(t, () => new Response(null, { status: 204 }));
    for (const list of [files.listFiles, files.listFileNames, files.listVersions, repo.listRequests, repo.listLinks])
        assert.deepEqual(await list("project"), []);
});

test("a tree read remembers its owner and an unchanged file can predate revision tracking", async t => {
    const requests = transport(t, () => Response.json({ owner: "owner", head: "latest" }));
    await repo.repoTree("old-project");
    const unchanged = await saveFile(repo.repoId("old-project", "A.lean"), { content: "same" }, "same");
    assert.equal(unchanged.user_id, "owner");
    assert.equal(requests.length, 1);
    assert.equal(repo.headOf("old-project"), "latest");
});

test("a version-write failure is reported to the editor", async t => {
    transport(t, ({ path }) => path.endsWith("/engine_file_versions")
        ? Response.json({ message: "version store unavailable" }, { status: 400 })
        : Response.json({ id: "file", content: "changed" }));
    await assert.rejects(saveFile("file", { content: "changed" }, "old"), { message: "version store unavailable" });
});

test("late live reads retain their own snapshot and leave the next save on the latest observed Git head", async t => {
    const pid = "overlapping-reads", slow = Promise.withResolvers(), reading = Promise.withResolvers();
    transport(t, async ({ path, body }) => {
        if (path.endsWith("/files")) { reading.resolve(); return slow.promise; }
        if (path.endsWith("/tree")) return Response.json({ head: "current", tree: [] });
        assert.equal(body.base, "current");
        return Response.json({ head: "saved" });
    });
    const older = repo.repoFiles(pid);
    await reading.promise;
    await repo.repoTree(pid);
    slow.resolve(Response.json({ head: "previous", files: [] }));
    assert.equal((await older).head, "previous");
    assert.equal(repo.headOf(pid), "current");
    await repo.repoCommit(pid, []);
    assert.equal(repo.headOf(pid), "saved");
});

test("a late file read keeps its original content and cannot rewind a successful commit", async t => {
    const pid = "committed-before-read", slow = Promise.withResolvers(), reading = Promise.withResolvers();
    transport(t, async ({ path }) => {
        if (path.endsWith("/file")) { reading.resolve(); return slow.promise; }
        return Response.json({ head: "written" });
    });
    const opened = repo.repoFile(pid, "A.lean");
    await reading.promise;
    await repo.repoCommit(pid, [], { base: "original" });
    slow.resolve(Response.json({ head: "original", content: "saved draft" }));
    const file = await opened;
    assert.equal(file.repo.head, "original");
    assert.equal(file.content, "saved draft");
    assert.equal(repo.headOf(pid), "written");
});

test("file history distinguishes a missing path at an old revision from an interrupted Git read", async t => {
    let offline = true;
    transport(t, ({ path, query }) => {
        if (path.endsWith("/log")) return Response.json({ commits: ["before-rename", "latest"].map(commit => ({ commit, files: [] })) });
        assert.equal(path, "/repo/history-errors/file");
        if (query.get("ref") === "before-rename") return Response.json({ error: "no such file" }, { status: 404 });
        if (offline) return Response.json({ error: "Snapshot unavailable" }, { status: 503 });
        return Response.json({ head: "latest", content: "#check Nat" });
    });
    const id = repo.repoId("history-errors", "Main.lean");
    await assert.rejects(listVersions(id), { message: "Snapshot unavailable", status: 503 });
    offline = false;
    assert.deepEqual((await listVersions(id)).map(v => [v.id, v.content]), [["latest", "#check Nat"]]);
});

test("all passage links from one acceptance use one PostgREST insert", async t => {
    const requests = transport(t, () => new Response(null, { status: 201 }));
    const links = ["Paper.first", "Paper.second"].map(decl => ({ project_id: "p", request_id: "r", path: "Proof.lean", decl }));
    await repo.addLinks(links);
    assert.deepEqual(requests.map(r => [r.method, r.path, r.body]), [["POST", "/rest/v1/project_links", links]]);
});
