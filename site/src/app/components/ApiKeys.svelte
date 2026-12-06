<script>
    // API keys for the engine: listed, created and revoked through supabase-js
    // under row-level security (schema-engine.sql). The key is made here in the
    // browser; only its sha256 is stored, so it can be shown exactly once.
    import { onMount } from "svelte";
    import { db } from "../../lib/supabase.js";
    import CodeBlock from "./CodeBlock.svelte";
    import { focus, input as inputClass, primary, small } from "../lib/styles.js";

    let { onkeys } = $props();

    let keys = $state(null); // null while loading
    let loadError = $state("");
    let label = $state("");
    let creating = $state(false);
    let createError = $state("");
    let fresh = $state(null); // {key, prefix} just created, shown once

    let latestLoad = 0;

    async function load() {
        const request = ++latestLoad;
        const { data, error } = await db
            .from("engine_api_keys")
            .select("id, key_prefix, label, created_at, last_used_at, revoked")
            .order("created_at", { ascending: false });
        if (request !== latestLoad) return;
        loadError = error ? error.message : "";
        if (!error) {
            keys = data;
            onkeys(data);
        }
    }

    function hex(bytes) {
        return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }

    async function create(event) {
        event.preventDefault();
        creating = true;
        createError = "";
        try {
            const key = "ek_" + hex(crypto.getRandomValues(new Uint8Array(20)));
            const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
            const { error } = await db.from("engine_api_keys").insert({
                key_hash: hex(new Uint8Array(digest)),
                key_prefix: key.slice(0, 12),
                label: label.trim().slice(0, 80),
            });
            if (error) throw error;
            fresh = { key, prefix: key.slice(0, 12) };
            label = "";
            await load();
        } catch (error) {
            createError = error.message || String(error);
        } finally {
            creating = false;
        }
    }

    async function revoke(row) {
        if (!confirm(`Revoke ${row.key_prefix}…? Requests with this key will be refused from now on.`)) return;
        const { error } = await db.from("engine_api_keys").update({ revoked: true }).eq("id", row.id);
        if (error) loadError = error.message;
        else await load();
    }

    function when(iso) {
        return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "never";
    }

    onMount(() => {
        load();
        return () => { latestLoad++; };
    });
</script>

<div class="space-y-6">
    <div>
        <h2 class="text-base font-semibold text-white">API keys</h2>
        <p class="mt-2 text-sm leading-6 text-zinc-400">
            Send a key as <code class="font-mono text-zinc-200">Authorization: Bearer ek_…</code> to call the engine from scripts with
            the same limits as a signed-in user. A key is shown once, when it is made; we keep only a hash of it. Revoking is immediate.
        </p>
    </div>

    {#if fresh}
        <div class="rounded-lg border border-emerald-400/25 bg-emerald-400/[0.04] p-4" role="status">
            <h3 class="font-semibold text-white">Your new key</h3>
            <p class="mt-1 text-sm text-zinc-400">Copy it now. It won't be shown again.</p>
            <div class="mt-3"><CodeBlock code={fresh.key} label={fresh.prefix + "…"} tone="ring-emerald-400/20" /></div>
            <button type="button" onclick={() => (fresh = null)} class="mt-2 {small}">I've saved it</button>
        </div>
    {/if}

    <form onsubmit={create} class="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div class="min-w-0 flex-1">
            <label for="key-label" class="block text-sm font-medium text-zinc-200">Label</label>
            <input id="key-label" type="text" bind:value={label} maxlength="80" placeholder="laptop, CI, …" autocomplete="off"
                class="mt-2 {inputClass}" aria-describedby={createError ? "key-error" : undefined} />
        </div>
        <button type="submit" disabled={creating} class={primary}>{creating ? "Creating…" : "Create key"}</button>
    </form>
    {#if createError}<p id="key-error" class="text-sm text-rose-300" role="alert">{createError}</p>{/if}

    {#if loadError}
        <p class="rounded-xl border border-rose-400/25 bg-rose-400/[0.05] p-4 text-sm text-rose-200" role="alert">{loadError}</p>
    {:else if keys === null}
        <p class="text-sm text-zinc-500" role="status">Loading…</p>
    {:else if keys.length === 0}
        <p class="rounded-lg border border-dashed border-white/10 p-6 text-center text-sm text-zinc-500">No keys yet.</p>
    {:else}
        <ul class="divide-y divide-white/5 rounded-lg border border-white/10">
            {#each keys as row (row.id)}
                <li class="flex flex-wrap items-center gap-x-4 gap-y-1 p-4 {row.revoked ? 'opacity-60' : ''}">
                    <div class="min-w-0 flex-1">
                        <p class="flex flex-wrap items-center gap-2">
                            <span class="font-mono text-sm text-zinc-100">{row.key_prefix}…</span>
                            {#if row.label}<span class="truncate text-sm text-zinc-300">{row.label}</span>{/if}
                            {#if row.revoked}<span class="rounded-full bg-zinc-400/10 px-2 py-0.5 text-xs text-zinc-400 ring-1 ring-zinc-400/20 ring-inset">revoked</span>{/if}
                        </p>
                        <p class="mt-1 text-xs text-zinc-500">Created {when(row.created_at)} · last used {when(row.last_used_at)}</p>
                    </div>
                    {#if !row.revoked}
                        <button type="button" onclick={() => revoke(row)} class="inline-flex h-8 items-center rounded-md border border-white/10 px-2.5 text-xs text-zinc-300 transition hover:border-rose-400/40 hover:text-rose-200 {focus}">Revoke</button>
                    {/if}
                </li>
            {/each}
        </ul>
    {/if}
</div>
