// engine_files and engine_file_versions: the user's saved Lean files. Every
// save that changes the content also inserts a version row.
import { db } from "../../lib/supabase.js";
import { isRepoId, parseRepoId, repoFile, repoCommit, repoLog, asFile } from "./repo.js";

const LIST = "id, user_id, name, environment, is_public, created_at, updated_at";

export async function listFiles() {
    const { data, error } = await db.from("engine_files").select(`${LIST}, content`).order("updated_at", { ascending: false });
    if (error) throw error;
    return (data ?? []).map((f) => ({ ...f, size: f.content?.length ?? 0 }));
}

// Names and ids only (pickers), newest first.
export async function listFileNames() {
    const { data, error } = await db.from("engine_files").select(LIST).order("updated_at", { ascending: false });
    if (error) throw error;
    return data ?? [];
}

export async function getFile(id) {
    if (isRepoId(id)) { const { pid, path } = parseRepoId(id); return repoFile(pid, path); }
    const { data, error } = await db.from("engine_files").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    return data;
}

export async function createFile({ name, content = "", environment = null, is_public = false }) {
    const { data, error } = await db.from("engine_files").insert({ name, content, environment, is_public }).select("*").single();
    if (error) throw error;
    if (content) await db.from("engine_file_versions").insert({ file_id: data.id, content });
    return data;
}

// Save content (and optional metadata); a version is kept when content changed.
export async function saveFile(id, { content, name, environment, is_public, base }, previousContent) {
    if (isRepoId(id)) {
        // A file of a project: one commit (a rename and an edit together when both changed).
        const { pid, path } = parseRepoId(id);
        const target = name && name !== path ? name : path;
        const changes = [];
        if (target !== path) changes.push({ path, rename: target });
        if (content !== undefined && content !== previousContent) changes.push({ path: target, content });
        const result = changes.length ? await repoCommit(pid, changes, { base }) : {};
        const text = content !== undefined ? content : previousContent ?? (await repoFile(pid, target, result.head ?? base)).content;
        return asFile(pid, target, text, { head: result.head ?? base ?? null, owner: null });
    }
    const patch = { updated_at: new Date().toISOString() };
    if (content !== undefined) patch.content = content;
    if (name !== undefined) patch.name = name;
    if (environment !== undefined) patch.environment = environment;
    if (is_public !== undefined) patch.is_public = is_public;
    const { data, error } = await db.from("engine_files").update(patch).eq("id", id).select("*").single();
    if (error) throw error;
    if (content !== undefined && content !== previousContent) {
        const { error: vError } = await db.from("engine_file_versions").insert({ file_id: id, content });
        if (vError) throw vError;
    }
    return data;
}

export async function deleteFile(id, base) {
    if (isRepoId(id)) { const { pid, path } = parseRepoId(id); await repoCommit(pid, [{ path, delete: true }], { message: `Delete ${path}`, base }); return; }
    const { error } = await db.from("engine_files").delete().eq("id", id);
    if (error) throw error;
}

export async function listVersions(fileId) {
    if (isRepoId(fileId)) {
        // A project file's versions are the commits that touched it.
        const { pid, path } = parseRepoId(fileId);
        const commits = (await repoLog(pid, { path, limit: 40 })).filter((c) => !c.files.some((f) => f.path === path && f.status === "D"));
        const texts = await Promise.all(commits.map(async c => {
            try { return (await repoFile(pid, path, c.commit)).content; }
            catch (error) {
                if (error.status === 404) return null;
                throw error;
            }
        }));
        return commits.map((c, i) => ({ id: c.commit, created_at: c.date, content: texts[i], subject: c.subject, author: c.author })).filter((v) => v.content != null);
    }
    const { data, error } = await db.from("engine_file_versions").select("id, created_at, content").eq("file_id", fileId).order("created_at", { ascending: false }).limit(100);
    if (error) throw error;
    return data ?? [];
}

// A copy of someone else's public file (or one's own) under the user's account.
export async function forkFile(file, name = `${file.name} (copy)`) {
    return createFile({ name, content: file.content, environment: file.environment });
}

// Local draft for the workbench (also for anonymous users).
const DRAFT_KEY = "wb.draft";
export function loadDraft() {
    try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || "null"); } catch { return null; }
}
export function saveDraft(draft) {
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* storage full or private */ }
}

// Unsaved text of open project tabs, by file id: {<id>: {text, savedAt}}.
const DRAFTS_KEY = "wb.drafts";
export function loadDrafts() {
    try { return JSON.parse(localStorage.getItem(DRAFTS_KEY) || "{}") ?? {}; } catch { return {}; }
}
export function saveDrafts(drafts) {
    try { localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts)); } catch { /* storage full or private */ }
}
