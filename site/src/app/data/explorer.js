// What the workbench's Explorer shows for a signed-in user: my projects and the
// ones shared with me (each with its files and latest snapshot summary), and my
// files that belong to no project. One round of parallel queries; RLS scopes
// every one of them the same way for owned and shared projects.
import { db } from "../../lib/supabase.js";
import { listProjects, latestSummaries } from "./projects.js";
import { myMemberships, me } from "./collab.js";
import { listFileNames } from "./files.js";
import { repoTree, repoId } from "./repo.js";

export async function loadExplorer() {
    const user = me();
    if (!user) return { projects: [], files: [] };
    const [all, roles, mine] = await Promise.all([listProjects(), myMemberships(), listFileNames()]);
    const projects = all.filter((p) => p.user_id === user.id || roles.has(p.id)).map((p) => ({ id: p.id, name: p.name, user_id: p.user_id, environment: p.environment, is_public: p.is_public, role: p.user_id === user.id ? "owner" : roles.get(p.id), files: [], summary: null, repo: !!p.repo_ready, head: p.head, github: p.github, auto_accept: p.auto_accept }));
    const ids = projects.map((p) => p.id);
    const [rows, summaries] = await Promise.all([
        ids.length ? db.from("engine_project_files").select("project_id, file_id, position, engine_files(id, name, environment, updated_at, user_id)").in("project_id", ids).order("position") : Promise.resolve({ data: [] }),
        latestSummaries(ids),
    ]);
    if (rows.error) throw rows.error;
    const byProject = new Map(projects.map((p) => [p.id, p]));
    const inProject = new Set();
    for (const r of rows.data ?? []) {
        const p = byProject.get(r.project_id);
        if (!p || !r.engine_files) continue;
        p.files.push({ ...r.engine_files, position: r.position });
        inProject.add(r.file_id);
    }
    for (const p of projects) p.summary = summaries.get(p.id)?.summary ?? null;
    // A project with a repository shows the repository's files (Lean and sources alike).
    await Promise.all(projects.filter((p) => p.repo).map(async (p) => {
        try {
            const t = await repoTree(p.id);
            p.head = t.head;
            p.files = t.files.map((f, position) => ({ id: repoId(p.id, f.path), name: f.path, user_id: p.user_id, size: f.size, position, repo: { pid: p.id, path: f.path, head: t.head } }));
        } catch (e) { console.warn("project files not loaded:", p.name, e.message); }
    }));
    const files = mine.filter((f) => f.user_id === user.id && !inProject.has(f.id));
    return { projects, files };
}

// Status of a file from a project's latest snapshot summary.
export function fileStatus(summary, name) {
    const c = summary?.by_file?.[name];
    if (!c) return { tone: "zinc", label: "not analysed" };
    if (c.errors) return { tone: "rose", label: `${c.errors} error${c.errors === 1 ? "" : "s"}` };
    if (c.sorries) return { tone: "amber", label: `${c.sorries} sorry` };
    return { tone: "emerald", label: "ok" };
}

// A file list as a tree by "/" in names: [{name, path, file, children}], folders first.
export function toTree(files) {
    const root = { children: new Map() };
    for (const f of files) {
        const parts = f.name.split("/");
        let node = root;
        parts.forEach((part, i) => {
            const last = i === parts.length - 1;
            const key = (last ? "f:" : "d:") + part;
            if (!node.children.has(key)) node.children.set(key, { name: part, path: parts.slice(0, i + 1).join("/"), file: last ? f : null, children: new Map() });
            node = node.children.get(key);
        });
    }
    const toList = (node) => [...node.children.values()].map((n) => ({ ...n, children: toList(n) })).sort((a, b) => (!!a.file - !!b.file) || a.name.localeCompare(b.name));
    return toList(root);
}

// Fuzzy match: every character of `needle` appears in order in `hay`. Returns a
// score (higher is better) or 0.
export function fuzzy(hay, needle) {
    const h = hay.toLowerCase();
    const n = needle.trim().toLowerCase();
    if (!n) return 1;
    if (h.includes(n)) return 3 + (h.startsWith(n) ? 1 : 0);
    let i = 0;
    for (const ch of h) if (ch === n[i]) i++;
    return i === n.length ? 1 : 0;
}
