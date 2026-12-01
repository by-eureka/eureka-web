// The Eureka prover's status and the account's own model setting (schema-models.sql).
//
// `prover_status` (one row, written by worker.py) says whether the service has a model of its
// own right now (one the operator provides for everyone, or the VISTA deployment at TACC) and
// where the sandboxes run. `model_keys` holds the account's choice: a gateway (any endpoint
// that speaks OpenAI's Responses API), a model of that gateway, the account's API key, a spend
// limit and the usage counters. The key column is write-only for the browser: it can be set and
// replaced but never read back.
import { db } from "../../lib/supabase.js";

// Gateways offered in the form. `base` is what the prover posts to (`<base>/responses`);
// "custom" takes any https address. Nothing here is a default the service uses by itself.
export const GATEWAYS = [
    { id: "openrouter", label: "OpenRouter", base: "https://openrouter.ai/api/v1", keys: "https://openrouter.ai/keys", models: "https://openrouter.ai/models",
      modelHint: "the model's id as OpenRouter lists it, like vendor/model-name", priced: true },
    { id: "openai", label: "OpenAI", base: "https://api.openai.com/v1", keys: "https://platform.openai.com/api-keys", models: "https://platform.openai.com/docs/models",
      modelHint: "the model's id as OpenAI lists it", priced: false },
    { id: "custom", label: "Another gateway", base: "", keys: "", models: "",
      modelHint: "the model's id as your gateway lists it", priced: false },
];
export const gatewayOf = (id) => GATEWAYS.find((g) => g.id === id) ?? GATEWAYS[GATEWAYS.length - 1];
export const hostOf = (url) => { try { return new URL(url).host; } catch { return ""; } };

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
//   serving: the model the service itself has for a job right now: "shared" (one the operator
//            provides for everyone), "vista" (the deployment at TACC) or "" (none: an account
//            needs its own model setting)
//   sandboxes: "tapis" = a TACC pod per proof agent, "local" = a container per agent on our server
export const SERVICE_KEY = "shared";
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
    if (status.serving === SERVICE_KEY) return { ...common, kind: "online", label: "Prover online", credentials: `a model Eureka provides · ${status.model || "the model"}`, detail: status.serving_detail };
    if (status.serving === "vista") return { ...common, kind: "online", label: "Prover online", credentials: `Eureka's VISTA deployment at TACC · ${status.model || "the model"}${status.vista_via === "litellm" ? " via TACC's gateway" : ""}`, detail: status.serving_detail || `${status.model || "the model"} on ${status.endpoint || "VISTA"}.` };
    // The prover itself is up; it just has no model of its own, so each account brings one.
    return { ...common, kind: "own", label: "Prover online", detail: status.serving_detail || "Eureka provides no model of its own right now." };
}

// What this account has used of the model the service provides (finished jobs; RLS limits to own jobs).
export async function getServiceSpend() {
    const { data, error } = await db.from("jobs").select("cost_usd").eq("provider", SERVICE_KEY).not("cost_usd", "is", null);
    if (error) throw error;
    return (data ?? []).reduce((n, r) => n + (Number(r.cost_usd) || 0), 0);
}

const KEY_COLUMNS = "user_id, provider, gateway, base_url, model, key_hint, spend_limit_usd, use_when, price_input, price_cached, price_output, checked_at, check_error, spent_usd, input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, jobs_run, last_used_at, last_error, created_at, updated_at";

export async function getModelKey() {
    const { data, error } = await db.from("model_keys").select(KEY_COLUMNS).maybeSingle();
    if (error) throw error;
    return data;
}

// Is the setting usable? "checking" until the worker has tried it (within about half a minute
// of a save), then "ok" or "failed" with the gateway's answer.
export function keyCheck(key) {
    if (!key) return null;
    if (!key.checked_at) return { state: "checking", text: "Trying it with your gateway…" };
    if (key.check_error) return { state: "failed", text: key.check_error };
    return { state: "ok", text: "The gateway answered with this key and model." };
}

// The gateway's address as the prover will call it, or an Error saying what is wrong with it.
export function gatewayBase(text) {
    const value = (text ?? "").trim().replace(/\/+$/, "");
    let url;
    try { url = new URL(value); } catch { throw new Error("Give the gateway's address, like https://gateway.example/v1."); }
    if (url.protocol !== "https:") throw new Error("The gateway's address must start with https://.");
    if (url.username || url.password || url.search || url.hash) throw new Error("The gateway's address cannot carry a user name, a query or a fragment; the key goes in its own field.");
    if (!/^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/.test(value) || value.length > 300) throw new Error("That gateway address has characters we cannot use.");
    return value;
}

const price = (text, what) => {
    if (text === "" || text == null) return null;
    const v = Number(text);
    if (!(v >= 0 && v < 1e5)) throw new Error(`The ${what} price must be a number of dollars per million tokens.`);
    return v;
};

// Create or update the account's model setting. `apiKey` empty on an update keeps the stored key.
export async function saveModelKey({ gateway, baseUrl, model, apiKey, spendLimit, useWhen, priceInput, priceCached, priceOutput, existing }) {
    const base = gatewayBase(gatewayOf(gateway).base || baseUrl);
    const name = (model ?? "").trim();
    if (!name || /\s/.test(name) || name.length > 200) throw new Error("Give the model's id exactly as the gateway lists it (no spaces).");
    const limit = Number(spendLimit);
    if (!(limit > 0 && limit <= 1000)) throw new Error("Set a spend limit between $0.01 and $1000.");
    if (!["offline", "always"].includes(useWhen)) throw new Error("Choose when your model is used.");
    const key = (apiKey ?? "").trim();
    if (!existing && key.length < 20) throw new Error("Paste your API key for this gateway.");
    if (key && (key.length < 20 || key.length > 400 || /\s/.test(key))) throw new Error("That does not look like an API key.");
    if (existing && !key && base !== existing.base_url) throw new Error("You changed the gateway: paste the key for the new one (a key is never sent to a gateway it was not saved for).");
    const fields = { gateway: gatewayOf(gateway).id, base_url: base, model: name, spend_limit_usd: limit, use_when: useWhen,
        price_input: price(priceInput, "input"), price_cached: price(priceCached, "cached-input"), price_output: price(priceOutput, "output") };
    if ((fields.price_input == null) !== (fields.price_output == null)) throw new Error("Give both the input and the output price, or neither.");
    if (key) { fields.api_key = key; fields.key_hint = key.slice(-4); }
    const q = existing
        ? db.from("model_keys").update(fields).eq("user_id", existing.user_id)
        : db.from("model_keys").insert(fields);
    const { error } = await q;
    if (error) throw error;
}

export async function removeModelKey() {
    const { error } = await db.from("model_keys").delete().not("user_id", "is", null);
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
    if (job?.provider === SERVICE_KEY) return "a model Eureka provides";
    if (job?.provider === "own") return "your own model key";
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
