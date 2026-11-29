<script>
    // The Eureka rail of a project: every request made in the workbench as a thread. While
    // one runs, what the agent is doing in a sentence; when it is back, how far the result
    // can be trusted and the way to review, accept or turn it down; replies continue a thread
    // on the same branch.
    import { onMount } from "svelte";
    import { listRequests, watchProject, jobProgress, resolveRequest, ask, repoRestore, repoLog } from "../data/repo.js";
    import { phaseLabel } from "../data/jobs.js";
    import { updateProject } from "../data/projects.js";
    import { trustOf } from "../lib/trust.js";
    import { workflowOf } from "../../lib/lean.js";
    import { auth, toast } from "../lib/stores.svelte.js";
    import { href } from "../lib/router.js";
    import { ago, ms } from "../lib/format.js";
    import { badge, btn, primary, small, link, focus, input as inputClass, checkbox } from "../lib/styles.js";

    let { project, onreview, onask, onmoved, canWrite = false } = $props();
    let requests = $state(null);
    let live = $state({}); // job id -> light progress
    let reply = $state({}); // thread id -> text
    let now = $state(Date.now());
    let showSettings = $state(false);
    let stopping = $state(new Set()); // requests whose Stop was pressed and has not taken effect yet
    let seenNote = $state(typeof localStorage !== "undefined" && localStorage.getItem("eureka.rail.note") === "1");
    const STATUS = {
        queued: ["Waiting for a prover slot", "zinc"], running: ["Working", "sky"], suggested: ["Suggestion ready", "amber"], reported: ["Report", "sky"],
        accepted: ["Accepted", "emerald"], rejected: ["Turned down", "zinc"], failed: ["Did not finish", "rose"], cancelled: ["Stopped", "zinc"],
    };
    const threads = $derived.by(() => {
        const roots = new Map();
        for (const r of [...(requests ?? [])].reverse()) {
            const key = r.parent_id ?? r.id;
            if (!roots.has(key)) roots.set(key, []);
            roots.get(key).push(r);
        }
        return [...roots.entries()].map(([id, runs]) => ({ id, runs, last: runs[runs.length - 1] })).sort((a, b) => b.last.created_at.localeCompare(a.last.created_at));
    });
    const open = $derived((requests ?? []).filter((r) => r.status === "suggested").length);
    export function count() { return open; }

    async function load() { try { requests = await listRequests(project.id); } catch (e) { requests = requests ?? []; toast(e.message || String(e), { tone: "rose" }); } }
    async function poll() {
        now = Date.now();
        for (const r of (requests ?? []).filter((x) => (x.status === "running" || x.status === "queued") && x.job_id)) {
            try { const p = await jobProgress(r.job_id); if (p) live = { ...live, [r.job_id]: p }; } catch { /* next round */ }
        }
    }
    function scopeText(r) {
        const s = r.scope ?? {};
        if (s.source?.path) return `a passage of ${s.source.path.replace(/^sources\//, "")}${s.source.label ? ` (${s.source.label})` : ""}`;
        if (s.kind === "declaration") return s.name;
        if (s.kind === "selection") return `${s.path} · line${s.to_line && s.to_line !== s.from_line ? `s ${s.from_line}–${s.to_line}` : ` ${s.from_line}`}`;
        if (s.kind === "file") return s.path;
        return "the whole project";
    }
    function doing(r) {
        const p = live[r.job_id];
        const a = (p?.agents ?? []).filter((x) => x.status === "running")[0];
        if (!a) return r.status === "queued" ? "Waiting for a prover slot…" : "Starting…";
        const since = a.since ? now - new Date(a.since).getTime() : 0;
        const others = (p.agents ?? []).filter((x) => x.status === "running").length - 1;
        return `Turn ${a.turns || 1}: ${phaseLabel(a)}${since > 20000 ? ` for ${ms(since)}` : ""}${others > 0 ? ` · ${others} helper${others === 1 ? "" : "s"} at work` : ""}`;
    }
    async function act(r, action) {
        try { await resolveRequest(project.id, r.id, action); if (action === "cancel") stopping = new Set([...stopping, r.id]); if (action === "cancel") toast("Stopping… the agent saves its work and its sandbox is removed; that can take a minute.", { timeout: 5000 }); }
        catch (e) { toast(e.message || String(e), { tone: "rose" }); }
    }
    async function send(thread) {
        const text = (reply[thread.id] ?? "").trim();
        if (!text) return;
        const last = thread.last;
        try {
            await ask(project.id, { workflow: last.workflow, prompt: text, parent_id: thread.id, scope: last.scope, theorems: last.scope?.kind === "declaration" && last.scope.name ? [last.scope.name] : [] });
            reply = { ...reply, [thread.id]: "" };
        } catch (e) { toast(e.message || String(e), { tone: "rose" }); }
    }
    // Take an accepted suggestion out again: the project goes back to the commit before it.
    async function undo(r) {
        if (!confirm("Put the project back to how it was just before this was accepted? Anything saved after it is kept in the history and can be restored.")) return;
        try {
            const commits = await repoLog(project.id, { limit: 200 });
            const at = commits.findIndex((c) => c.commit === r.accepted_commit);
            if (at < 0 || !commits[at + 1]) { toast("That commit is no longer in the history.", { tone: "amber" }); return; }
            const out = await repoRestore(project.id, commits[at + 1].commit);
            toast("Undone. The project is as it was before.", { tone: "emerald" });
            onmoved?.(out.head);
        } catch (e) { toast(e.message || String(e), { tone: "rose" }); }
    }
    async function setAuto(on) {
        try { await updateProject(project.id, { auto_accept: on }); project.auto_accept = on; toast(on ? "Proofs and golfs that Lean's kernel has checked now go straight into the project." : "Every suggestion waits for you again.", { timeout: 3500 }); }
        catch (e) { toast(e.message || String(e), { tone: "rose" }); }
    }
    function dismissNote() { seenNote = true; try { localStorage.setItem("eureka.rail.note", "1"); } catch { /* fine */ } }

    onMount(() => {
        load();
        const unwatch = watchProject(project.id, { onRequest: () => load(), onProject: (p) => onmoved?.(p.head) });
        const timer = setInterval(poll, 5000);
        poll();
        return () => { unwatch(); clearInterval(timer); };
    });
</script>

<div class="flex flex-col gap-2 p-1">
    <div class="flex items-center gap-2">
        {#if canWrite}<button type="button" onclick={() => onask?.()} class={primary}><span>Ask Eureka</span></button>{/if}
        <span class="text-xs text-zinc-500">select a declaration or lines, then <span class="font-mono text-zinc-300">⌘I</span></span>
        <button type="button" onclick={() => (showSettings = !showSettings)} aria-expanded={showSettings} class="{small} ml-auto">Settings</button>
    </div>
    {#if showSettings}
        <div class="rounded-md border border-white/10 bg-white/[0.02] p-2 text-xs leading-5 text-zinc-400">
            <label class="flex items-start gap-2"><input type="checkbox" class="{checkbox} mt-0.5" checked={!!project.auto_accept} disabled={!canWrite} onchange={(e) => setAuto(e.currentTarget.checked)} />
                <span><span class="text-zinc-200">Let checked proofs in without asking.</span> A proof or a golf goes straight into the project when Lean's kernel has verified it against your statements and you have not edited the same files meanwhile. Drafts, refactors and anything that touches a statement always wait for you. Every such commit is in the history and can be undone.</span></label>
        </div>
    {/if}
    {#if !seenNote}
        <div class="rounded-md border border-sky-400/20 bg-sky-400/[0.05] p-2 text-xs leading-5 text-zinc-300">
            <p class="font-medium text-white">How this works</p>
            <p>Eureka never changes your files on its own. It works on a copy and hands back a suggestion, labelled <span class="text-emerald-300">Checked by Lean's kernel</span>, <span class="text-amber-300">Not certified</span> or <span class="text-rose-300">Unfinished</span>. You accept all of it, part of it, or none, and anything accepted can be undone.</p>
            <button type="button" onclick={dismissNote} class="{link} mt-1">Got it</button>
        </div>
    {/if}
    {#if requests === null}
        <div class="wb-skeleton h-20"></div>
    {:else if !threads.length}
        <p class="p-3 text-center text-sm text-zinc-500">Nothing asked yet. Put the cursor on a theorem with a <span class="font-mono">sorry</span> and press <span class="font-mono text-zinc-300">⌘I</span>.</p>
    {:else}
        <ul class="space-y-2">
            {#each threads as thread (thread.id)}
                {@const last = thread.last}
                <li class="rounded-lg border border-white/10 bg-white/[0.02] p-2.5">
                    {#each thread.runs as r, i (r.id)}
                        {@const [label, tone] = STATUS[r.status] ?? STATUS.queued}
                        {@const flow = workflowOf(r)}
                        {@const trust = r.status === "suggested" || r.status === "reported" || r.status === "accepted" ? trustOf(r) : null}
                        <div class={i ? "mt-2 border-t border-white/5 pt-2" : ""}>
                            <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
                                <span class="font-medium text-zinc-100">{i ? "Follow-up" : flow.label}</span>
                                {#if !i}<span class="min-w-0 truncate font-mono text-zinc-400" title={scopeText(r)}>{scopeText(r)}</span>{/if}
                                <span class="ml-auto shrink-0 text-zinc-500" title={r.author_email}>{r.user_id === auth.session?.user?.id ? "you" : r.author_email.split("@")[0]} · {ago(r.created_at, now)}</span>
                            </div>
                            {#if r.prompt}<p class="mt-1 text-xs leading-5 whitespace-pre-wrap text-zinc-300">{r.prompt}</p>{/if}
                            <div class="mt-1.5 flex flex-wrap items-center gap-1.5">
                                <span class={badge(tone)}>{#if r.status === "running"}<span class="size-1.5 animate-pulse rounded-full bg-sky-300" aria-hidden="true"></span>{/if}{label}</span>
                                {#if trust}<span class={badge(trust.tone)} title={trust.text}>{trust.label}</span>{/if}
                                {#if r.status === "running" || r.status === "queued"}
                                    <span class="min-w-0 truncate text-xs {stopping.has(r.id) ? 'text-amber-300' : 'text-sky-200/90'}">{stopping.has(r.id) ? "Stopping: saving its work and removing its sandbox…" : doing(r)}</span>
                                {/if}
                            </div>
                            {#if (r.status === "running") && live[r.job_id]?.last_text}
                                <p class="mt-1 line-clamp-2 border-l-2 border-white/10 pl-2 text-xs text-zinc-400" title="The agent's last message">{live[r.job_id].last_text}</p>
                            {/if}
                            {#if r.report && r.status !== "running" && r.status !== "queued"}
                                <details class="mt-1.5" open={r.status === "reported" || r.status === "failed"}>
                                    <summary class="cursor-pointer text-xs text-zinc-400 hover:text-white {focus}">Eureka's note <span class="text-zinc-600">(its own account, not a verdict)</span></summary>
                                    <p class="wb-scroll mt-1 max-h-64 overflow-auto text-xs leading-5 whitespace-pre-wrap text-zinc-300">{r.report}</p>
                                </details>
                            {/if}
                            <div class="mt-1.5 flex flex-wrap items-center gap-1">
                                {#if r.status === "suggested"}
                                    <button type="button" onclick={() => onreview?.(r)} class="{btn} h-7 text-xs">Review the changes</button>
                                    {#if canWrite}<button type="button" onclick={() => act(r, "reject")} class={small}>Turn down</button>{/if}
                                {:else if (r.status === "accepted" || r.status === "rejected" || r.status === "failed") && r.result_commit}
                                    <button type="button" onclick={() => onreview?.(r, true)} class={small}>See what it changed</button>
                                {/if}
                                {#if r.status === "accepted" && r.accepted_commit && canWrite}<button type="button" onclick={() => undo(r)} class={small}>Undo</button>{/if}
                                {#if (r.status === "running" || r.status === "queued") && canWrite && !stopping.has(r.id)}<button type="button" onclick={() => act(r, "cancel")} class="{small} text-rose-300">Stop</button>{/if}
                                {#if r.job_id && r.status !== "queued"}<a href={href("job", { id: r.job_id })} target="_blank" rel="noreferrer" class={small} title="Every model turn and tool call of this run">Full trace</a>{/if}
                            </div>
                        </div>
                    {/each}
                    {#if canWrite && !["running", "queued"].includes(last.status)}
                        <form onsubmit={(e) => { e.preventDefault(); send(thread); }} class="mt-2 flex gap-1">
                            <input bind:value={reply[thread.id]} placeholder="Reply to continue from here…" aria-label="Reply to this thread" class="{inputClass} h-7 text-xs" />
                            <button type="submit" disabled={!(reply[thread.id] ?? "").trim()} class="{btn} h-7 text-xs">Send</button>
                        </form>
                    {/if}
                </li>
            {/each}
        </ul>
    {/if}
</div>
