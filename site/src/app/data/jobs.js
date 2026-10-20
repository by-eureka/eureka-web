// The Eureka prover's `jobs` table (schema.sql): theorems the user submitted at
// /app/ and the proofs the harness found. Read only here.
import { db } from "../../lib/supabase.js";

export async function listJobs(limit = 100) {
    const { data, error } = await db
        .from("jobs")
        .select("id, created_at, lean, theorems, status, started_at, finished_at, proof, log, provider, model, usage, cost_usd, pool")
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
