// The Eureka prover's status and the user's own model key (schema-byok.sql, schema-workflows.sql).
//
// `prover_status` (one row, written by worker.py) says which model credentials serve jobs
// (the service's DeepSeek key, or the VISTA deployment) and where the sandboxes run;
// `model_keys` holds the user's DeepSeek key, spend limit and usage counters. The key column
// is write-only for the browser: it can be set and replaced but never read back.
import { db } from "../../lib/supabase.js";

export const PROVIDER = "deepseek";
export const FALLBACK_MODEL = "deepseek-flash"; // DeepSeek V4.1 Flash
export const FALLBACK_MODEL_LABEL = "DeepSeek V4.1 Flash";
export const PROVIDER_KEYS_URL = "https://platform.deepseek.com/api_keys";
// USD per million tokens, DeepSeek's peak list price (off-peak is half); the worker uses the same.
export const PRICING = { "deepseek-flash": { input: 0.3, cached: 0.006, output: 1.2 } };
export const PRICING_NOTE = "estimated at DeepSeek's peak list price (off-peak is half)";

export async function getProverStatus() {
    const { data, error } = await db.from("prover_status").select("*").eq("id", 1).maybeSingle();
    if (error) throw error;
    return data;
}

// Live updates; returns the unsubscribe function.
export function watchProverStatus(onchange) {
    const channel = db.channel("prover_status").on("postgres_changes", { event: "*", schema: "public", table: "prover_status" }, onchange).subscribe();
    return () => db.removeChannel(channel);
}

// The worker probes the model endpoints and the sandboxes every 30 s; a status older than
// this means the worker itself is down.
//   serving: whose model credentials a job runs on right now: "eureka-deepseek" (the DeepSeek
//            key the service provides for everyone), "vista" (Eureka's VISTA deployment) or ""
//   sandboxes: "tapis" = a TACC pod per proof agent, "local" = a container per agent on our server
export const SERVICE_KEY = "eureka-deepseek";
export function proverState(status, now = Date.now()) {
    if (!status) return { kind: "unknown", label: "Prover status unknown", detail: "The prover has not reported yet." };
    const age = now - new Date(status.worker_alive_at ?? status.checked_at).getTime();
    if (age > 5 * 60 * 1000) return { kind: "down", label: "Prover worker not running", detail: `Last heard from ${Math.round(age / 60000)} min ago.` };
    const sandboxes = status.pool === "local" ? "on our server" : status.pool === "tapis" ? "TACC pods, one per agent" : "";
    const fallback = status.pool === "local";
    const runtime = [status.harness && `harness ${status.harness}`, status.lean].filter(Boolean).join(" · ");
    const common = { sandboxes, fallback, sandboxDetail: status.pool_detail, runtime, serving: status.serving ?? "", credit: Number(status.user_credit_usd) || 0,
        search: { on: !!status.retrieval, detail: status.retrieval_detail } };
    if (status.pool_online === false) return { ...common, kind: "pool", label: "Sandboxes unavailable", detail: status.pool_detail || "Neither TACC pods nor the server's containers can start." };
    if (status.serving === SERVICE_KEY) return { ...common, kind: "online", label: "Prover online", credentials: `Eureka's DeepSeek key · ${FALLBACK_MODEL_LABEL}`, detail: status.serving_detail };
    if (status.serving === "vista" || (status.serving == null && status.vista_online)) return { ...common, kind: "online", label: "Prover online", credentials: `Eureka's VISTA deployment · ${status.model || "the model"}${status.vista_via === "litellm" ? " via TACC's gateway" : ""}`, detail: status.serving_detail || `${status.model || "the model"} on ${status.endpoint || "VISTA"}.` };
    return { ...common, kind: "offline", label: "No model available", detail: status.serving_detail || status.detail || "No model credentials are usable right now." };
}

// What this account has used of the service's key so far (finished jobs; RLS limits to own jobs).
export async function getServiceSpend() {
    const { data, error } = await db.from("jobs").select("cost_usd").eq("provider", SERVICE_KEY).not("cost_usd", "is", null);
    if (error) throw error;
    return (data ?? []).reduce((n, r) => n + (Number(r.cost_usd) || 0), 0);
}

const KEY_COLUMNS = "user_id, provider, key_hint, model, spend_limit_usd, use_when, spent_usd, input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, jobs_run, last_used_at, last_error, created_at, updated_at";

export async function getModelKey() {
    const { data, error } = await db.from("model_keys").select(KEY_COLUMNS).eq("provider", PROVIDER).maybeSingle();
    if (error) throw error;
    return data;
}

// Create or update the user's key. `apiKey` empty on an update keeps the stored key.
export async function saveModelKey({ apiKey, spendLimit, useWhen, existing }) {
    const limit = Number(spendLimit);
    if (!(limit > 0 && limit <= 1000)) throw new Error("Set a spend limit between $0.01 and $1000.");
    if (!["offline", "always"].includes(useWhen)) throw new Error("Choose when the key is used.");
    const key = (apiKey ?? "").trim();
    if (!existing && key.length < 20) throw new Error("Paste your DeepSeek API key.");
    if (key && (key.length < 20 || key.length > 400 || /\s/.test(key))) throw new Error("That does not look like a DeepSeek API key.");
    const fields = { spend_limit_usd: limit, use_when: useWhen, model: FALLBACK_MODEL };
    if (key) { fields.api_key = key; fields.key_hint = key.slice(-4); }
    const q = existing
        ? db.from("model_keys").update(fields).eq("provider", PROVIDER).eq("user_id", existing.user_id)
        : db.from("model_keys").insert({ ...fields, provider: PROVIDER });
    const { error } = await q;
    if (error) throw error;
}

export async function removeModelKey() {
    const { error } = await db.from("model_keys").delete().eq("provider", PROVIDER);
    if (error) throw error;
}

export function keyBudget(key) {
    if (!key) return null;
    const spent = Number(key.spent_usd) || 0;
    const limit = Number(key.spend_limit_usd) || 0;
    return { spent, limit, remaining: Math.max(limit - spent, 0), exhausted: spent >= limit, fraction: limit ? Math.min(spent / limit, 1) : 0 };
}

export function usd(n, digits = 2) {
    const v = Number(n) || 0;
    if (v > 0 && v < 0.01) return "<$0.01";
    return "$" + v.toFixed(digits);
}

// Token counts in a short form: 950, 12.3k, 4.2M.
export function tokens(n) {
    const v = Number(n) || 0;
    if (v < 1000) return String(v);
    if (v < 1e6) return (v / 1000).toFixed(v < 10000 ? 1 : 0) + "k";
    return (v / 1e6).toFixed(1) + "M";
}

// "12.3k in (4.1k cached) · 2.2k out (1.1k reasoning) · 9 turns"
export function usageLine(usage) {
    if (!usage) return "";
    const parts = [`${tokens(usage.input_tokens)} in${usage.cached_input_tokens ? ` (${tokens(usage.cached_input_tokens)} cached)` : ""}`,
        `${tokens(usage.output_tokens)} out${usage.reasoning_tokens ? ` (${tokens(usage.reasoning_tokens)} reasoning)` : ""}`];
    if (usage.turns != null) parts.push(`${usage.turns} turn${usage.turns === 1 ? "" : "s"}`);
    return parts.join(" · ");
}

export function providerLabel(job) {
    if (job?.provider === SERVICE_KEY) return "Eureka's DeepSeek key";
    if (job?.provider === PROVIDER) return "your DeepSeek key";
    if (job?.provider === "vista") return "Eureka on VISTA";
    return "";
}

// Proving needs our approval per TACC account (schema-lockdown.sql: prover_access; the
// database refuses a job from anyone else). The caller's own row: null when they never asked,
// else "requested" | "approved" | "denied".
export async function getProverAccess() {
    const { data, error } = await db.from("prover_access").select("status").maybeSingle();
    if (error) throw new Error(error.message);
    return data?.status ?? null;
}

// Ask for it (a note says who is asking); returns the row's status.
export async function requestProverAccess(note = "") {
    const { data, error } = await db.rpc("request_prover_access", { note });
    if (error) throw new Error(error.message);
    return data;
}
