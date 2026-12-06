// Projects as git repositories (project_git.py, /repo/*): the files of a project, its
// history, and what is asked of Eureka in it. A project file appears to the workbench as a
// file object like a saved file, with the id `repo:<project id>:<path>` and its name the path.
import { db } from "../../lib/supabase.js";

export const isRepoId = (id) => typeof id === "string" && id.startsWith("repo:");
export const repoId = (pid, path) => `repo:${pid}:${path}`;
export function parseRepoId(id) {
    const rest = id.slice(5);
    const at = rest.indexOf(":");
    return { pid: rest.slice(0, at), path: rest.slice(at + 1) };
}
export const isSource = (path) => path.startsWith("sources/");
export const isLean = (path) => path.endsWith(".lean");

export async function repo(pid, action, { method = "GET", body = null, query = null } = {}) {
    const { data } = await db.auth.getSession();
    const headers = { "Content-Type": "application/json" };
    if (data?.session?.access_token) headers.Authorization = `Bearer ${data.session.access_token}`;
    const search = query ? "?" + new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== "")) : "";
    const response = await fetch(`/repo/${pid}/${action}${search}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let payload = {};
    try { payload = await response.json(); } catch { /* not JSON: the message below */ }
    if (!response.ok) {
        const error = new Error(payload.error || `The project service answered ${response.status}.`);
        error.status = response.status;
        throw error;
    }
    return payload;
}

// What each project's main was when this page last read or wrote it (a save says so, and the
// service refuses it if someone else changed the same file since), and who owns the project.
const heads = new Map();
const owners = new Map();
const latestRead = new Map();
export const headOf = (pid) => heads.get(pid) ?? null;
export function noteHead(pid, head) {
    if (head) { latestRead.delete(pid); heads.set(pid, head); }
}

// A file object the workbench understands.
export function asFile(pid, path, content, { owner = null, head = null } = {}) {
    if (owner) owners.set(pid, owner);
    owner = owner ?? owners.get(pid) ?? null;
    return { id: repoId(pid, path), name: path, content, user_id: owner, is_public: false, environment: null, repo: { pid, path, head }, updated_at: null };
}

async function readSnapshot(pid, action, query) {
    if (query.ref) return repo(pid, action, { query });
    const token = Symbol();
    latestRead.set(pid, token);
    try {
        const out = await repo(pid, action, { query });
        if (latestRead.get(pid) === token) {
            noteHead(pid, out.head);
            if (out.owner) owners.set(pid, out.owner);
        }
        return out;
    } finally {
        if (latestRead.get(pid) === token) latestRead.delete(pid);
    }
}
export function repoTree(pid, ref) { return readSnapshot(pid, "tree", { ref }); }
export function repoFiles(pid, ref) { return readSnapshot(pid, "files", { ref }); }
export async function repoFile(pid, path, ref) {
    const r = await readSnapshot(pid, "file", { path, ref });
    return asFile(pid, path, r.content, r);
}
export async function repoCommit(pid, changes, { message = "", base = undefined } = {}) {
    const out = await repo(pid, "commit", { method: "POST", body: { changes, message, base: base === undefined ? headOf(pid) : base } });
    noteHead(pid, out.head);
    return out;
}
export async function repoHistory(pid, { path = null, limit = 100 } = {}) {
    return repo(pid, "log", { query: { path, limit } });
}
export async function repoLog(pid, options) {
    return (await repoHistory(pid, options)).commits;
}
// What one commit changed, or the difference between two.
export async function repoDiff(pid, { from = null, to = null, parent = false } = {}) {
    return repo(pid, "diff", { query: { from, to, parent: parent ? 1 : null } });
}
export async function repoRestore(pid, commit, base) {
    return repo(pid, "restore", { method: "POST", body: { commit, base } });
}
export async function repoInit(pid) {
    return repo(pid, "init", { method: "POST", body: {} });
}
export async function addSource(pid, source) {
    return repo(pid, "sources", { method: "POST", body: source });
}

// -- asking Eureka ---------------------------------------------------------------------
export async function ask(pid, request) {
    return repo(pid, "requests", { method: "POST", body: request });
}
export async function suggestionOf(pid, rid) {
    return repo(pid, `requests/${rid}`);
}
export async function resolveRequest(pid, rid, action, body = {}) {
    return repo(pid, `requests/${rid}/${action}`, { method: "POST", body });
}
const REQUEST = "id, project_id, parent_id, user_id, author_email, created_at, workflow, scope, prompt, status, job_id, base_commit, branch, result_commit, verified, report, resolved_at, accepted_commit";
export async function listRequests(pid, limit = 100) {
    const { data, error } = await db.from("project_requests").select(REQUEST).eq("project_id", pid).order("created_at", { ascending: false }).limit(limit);
    if (error) throw error;
    return data ?? [];
}
// Live: requests of the project, and the project row (main moved). Returns unsubscribe.
export function watchProject(pid, { onRequest, onProject }) {
    const channel = db.channel(`project-${pid}`)
        .on("postgres_changes", { event: "*", schema: "public", table: "project_requests", filter: `project_id=eq.${pid}` }, (p) => onRequest?.(p.new ?? p.old, p.eventType))
        .on("postgres_changes", { event: "UPDATE", schema: "public", table: "engine_projects", filter: `id=eq.${pid}` }, (p) => onProject?.(p.new))
        .subscribe();
    return () => db.removeChannel(channel);
}
// The live summary of a request's job (what the agent is doing), light.
export async function jobProgress(jobId) {
    const { data, error } = await db.from("jobs").select("id, status, started_at, finished_at, cost_usd, provider, pool, agents:progress->agents, tools:progress->tools, last_text:progress->>last_text").eq("id", jobId).maybeSingle();
    if (error) throw error;
    return data;
}

// -- links between a source and a declaration --------------------------------------------
export async function listLinks(pid) {
    const { data, error } = await db.from("project_links").select("*").eq("project_id", pid).order("start_offset");
    if (error) throw error;
    return data ?? [];
}
export async function addLink(link) {
    const { data, error } = await db.from("project_links").insert(link).select("*").single();
    if (error) throw error;
    return data;
}
// Insert the links for one accepted review together.
export async function addLinks(links) {
    const { error } = await db.from("project_links").insert(links);
    if (error) throw error;
}
export async function removeLink(id) {
    const { error } = await db.from("project_links").delete().eq("id", id);
    if (error) throw error;
}
