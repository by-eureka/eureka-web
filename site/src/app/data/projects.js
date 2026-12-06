// engine_projects, engine_project_files and engine_project_snapshots: a named
// set of saved files analysed with extract_decls and check into a snapshot
// (lib/blueprint.js builds the declarations). Public projects are readable by
// anyone through the RLS policies; nothing here needs a session to read them.
import { db } from "../../lib/supabase.js";
import { runTool, fatal } from "../../lib/engine.js";
import { declarationsFromResponses, summarize, diffSnapshots } from "../lib/blueprint.js";
import { logEvent } from "./collab.js";
import { repoFiles, repoInit, repoCommit, asFile, isLean } from "./repo.js";

const PROJECT = "id, user_id, name, description, environment, is_public, created_at, updated_at, repo_ready, head, github, backup, auto_accept";

export async function listProjects() {
    const { data, error } = await db.from("engine_projects").select(`${PROJECT}, engine_project_files(file_id, position)`).order("updated_at", { ascending: false });
    if (error) throw error;
    return data ?? [];
}

export async function getProject(id) {
    const { data, error } = await db.from("engine_projects").select(PROJECT).eq("id", id).maybeSingle();
    if (error) throw error;
    return data;
}

export async function createProject({ name, description = "", environment = null }, { init = true } = {}) {
    const { data, error } = await db.from("engine_projects").insert({ name, description, environment }).select(PROJECT).single();
    if (error) throw error;
    await logEvent(data.id, "created", { name });
    // Every project is a git repository on the server from its first moment.
    if (init) await startRepository(data);
    return data;
}

export async function updateProject(id, patch, { previousName = null } = {}) {
    const { data, error } = await db.from("engine_projects").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id).select(PROJECT).single();
    if (error) throw error;
    if (patch.name && previousName && patch.name !== previousName) await logEvent(id, "renamed", { from: previousName, to: patch.name });
    return data;
}

export async function deleteProject(id) {
    const { error } = await db.from("engine_projects").delete().eq("id", id);
    if (error) throw error;
}

// Create the project's repository; saved files already chosen for it become its first files.
export async function startRepository(project) {
    try { const r = await repoInit(project.id); project.repo_ready = true; project.head = r.head; }
    catch (e) { console.warn("repository not created:", e.message); }
    return project;
}

// The project's files in position order (content included; public policy allows it).
export async function projectFiles(projectId, { all = false } = {}) {
    // The Lean files of the project's repository (every text file with `all`).
    try {
        const r = await repoFiles(projectId);
        if (r.head) return r.files.filter((f) => all || isLean(f.path)).map((f, position) => ({ ...asFile(projectId, f.path, f.content, r), position }));
    } catch (e) { if (e.status !== 404) throw e; }
    const { data, error } = await db.from("engine_project_files").select("file_id, position, engine_files(id, name, content, environment, updated_at, user_id)").eq("project_id", projectId).order("position");
    if (error) throw error;
    return (data ?? []).filter((r) => r.engine_files).map((r) => ({ ...r.engine_files, position: r.position }));
}

// Replace the project's file set; `names` (id -> name) labels the events.
export async function setProjectFiles(projectId, fileIds, names = new Map()) {
    const { data: before } = await db.from("engine_project_files").select("file_id").eq("project_id", projectId);
    const previous = new Set((before ?? []).map((r) => r.file_id));
    const { error: delError } = await db.from("engine_project_files").delete().eq("project_id", projectId);
    if (delError) throw delError;
    if (fileIds.length) {
        const rows = fileIds.map((file_id, position) => ({ project_id: projectId, file_id, position }));
        const { error } = await db.from("engine_project_files").insert(rows);
        if (error) throw error;
    }
    for (const id of fileIds) if (!previous.has(id)) await logEvent(projectId, "file_added", { file_id: id, name: names.get(id) ?? null });
    for (const id of previous) if (!fileIds.includes(id)) await logEvent(projectId, "file_removed", { file_id: id, name: names.get(id) ?? null });
}

// Attach files after the current ones (keeps order); `names` labels the events.
// Put a new file in the project's repository; returns the file object.
export async function createProjectFile(projectId, path, content) {
    const r = await repoCommit(projectId, [{ path, content, create: true }], { message: `Add ${path}` });
    return asFile(projectId, path, content, { head: r.head });
}

export async function addProjectFiles(projectId, fileIds, names = new Map()) {
    const { data: current, error: readError } = await db.from("engine_project_files").select("file_id, position").eq("project_id", projectId);
    if (readError) throw readError;
    const have = new Set((current ?? []).map((r) => r.file_id));
    let position = Math.max(-1, ...(current ?? []).map((r) => r.position)) + 1;
    const rows = fileIds.filter((id) => !have.has(id)).map((file_id) => ({ project_id: projectId, file_id, position: position++ }));
    if (!rows.length) return;
    const { error } = await db.from("engine_project_files").insert(rows);
    if (error) throw error;
    for (const r of rows) await logEvent(projectId, "file_added", { file_id: r.file_id, name: names.get(r.file_id) ?? null });
}

// Detach a file (the file itself stays).
export async function removeProjectFile(projectId, fileId, name = null) {
    const { error } = await db.from("engine_project_files").delete().eq("project_id", projectId).eq("file_id", fileId);
    if (error) throw error;
    await logEvent(projectId, "file_removed", { file_id: fileId, name });
}

export async function listSnapshots(projectId, limit = 50) {
    const { data, error } = await db.from("engine_project_snapshots").select("id, created_at, summary").eq("project_id", projectId).order("created_at", { ascending: false }).limit(limit);
    if (error) throw error;
    return data ?? [];
}

export async function latestSnapshot(projectId) {
    const { data, error } = await db.from("engine_project_snapshots").select("*").eq("project_id", projectId).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    return data;
}

export async function getSnapshot(id) {
    const { data, error } = await db.from("engine_project_snapshots").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    return data;
}

// Latest snapshot summary per project (for the list page). One query for the recent
// rows, then one per project that it missed (a project with many snapshots can crowd
// the others out of the first page).
export async function latestSummaries(projectIds) {
    const map = new Map();
    if (!projectIds.length) return map;
    const { data, error } = await db.from("engine_project_snapshots").select("project_id, created_at, summary").in("project_id", projectIds).order("created_at", { ascending: false }).limit(500);
    if (error) throw error;
    for (const row of data ?? []) if (!map.has(row.project_id)) map.set(row.project_id, row);
    if ((data ?? []).length >= 500) {
        await Promise.all(projectIds.filter((id) => !map.has(id)).map(async (id) => {
            const { data: one } = await db.from("engine_project_snapshots").select("project_id, created_at, summary").eq("project_id", id).order("created_at", { ascending: false }).limit(1).maybeSingle();
            if (one) map.set(id, one);
        }));
    }
    return map;
}

// Files per project (ids), without relying on an embedded select under RLS.
export async function fileCounts(projectIds) {
    const map = new Map();
    if (!projectIds.length) return map;
    const { data, error } = await db.from("engine_project_files").select("project_id, file_id").in("project_id", projectIds);
    if (error) throw error;
    for (const row of data ?? []) map.set(row.project_id, (map.get(row.project_id) ?? 0) + 1);
    return map;
}

// Run extract_decls and check for every file and store a snapshot. `onProgress`
// gets {index, total, file, step} as it goes. Resolves with the new snapshot row.
export async function analyzeProject(project, files, environment, onProgress, { signal } = {}) {
    const declarations = [];
    const problems = [];
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        onProgress?.({ index: i, total: files.length, file: file.name, step: "extract_decls" });
        const decls = await runTool("extract_decls", { content: file.content, environment }, { signal });
        const fatalDecls = fatal(decls);
        onProgress?.({ index: i, total: files.length, file: file.name, step: "check" });
        let check = null;
        try {
            check = await runTool("check", { content: file.content, environment }, { signal });
            if (fatal(check)) { problems.push({ file: file.name, step: "check", message: fatal(check).message }); check = null; }
        } catch (error) {
            problems.push({ file: file.name, step: "check", message: error.message || String(error) });
        }
        if (fatalDecls) { problems.push({ file: file.name, step: "extract_decls", message: fatalDecls.message }); continue; }
        declarations.push(...declarationsFromResponses(file, file.content, decls, check));
    }
    const summary = summarize(declarations, files, environment);
    summary.problems = problems;
    summary.files = files.map((f) => ({ id: f.id, name: f.name, updated_at: f.updated_at }));
    const previous = await latestSnapshot(project.id);
    const { data, error } = await db.from("engine_project_snapshots").insert({ project_id: project.id, summary, declarations }).select("*").single();
    if (error) throw error;
    await updateProject(project.id, { environment });
    // The change feed: one `proved` per declaration that went from sorry/error to proved, then the summary.
    if (previous) {
        const diff = diffSnapshots(previous, data);
        for (const d of diff.proved) await logEvent(project.id, "proved", { name: d.name, file: d.file });
    }
    await logEvent(project.id, "analyzed", { declarations: summary.declarations, theorems: summary.theorems, proved: summary.proved, sorries: summary.sorries, errors: summary.errors, environment, snapshot_id: data.id });
    return data;
}
