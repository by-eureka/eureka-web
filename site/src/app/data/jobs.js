// The Eureka prover's `jobs` table (schema.sql, schema-workflows.sql): what the user
// submitted at /app/prove (a workflow on one Lean file or a project, perhaps with an informal
// source) and what the harness returned (a verified proof, a report, candidate files).
import { db } from "../../lib/supabase.js";
import { workflowOf } from "../../lib/lean.js";

// Submit a job. `files` is the project (several {path, content}) or one {content}.
export async function submitJob({ workflow, files, project, names, prompt, paper, refute }) {
    const primary = files.find((f) => /\bsorry\b/.test(f.content)) ?? files[0];
    const spec = {};
    if (project) spec.files = files.map((f) => ({ path: f.path, content: f.content }));
    if (prompt?.trim()) spec.prompt = prompt.trim();
    if (paper?.arxiv) spec.paper = { arxiv: paper.arxiv };
    else if (paper?.text?.trim()) spec.paper = { text: paper.text, name: paper.name || "pasted text" };
    if (refute) spec.refute = refute;
    const row = { workflow, lean: primary?.content?.trim() ? primary.content : "-- (nothing yet)\n", theorems: names };
    if (Object.keys(spec).length) row.spec = spec;
    const { error } = await db.from("jobs").insert(row);
    if (error) throw error;
}

// The Lean files a job was given: its project, or the one file.
export function jobFiles(job) {
    const files = job?.spec?.files;
    return Array.isArray(files) && files.length ? files : [{ path: "", content: job?.lean ?? "" }];
}

// What to call a job in a list: its theorems, else what it was asked to do.
export function jobTitle(job) {
    if (job?.theorems?.length) return job.theorems.join(", ");
    const paper = job?.spec?.paper;
    if (paper?.arxiv) return `arXiv:${paper.arxiv}`;
    if (paper?.name) return paper.name;
    const prompt = (job?.spec?.prompt ?? "").replace(/\s+/g, " ").trim();
    if (prompt) return prompt.length > 90 ? prompt.slice(0, 90) + "…" : prompt;
    const files = job?.spec?.files;
    return files?.length ? files.map((f) => f.path).join(", ") : workflowOf(job).label;
}

// What the pages read of a job. A pasted paper's text (up to 1.5 MB in spec.paper.text) is
// never fetched back, and the list takes only the parts of the live summary its one-line
// status needs (the files as they stand are for the job's own page).
const BASE_COLUMNS = "id, created_at, lean, theorems, status, started_at, finished_at, proof, log, provider, model, usage, cost_usd, pool, retrieval, cancel_requested_at, workflow, report, result_files, harness, "
    + "spec_files:spec->files, spec_prompt:spec->>prompt, spec_refute:spec->>refute, paper_arxiv:spec->paper->>arxiv, paper_name:spec->paper->>name";
const LIST_COLUMNS = BASE_COLUMNS + ", progress_agents:progress->agents, progress_tools:progress->tools, progress_turns:progress->turns";
const JOB_COLUMNS = BASE_COLUMNS + ", user_id, progress";

// A row as selected above, back in the table's shape (spec, progress).
function shape(row) {
    if (!row) return row;
    const { spec_files, spec_prompt, spec_refute, paper_arxiv, paper_name, progress_agents, progress_tools, progress_turns, ...job } = row;
    const spec = {};
    if (spec_files) spec.files = spec_files;
    if (spec_prompt) spec.prompt = spec_prompt;
    if (spec_refute) spec.refute = spec_refute;
    if (paper_arxiv || paper_name) spec.paper = { arxiv: paper_arxiv ?? null, name: paper_name ?? null };
    job.spec = Object.keys(spec).length ? spec : null;
    if (!("progress" in job)) job.progress = progress_agents || progress_tools ? { agents: progress_agents ?? [], tools: progress_tools ?? {}, turns: progress_turns ?? 0 } : null;
    return job;
}

export async function listJobs(limit = 100) {
    const { data, error } = await db
        .from("jobs")
        .select(LIST_COLUMNS + ", project_id, request_id")
        .eq("user_id", (await db.auth.getUser()).data?.user?.id ?? "00000000-0000-0000-0000-000000000000")   // teammates' project runs are readable too; this is your record
        .order("created_at", { ascending: false })
        .limit(limit);
    if (error) throw error;
    return (data ?? []).map(shape);
}

export function jobElapsed(job) {
    const start = job.started_at ? new Date(job.started_at).getTime() : null;
    if (!start) return null;
    const end = job.finished_at ? new Date(job.finished_at).getTime() : Date.now();
    return end - start;
}



export async function getJob(id) {
    const { data, error } = await db.from("jobs").select(JOB_COLUMNS).eq("id", id).maybeSingle();
    if (error) throw error;
    return shape(data);
}

// The harness trace of a job as the worker streamed it (schema-live.sql), in order.
export async function listJobEvents(jobId, signal) {
    // New events arrive through Realtime. Start with the newest stored row so a
    // busy job cannot extend the read, then follow seq across server page limits.
    const events = [];
    let before;
    for (;;) {
        let query = db.from("job_events").select("seq, ts, attempt, event, turn, data")
            .eq("job_id", jobId).order("seq", { ascending: false }).limit(1000);
        if (before !== undefined) query = query.lt("seq", before);
        if (signal) query = query.abortSignal(signal);
        const { data, error } = await query;
        if (error) throw error;
        if (!data?.length) return events.reverse();
        events.push(...data);
        before = data.at(-1).seq;
    }
}

// Live updates for one job: its row and new events. Returns the unsubscribe function.
export function watchJob(jobId, { onJob, onEvent, onReady }) {
    const channel = db.channel(`job-${jobId}`)
        .on("postgres_changes", { event: "UPDATE", schema: "public", table: "jobs", filter: `id=eq.${jobId}` }, (p) => { const { spec, ...row } = p.new ?? {}; onJob?.(row); })
        .on("postgres_changes", { event: "INSERT", schema: "public", table: "job_events", filter: `job_id=eq.${jobId}` }, (p) => onEvent?.(p.new))
        .subscribe(status => { if (status === "SUBSCRIBED") onReady?.(); });
    return () => db.removeChannel(channel);
}

// One line on what a running job is doing: "turn 3 · thinking for 4.2 min · 2 lean_check".
export function progressLine(progress, now = Date.now()) {
    if (!progress) return "";
    const live = (progress.agents ?? []).filter((a) => a.status === "running");
    const a = live[0];
    const parts = [];
    if (a) {
        parts.push(`turn ${a.turns || progress.turns || 0}`);
        const since = a.since ? now - new Date(a.since).getTime() : null;
        const forHow = since != null && since > 15000 ? ` for ${since >= 60000 ? (since / 60000).toFixed(1) + " min" : Math.round(since / 1000) + " s"}` : "";
        parts.push(phaseLabel(a) + forHow);
        if (live.length > 1) parts.push(`${live.length} agents`);
    }
    const tools = Object.entries(progress.tools ?? {}).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([n, c]) => `${c} ${n}`);
    if (tools.length) parts.push(tools.join(", "));
    return parts.join(" · ");
}

export function phaseLabel(a) {
    if (!a) return "";
    switch (a.phase) {
        case "thinking": return a.streaming === "reasoning" ? "reasoning" : a.streaming === "answer" ? "writing its answer" : a.streaming === "tool call" ? "preparing a tool call" : "waiting for the model";
        case "tool": return `running ${a.tool ?? "a tool"}`;
        case "deciding": return "deciding the next step";
        case "attaching sandbox": return "attaching a sandbox to the Lean pool";
        case "starting sandbox": return a.pod ? (a.pod_ready_s != null ? "its TACC pod is up; loading Lean and Mathlib in it (a few minutes on a fresh pod)" : `starting its TACC pod${a.pod_status ? ` (${a.pod_status})` : ""}`) : "starting its sandbox";
        case "handed back": return "handed its work back to the lead";
        case "reported": return "wrote its report";
        case "compacting": return "summarising a full context to continue";
        case "starting": return "starting";
        case "submitted": return "submitted a candidate";
        case "verifying": return "verifying with Lean";
        case "retrying": return "retrying the model request";
        case "error": return "model error";
        default: return a.phase ?? "";
    }
}

// Ask the worker to stop a queued or running job (the only change a user may make to a job).
export async function cancelJob(id) {
    const { data, error } = await db.from("jobs").update({ cancel_requested_at: new Date().toISOString() })
        .eq("id", id).in("status", ["queued", "running"]).is("cancel_requested_at", null)
        .select("cancel_requested_at").maybeSingle();
    if (error) throw error;
    return data?.cancel_requested_at ?? null;
}

export const JOB_STATUS = {
    queued: { label: "Queued", tone: "zinc" },
    running: { label: "Working on it", tone: "sky" },
    verified: { label: "Proved", tone: "emerald" },
    reported: { label: "Report ready", tone: "sky" },
    failed: { label: "No proof found", tone: "rose" },
    cancelled: { label: "Stopped", tone: "zinc" },
};
export const stoppable = (job) => job && (job.status === "queued" || job.status === "running");

// A failed job that never ran an agent (the harness refused to start: a theorem name not found
// in the file, a toolchain problem) is "could not start", with the harness's error, not "no
// proof found".
export function startError(job) {
    if (!job || job.status !== "failed") return null;
    const usage = job.usage;
    if (usage && (usage.turns > 0 || (usage.attempts ?? []).length)) return null;
    const m = /^(?:Error|error): ?(.+)$/m.exec(job.log ?? "");
    if (m) return m[1].trim();
    if (job.log && !/pool:/.test(job.log)) return job.log.trim().split("\n")[0].slice(0, 400);
    return null;
}

export function jobStatus(job) {
    if (startError(job)) return { label: "Could not start", tone: "amber" };
    const w = workflowOf(job);
    if (job?.status === "verified" && w.group === "Improve") return { label: "Improved and checked", tone: "emerald" };
    if (job?.status === "verified" && w.id === "disprove") return { label: "Refuted", tone: "emerald" };
    if (job?.status === "reported" && w.group === "Formalize") return { label: "Draft ready", tone: "sky" };
    if (job?.status === "failed" && w.ends !== "verified") return { label: "Did not finish", tone: "rose" };
    if (job?.status === "failed" && w.group === "Improve") return { label: "No improvement verified", tone: "rose" };
    return JOB_STATUS[job?.status] ?? JOB_STATUS.queued;
}

// Where a job's sandboxes ran.
export function sandboxLabel(job) {
    if (job?.pool === "tapis") return "TACC pods";
    if (job?.pool === "local") return "sandboxes on our server";
    return "";
}
