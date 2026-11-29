// Collaboration on projects (schema-collaboration.sql): members invited by
// email, notes/claims/questions/todos on declarations, and the change feed
// (engine_project_events) the app writes alongside every action. All reads go
// through RLS; public projects are readable by anyone.
import { db } from "../../lib/supabase.js";
import { auth } from "../lib/stores.svelte.js";

export function me() {
    return auth.session?.user ?? null;
}
export function myEmail() {
    return (auth.session?.user?.email ?? "").toLowerCase();
}

// -- events ------------------------------------------------------------------------
// type: created | file_added | file_removed | file_saved | analyzed | proved |
//       member_added | member_removed | note | claim | status | renamed
export async function logEvent(projectId, type, payload = {}) {
    if (!me()) return;
    const { error } = await db.from("engine_project_events").insert({ project_id: projectId, type, payload, actor_email: myEmail() });
    if (error) console.warn("event not recorded:", type, error.message);
}

export async function listEvents(projectId, limit = 200) {
    const { data, error } = await db.from("engine_project_events").select("id, type, payload, actor_email, user_id, created_at").eq("project_id", projectId).order("id", { ascending: false }).limit(limit);
    if (error) throw error;
    return data ?? [];
}

// -- members -----------------------------------------------------------------------
export async function listMembers(projectId) {
    const { data, error } = await db.from("engine_project_members").select("project_id, email, user_id, role, invited_by, created_at").eq("project_id", projectId).order("created_at");
    if (error) throw error;
    return data ?? [];
}

export async function inviteMember(projectId, email, role = "editor") {
    const address = email.trim().toLowerCase();
    const { data, error } = await db.from("engine_project_members").insert({ project_id: projectId, email: address, role }).select("*").single();
    if (error) throw error;
    await logEvent(projectId, "member_added", { email: address, role });
    return data;
}

export async function setMemberRole(projectId, email, role) {
    const { error } = await db.from("engine_project_members").update({ role }).eq("project_id", projectId).eq("email", email);
    if (error) throw error;
    await logEvent(projectId, "member_added", { email, role, changed: true });
}

export async function removeMember(projectId, email, { left = false } = {}) {
    // Write the event first: after leaving, the member can no longer write to the project.
    await logEvent(projectId, "member_removed", { email, left });
    const { error } = await db.from("engine_project_members").delete().eq("project_id", projectId).eq("email", email);
    if (error) throw error;
}

// All projects I am a member of (not owner): project ids with my role.
export async function myMemberships() {
    const user = me();
    if (!user) return new Map();
    const { data, error } = await db.from("engine_project_members").select("project_id, role, user_id, email").or(`user_id.eq.${user.id},email.eq.${myEmail()}`);
    if (error) throw error;
    return new Map((data ?? []).map((m) => [m.project_id, m.role]));
}

// My role in one project: owner | editor | viewer | null. Uses the project row and
// the member rows already loaded (both pass through RLS).
export function roleOf(project, members) {
    const user = me();
    if (!project || !user) return null;
    if (project.user_id === user.id) return "owner";
    const m = members?.find((x) => x.user_id === user.id || (x.user_id == null && x.email === myEmail()));
    return m?.role ?? null;
}

// Bind pending invitations to the signed-in account (called once after sign-in).
export async function claimMemberships() {
    const { data, error } = await db.rpc("engine_claim_memberships");
    if (error) throw error;
    return data ?? 0;
}

// -- notes -------------------------------------------------------------------------
export async function listNotes(projectId) {
    const { data, error } = await db.from("engine_project_notes").select("id, project_id, decl_name, kind, body, status, user_id, author_email, created_at, updated_at").eq("project_id", projectId).order("created_at", { ascending: false }).limit(1000);
    if (error) throw error;
    return data ?? [];
}

export async function addNote(projectId, { decl_name = null, kind = "note", body }) {
    const { data, error } = await db.from("engine_project_notes").insert({ project_id: projectId, decl_name, kind, body, author_email: myEmail() }).select("*").single();
    if (error) throw error;
    await logEvent(projectId, kind === "claim" ? "claim" : "note", { decl_name, kind, note_id: data.id, excerpt: body.slice(0, 140) });
    return data;
}

export async function setNoteStatus(note, status) {
    const { data, error } = await db.from("engine_project_notes").update({ status, updated_at: new Date().toISOString() }).eq("id", note.id).select("*").single();
    if (error) throw error;
    await logEvent(note.project_id, "status", { decl_name: note.decl_name, kind: note.kind, note_id: note.id, status });
    return data;
}

export async function deleteNote(note) {
    const { error } = await db.from("engine_project_notes").delete().eq("id", note.id);
    if (error) throw error;
}

// -- files in projects -------------------------------------------------------------
// The projects a file belongs to, with the owner id (for "shared via project").
export async function fileProjects(fileId) {
    if (typeof fileId === "string" && fileId.startsWith("repo:")) {
        // A file of a project's repository belongs to that project.
        const pid = fileId.slice(5, fileId.indexOf(":", 5));
        const { data, error } = await db.from("engine_projects").select("id, name, user_id, is_public").eq("id", pid);
        if (error) throw error;
        return data ?? [];
    }
    const { data, error } = await db.from("engine_project_files").select("project_id, engine_projects(id, name, user_id, is_public)").eq("file_id", fileId);
    if (error) throw error;
    return (data ?? []).map((r) => r.engine_projects).filter(Boolean);
}

// -- realtime ----------------------------------------------------------------------
// Live changes on a project's notes, events and members. `onChange(table, payload)`.
export function subscribeProject(projectId, onChange) {
    const channel = db.channel(`project:${projectId}`);
    for (const table of ["engine_project_notes", "engine_project_events", "engine_project_members"]) {
        channel.on("postgres_changes", { event: "*", schema: "public", table, filter: `project_id=eq.${projectId}` }, (payload) => onChange(table, payload));
    }
    channel.subscribe();
    return () => { db.removeChannel(channel); };
}
