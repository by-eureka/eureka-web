// The Eureka prover's `jobs` table (schema.sql): theorems the user submitted at
// /app/ and the proofs the harness found. Read only here.
import { db } from "../../lib/supabase.js";

export async function listJobs(limit = 100) {
    const { data, error } = await db
        .from("jobs")
        .select("id, created_at, lean, theorems, status, started_at, finished_at, proof, log, provider, model, usage, cost_usd, pool, progress, retrieval, cancel_requested_at")
        .order("created_at", { ascending: false })
        .limit(limit);
    if (error) throw error;
    return data ?? [];
}

export function jobElapsed(job) {
    const start = job.started_at ? new Date(job.started_at).getTime() : null;
    if (!start) return null;
    const end = job.finished_at ? new Date(job.finished_at).getTime() : Date.now();
    return end - start;
}

const JOB_COLUMNS = "id, created_at, lean, theorems, status, started_at, finished_at, proof, log, provider, model, usage, cost_usd, pool, progress, retrieval, cancel_requested_at";

export async function getJob(id) {
    const { data, error } = await db.from("jobs").select(JOB_COLUMNS).eq("id", id).maybeSingle();
    if (error) throw error;
    return data;
}

// The harness trace of a job as the worker streamed it (schema-live.sql), in order.
export async function listJobEvents(jobId) {
    const { data, error } = await db.from("job_events").select("seq, ts, attempt, event, turn, data").eq("job_id", jobId).order("seq").limit(5000);
    if (error) throw error;
    return data ?? [];
}

// Live updates for one job: its row and new events. Returns the unsubscribe function.
export function watchJob(jobId, { onJob, onEvent }) {
    const channel = db.channel(`job-${jobId}`)
        .on("postgres_changes", { event: "UPDATE", schema: "public", table: "jobs", filter: `id=eq.${jobId}` }, (p) => onJob?.(p.new))
        .on("postgres_changes", { event: "INSERT", schema: "public", table: "job_events", filter: `job_id=eq.${jobId}` }, (p) => onEvent?.(p.new))
        .subscribe();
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
    const { error } = await db.from("jobs").update({ cancel_requested_at: new Date().toISOString() }).eq("id", id);
    if (error) throw error;
}

export const JOB_STATUS = {
    queued: { label: "Queued", tone: "zinc" },
    running: { label: "Working on it", tone: "sky" },
    verified: { label: "Proved", tone: "emerald" },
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
    return JOB_STATUS[job?.status] ?? JOB_STATUS.queued;
}
