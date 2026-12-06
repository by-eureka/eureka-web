import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { auth, db, loadPortalModule, transport } from "./portal-data.mjs";

const collab = await loadPortalModule("app/data/collab.js");
const project = "algebra";
const user = { id: "reader", email: "Reader@Example.test" };
const email = "reader@example.test";
const member = { project_id: project, email, role: "viewer", user_id: null };
const note = { id: "note-id", project_id: project, kind: "claim", decl_name: "pair", body: "I will prove this." };
const empty = () => new Response(null, { status: 204 });
const denied = () => Response.json({ code: "permission_denied", message: "Permission denied" }, { status: 403 });
const name = request => request.path.split("/").at(-1);
const hasError = fn => assert.rejects(fn, { code: "permission_denied", message: "Permission denied" });

beforeEach(() => { auth.session = { user }; });

test("the project role follows an invitation before and after the account claims it", () => {
    const owned = { id: project, user_id: "owner" };
    assert.equal(collab.me(), user);
    assert.equal(collab.myEmail(), email);
    assert.equal(collab.roleOf(null, []), null);
    assert.equal(collab.roleOf(owned, undefined), null);
    assert.equal(collab.roleOf(owned, [member]), "viewer");
    assert.equal(collab.roleOf(owned, [{ ...member, user_id: user.id, role: "editor" }]), "editor");
    assert.equal(collab.roleOf(owned, [{ ...member, user_id: "another" }]), null);
    assert.equal(collab.roleOf({ ...owned, user_id: user.id }, []), "owner");
    auth.session = null;
    assert.equal(collab.me(), null);
    assert.equal(collab.myEmail(), "");
    assert.equal(collab.roleOf(owned, [member]), null);
});

test("membership RPCs carry the selected project, normalized invite address and role", async t => {
    const requests = transport(t, request => name(request) === "engine_invite_project_member" ? Response.json(member) : empty());
    assert.deepEqual(await collab.inviteMember(project, " Reader@Example.Test ", "viewer"), member);
    await collab.inviteMember(project, email);
    await collab.setMemberRole(project, email, "editor");
    await collab.removeMember(project, email);
    assert.deepEqual(requests.map(r => [r.method, r.path, r.body]), [
        ["POST", "/rest/v1/rpc/engine_invite_project_member", { pid: project, address: email, member_role: "viewer" }],
        ["POST", "/rest/v1/rpc/engine_invite_project_member", { pid: project, address: email, member_role: "editor" }],
        ["POST", "/rest/v1/rpc/engine_set_project_member_role", { pid: project, address: email, member_role: "editor" }],
        ["POST", "/rest/v1/rpc/engine_remove_project_member", { pid: project, address: email }],
    ]);
});

test("project lists preserve ordering, filter by project and treat an empty response as empty", async t => {
    let rows = [member];
    const requests = transport(t, () => Response.json(rows));
    assert.deepEqual(await collab.listMembers(project), [member]);
    rows = [note];
    assert.deepEqual(await collab.listNotes(project), [note]);
    rows = [{ id: 12, type: "note" }];
    assert.deepEqual(await collab.listEvents(project), rows);
    assert.deepEqual(requests.map(r => [name(r), r.query.get("project_id"), r.query.get("order"), r.query.get("limit")]), [
        ["engine_project_members", "eq.algebra", "created_at.asc", null],
        ["engine_project_notes", "eq.algebra", "created_at.desc", "1000"],
        ["engine_project_events", "eq.algebra", "id.desc", "200"],
    ]);
    rows = null;
    assert.deepEqual(await collab.listMembers(project), []);
    assert.deepEqual(await collab.listNotes(project), []);
    assert.deepEqual(await collab.listEvents(project, 5), []);
    assert.equal(requests.at(-1).query.get("limit"), "5");
});

test("a session finds its pending and claimed memberships and receives the count claimed", async t => {
    let result = [member, { project_id: "graphs", role: "editor" }];
    const requests = transport(t, () => Response.json(result));
    assert.deepEqual(await collab.myMemberships(), new Map([["algebra", "viewer"], ["graphs", "editor"]]));
    assert.equal(requests[0].query.get("or"), "(user_id.eq.reader,email.eq.reader@example.test)");
    result = 2;
    assert.equal(await collab.claimMemberships(), 2);
    assert.equal(requests[1].path, "/rest/v1/rpc/engine_claim_memberships");
    result = null;
    assert.equal(await collab.claimMemberships(), 0);
    assert.deepEqual(await collab.myMemberships(), new Map());
    auth.session = null;
    const calls = requests.length;
    assert.deepEqual(await collab.myMemberships(), new Map());
    await collab.logEvent(project, "created");
    assert.equal(requests.length, calls);
});

test("project notes preserve the full proof text and log a bounded excerpt and its declaration", async t => {
    let saved = note;
    const requests = transport(t, request => name(request) === "engine_project_events" || request.method === "DELETE" ? empty() : Response.json(saved));
    const text = "A".repeat(160);
    assert.deepEqual(await collab.addNote(project, { body: text }), note);
    assert.deepEqual(requests[0].body, { project_id: project, decl_name: null, kind: "note", body: text, author_email: email });
    assert.deepEqual(requests[1].body, { project_id: project, type: "note", actor_email: email,
        payload: { decl_name: null, kind: "note", note_id: note.id, excerpt: text.slice(0, 140) } });
    await collab.addNote(project, note);
    assert.deepEqual(requests[3].body.payload, { decl_name: "pair", kind: "claim", note_id: note.id, excerpt: note.body });
    assert.equal(requests[3].body.type, "claim");
    saved = { ...note, status: "done" };
    assert.deepEqual(await collab.setNoteStatus(note, "done"), saved);
    assert.equal(requests[4].method, "PATCH");
    assert.equal(requests[4].query.get("id"), "eq.note-id");
    assert.equal(requests[4].body.status, "done");
    assert.ok(Number.isFinite(Date.parse(requests[4].body.updated_at)));
    assert.deepEqual(requests[5].body.payload, { decl_name: "pair", kind: "claim", note_id: note.id, status: "done" });
    await collab.deleteNote(note);
    assert.equal(requests[6].method, "DELETE");
    assert.equal(requests[6].query.get("id"), "eq.note-id");
});

test("reading the project of a Git file and a saved file uses their own storage relations", async t => {
    const row = { id: project, name: "Algebra" };
    let data = [row];
    const requests = transport(t, () => Response.json(data));
    assert.deepEqual(await collab.fileProjects("repo:algebra:Demo/Helper.lean"), [row]);
    assert.equal(name(requests[0]), "engine_projects");
    assert.equal(requests[0].query.get("id"), "eq.algebra");
    data = [{ engine_projects: row }, { engine_projects: null }];
    assert.deepEqual(await collab.fileProjects("saved-id"), [row]);
    assert.equal(name(requests[1]), "engine_project_files");
    assert.equal(requests[1].query.get("file_id"), "eq.saved-id");
    data = null;
    assert.deepEqual(await collab.fileProjects("repo:algebra:Demo.lean"), []);
    assert.deepEqual(await collab.fileProjects("saved-id"), []);
});

test("service failures reach the caller before downstream activity is written", async t => {
    const requests = transport(t, denied);
    for (const operation of [
        () => collab.listMembers(project), () => collab.inviteMember(project, email), () => collab.setMemberRole(project, email, "viewer"),
        () => collab.removeMember(project, email), () => collab.myMemberships(), () => collab.claimMemberships(),
        () => collab.listNotes(project), () => collab.addNote(project, note), () => collab.setNoteStatus(note, "done"),
        () => collab.deleteNote(note), () => collab.listEvents(project), () => collab.fileProjects("repo:algebra:Demo.lean"),
        () => collab.fileProjects("saved-id"),
    ]) {
        const before = requests.length;
        await hasError(operation);
        assert.equal(requests.length, before + 1);
    }
    const warning = t.mock.method(console, "warn", () => {});
    await collab.logEvent(project, "created");
    assert.deepEqual(warning.mock.calls[0].arguments, ["event not recorded:", "created", "Permission denied"]);
    assert.deepEqual(requests.at(-1).body.payload, {});
});

test("Realtime listeners route each project table's payload and release the same channel", t => {
    const subscription = { on: t.mock.fn(), subscribe: t.mock.fn() };
    const channel = t.mock.method(db, "channel", () => subscription);
    const remove = t.mock.method(db, "removeChannel", () => {});
    const changed = t.mock.fn();
    const stop = collab.subscribeProject(project, changed);
    assert.deepEqual(channel.mock.calls[0].arguments, ["project:algebra"]);
    assert.equal(subscription.subscribe.mock.callCount(), 1);
    const tables = ["engine_project_notes", "engine_project_events", "engine_project_members"];
    for (const [i, call] of subscription.on.mock.calls.entries()) {
        const [event, filter, receive] = call.arguments;
        assert.equal(event, "postgres_changes");
        assert.deepEqual(filter, { event: "*", schema: "public", table: tables[i], filter: "project_id=eq.algebra" });
        receive({ new: { id: i } });
    }
    assert.deepEqual(changed.mock.calls.map(call => call.arguments), tables.map((table, i) => [table, { new: { id: i } }]));
    stop();
    assert.deepEqual(remove.mock.calls[0].arguments, [subscription]);
});
