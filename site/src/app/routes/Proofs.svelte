<script>
    // Proofs: the ledger. A: proofs verified by you (verify_proof runs with
    // okay = true), grouped by statement fingerprint. B: theorems proved by
    // Eureka (the jobs table). C: counts.
    import { untrack } from "svelte";
    import LeanEditor from "../editor/LeanEditor.svelte";
    import { responseCoordinates } from "../lib/messages.js";
    import Results from "../components/Results.svelte";
    import Modal from "../components/Modal.svelte";
    import EmptyState from "../components/EmptyState.svelte";
    import CodeBlock from "../components/CodeBlock.svelte";
    import EnvName from "../components/EnvName.svelte";
    import { auth, handoff, loadCatalog, prefs } from "../lib/stores.svelte.js";
    import { completeRunRequest, verifiedProofs, proofCounts } from "../data/runs.js";
    import { listJobs, jobElapsed, jobTitle, jobStatus } from "../data/jobs.js";
    import { workflowOf } from "../../lib/lean.js";
    import { href, navigate } from "../lib/router.js";
    import { ms, when, ago, headline, fingerprint, plural } from "../lib/format.js";
    import { btn, primary, badge, card, th, td, focus, small, link } from "../lib/styles.js";

    let proofs = $state(null);
    let jobs = $state(null);
    let counts = $state(null);
    let error = $state("");
    let detail = $state(null); // a verified run
    let jobDetail = $state(null);
    const accountId = $derived(auth.session?.user.id);
    $effect(() => {
        const id = accountId;
        proofs = null;
        jobs = null;
        counts = null;
        detail = null;
        jobDetail = null;
        error = "";
        if (!id) return;
        let current = true;
        untrack(() => loadCatalog());
        load();
        return () => { current = false; };

        async function load() {
            const [p, j, c] = await Promise.allSettled([
                verifiedProofs().then(rows => Promise.all(rows.map(async r => ({ ...r, fp: await fingerprint(r.request?.formal_statement ?? "") })))),
                listJobs(), proofCounts(),
            ]);
            if (!current) return;
            proofs = p.status === "fulfilled" ? p.value : [];
            jobs = j.status === "fulfilled" ? j.value : [];
            counts = c.status === "fulfilled" ? c.value : null;
            error = [...new Set([p, j, c].filter(r => r.status === "rejected").map(r => r.reason?.message || String(r.reason)))].join(" · ");
        }
    });

    // Group by fingerprint: first (newest) run per statement, with the count.
    const groups = $derived.by(() => {
        if (!proofs) return [];
        const map = new Map();
        for (const run of proofs) {
            if (!map.has(run.fp)) map.set(run.fp, { fp: run.fp, latest: run, runs: [] });
            map.get(run.fp).runs.push(run);
        }
        return [...map.values()];
    });
    const envsUsed = $derived(new Set((proofs ?? []).map((r) => r.environment)).size);
    const weekAgo = Date.now() - 7 * 86400000;
    const distinctWeek = $derived(new Set((proofs ?? []).filter((r) => new Date(r.created_at).getTime() > weekAgo).map((r) => r.fp)).size);

    function canReplayJob(job) {
        return job.proof && !job.spec?.files && !(job.result_files?.length > 1) && job.workflow !== "disprove";
    }

    function verifyJob(job) {
        const version = job.harness?.match(/\bLean\s+(\d+\.\d+\.\d+(?:-rc\d+)?)/i)?.[1];
        const environment = version ? `lean-${version}` : job.harness ? prefs.environment : "lean-4.33.0";
        verifyAgain({ formal_statement: job.lean, content: job.proof }, environment);
    }

    function verifyAgain(request, environment) {
        handoff.request = { tool: "verify_proof", body: { ...request, environment: environment || request.environment || prefs.environment } };
        navigate(href("workbench"));
    }
</script>

<div class="mx-auto max-w-screen-2xl px-4 py-5 sm:px-6">
    <h1 class="text-lg font-semibold text-white">Proofs</h1>
    <p class="mt-0.5 max-w-3xl text-sm leading-6 text-zinc-500"><code class="font-mono text-zinc-400">verify_proof</code> checks a candidate against a formal statement: same declarations, same types, no <code class="font-mono">sorry</code>, no stray axioms. Every verification that passed is recorded here, grouped by statement, next to the theorems the Eureka prover found proofs for.</p>

    {#if auth.session === undefined}
        <div class="mt-6 grid gap-3 sm:grid-cols-4">{#each [1, 2, 3, 4] as _}<div class="wb-skeleton h-20"></div>{/each}</div>
    {:else if !auth.session}
        <div class="mt-8"><EmptyState title="The ledger belongs to an account" body="Sign in and every proof you verify (here or through an API key) is listed with its statement, candidate and environment, so you can show exactly what was checked." signIn /></div>
    {:else}
        {#if error}<p class="mt-4 rounded-md border border-rose-400/30 bg-rose-400/[0.06] p-3 text-sm text-rose-200" role="alert">{error}</p>{/if}

        <!-- C: counts -->
        <dl class="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div class="{card} p-4"><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Proofs verified</dt><dd class="mt-1 text-2xl font-semibold text-white">{counts?.okay ?? "–"}</dd><dd class="text-xs text-zinc-500">{counts ? `${counts.okayWeek} this week · ${counts.all} verification runs in all` : ""}</dd></div>
            <div class="{card} p-4"><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Distinct statements</dt><dd class="mt-1 text-2xl font-semibold text-white">{proofs ? groups.length : "–"}</dd><dd class="text-xs text-zinc-500">{proofs ? `${distinctWeek} this week` : ""}</dd></div>
            <div class="{card} p-4"><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Environments used</dt><dd class="mt-1 text-2xl font-semibold text-white">{proofs ? envsUsed : "–"}</dd><dd class="text-xs text-zinc-500">across verified proofs</dd></div>
            <div class="{card} p-4"><dt class="text-[11px] tracking-wide text-zinc-500 uppercase">Proved by Eureka</dt><dd class="mt-1 text-2xl font-semibold text-white">{jobs ? jobs.filter((j) => j.status === "verified").length : "–"}</dd><dd class="text-xs text-zinc-500">{jobs ? `of ${plural(jobs.length, "job")}` : ""}</dd></div>
        </dl>

        <!-- A: verified by you -->
        <section class="mt-8" aria-labelledby="verified-title">
            <h2 id="verified-title" class="text-sm font-semibold text-white">Verified by you</h2>
            {#if proofs === null}
                <div class="mt-3 space-y-1.5">{#each [1, 2, 3] as _}<div class="wb-skeleton h-10"></div>{/each}</div>
            {:else if !groups.length}
                <div class="mt-3"><EmptyState compact title="No verified proofs yet" body="In the workbench, pick Tools → verify_proof, paste the formal statement (with sorry) in the panel, keep your proof in the editor and run. A passing verification lands here."><a href={href("workbench")} class={btn}>Open the workbench</a><a href={href("doc", { slug: "tools/verify_proof" })} class={btn}>How verify_proof works</a></EmptyState></div>
            {:else}
                <div class="mt-3 overflow-x-auto rounded-lg border border-white/10">
                    <table class="w-full min-w-[48rem] text-sm">
                        <thead class="bg-white/[0.03]"><tr><th class={th}>Statement</th><th class={th}>Candidate</th><th class={th}>Fingerprint</th><th class={th}>Environment</th><th class={th}>Comparator</th><th class={th}>When</th><th class={th}><span class="sr-only">Open</span></th></tr></thead>
                        <tbody class="divide-y divide-white/5">
                            {#each groups as g (g.fp)}
                                {@const r = g.latest}
                                <tr class="cursor-pointer hover:bg-white/[0.04]" onclick={(e) => { if (!e.target.closest("button, a")) detail = r; }}>
                                    <td class="{td} max-w-sm py-1.5 font-mono text-xs text-zinc-100"><span class="block truncate" title={r.request?.formal_statement}>{headline(r.request?.formal_statement)}</span></td>
                                    <td class="{td} max-w-xs py-1.5 font-mono text-xs text-zinc-400"><span class="block truncate" title={r.request?.content}>{headline(r.request?.content)}</span></td>
                                    <td class="{td} py-1.5 font-mono text-xs text-zinc-400">{g.fp.slice(0, 8)}{#if g.runs.length > 1}<span class="ml-1 {badge('zinc')}">×{g.runs.length}</span>{/if}</td>
                                    <td class="{td} py-1.5 text-xs text-zinc-400"><EnvName name={r.environment} /></td>
                                    <td class="{td} py-1.5">{#if r.response?.comparator}<span class={badge(r.response.comparator.okay === true ? "emerald" : r.response.comparator.okay === false ? "rose" : "zinc")}>{r.response.comparator.verdict ?? (r.response.comparator.okay ? "accepted" : "unavailable")}</span>{:else}<span class="text-xs text-zinc-600">—</span>{/if}</td>
                                    <td class="{td} py-1.5 text-xs whitespace-nowrap text-zinc-400" title={when(r.created_at)}>{ago(r.created_at)}</td>
                                    <td class="{td} py-1.5 text-right"><button type="button" onclick={() => (detail = r)} class="text-xs text-zinc-500 hover:text-white {focus}">Open →</button></td>
                                </tr>
                            {/each}
                        </tbody>
                    </table>
                </div>
                <p class="mt-2 text-xs text-zinc-500">The fingerprint is the first 10 hex digits of the SHA-256 of the formal statement (whitespace collapsed); repeated verifications of one statement share it.</p>
            {/if}
        </section>

        <!-- B: proved by Eureka -->
        <section class="mt-8" aria-labelledby="jobs-title">
            <h2 id="jobs-title" class="flex items-baseline gap-3 text-sm font-semibold text-white">Proved by Eureka <a href={href("prove")} class="text-xs font-normal {link}">prove a theorem</a></h2>
            {#if jobs === null}
                <div class="mt-3 space-y-1.5">{#each [1, 2] as _}<div class="wb-skeleton h-10"></div>{/each}</div>
            {:else if !jobs.length}
                <div class="mt-3"><EmptyState compact title="No prover jobs yet" body="Hand a Lean file or project with sorried theorems to Eureka on the Prove page; when the harness proves them, the verified files show up here with a button to verify them again yourself."><a href={href("prove")} class={btn}>Prove with Eureka</a></EmptyState></div>
            {:else}
                <div class="mt-3 overflow-x-auto rounded-lg border border-white/10">
                    <table class="w-full min-w-[40rem] text-sm">
                        <thead class="bg-white/[0.03]"><tr><th class={th}>Theorems</th><th class={th}>Status</th><th class={th}>Submitted</th><th class="{th} text-right">Elapsed</th><th class={th}><span class="sr-only">Actions</span></th></tr></thead>
                        <tbody class="divide-y divide-white/5">
                            {#each jobs as j (j.id)}
                                <tr class="hover:bg-white/[0.04]">
                                    <td class="{td} max-w-[28rem] truncate py-1.5 text-xs text-zinc-100 {j.theorems?.length ? 'font-mono' : ''}" title={jobTitle(j)}>{jobTitle(j)}{#if (j.workflow ?? "autoprove") !== "autoprove"} <span class="font-sans text-zinc-500">· {workflowOf(j).label.toLowerCase()}</span>{/if}</td>
                                    <td class="{td} py-1.5"><span class={badge(jobStatus(j).tone)}>{jobStatus(j).label}</span></td>
                                    <td class="{td} py-1.5 text-xs text-zinc-400" title={when(j.created_at)}>{ago(j.created_at)}</td>
                                    <td class="{td} py-1.5 text-right font-mono text-xs text-zinc-400">{jobElapsed(j) != null ? ms(jobElapsed(j)) : "—"}</td>
                                    <td class="{td} py-1.5 text-right whitespace-nowrap">
                                        <button type="button" onclick={() => (jobDetail = j)} class={small}>{j.proof ? "Proof" : "Details"}</button>
                                        <a href={href("job", { id: j.id })} class={small}>Trace</a>
                                        {#if canReplayJob(j)}<button type="button" onclick={() => verifyJob(j)} class={small}>Verify again</button>{/if}
                                    </td>
                                </tr>
                            {/each}
                        </tbody>
                    </table>
                </div>
            {/if}
        </section>
    {/if}
</div>

{#if detail}
    <Modal title="Verified proof · {detail.fp.slice(0, 10)}" onclose={() => (detail = null)} wide>
        <div class="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
            <span class={badge("emerald")}>✓ okay</span><EnvName name={detail.environment} /><span>{when(detail.created_at)}</span><span>{ms(detail.duration_ms)}</span>
            <span class="ml-auto flex gap-2"><a href={href("run", { id: detail.id })} class={btn}>Run details</a><button type="button" onclick={() => verifyAgain(detail.request, detail.environment)} class={primary} disabled={!completeRunRequest(detail)}>Verify again in workbench</button></span>
        </div>
        {#if !completeRunRequest(detail)}<p class="mt-2 text-sm text-zinc-400">The saved request is incomplete. Open Run details to inspect it.</p>{/if}
        <div class="mt-3 grid gap-3 lg:grid-cols-2">
            <div class="rounded-lg border border-white/10"><p class="border-b border-white/5 px-3 py-1.5 font-mono text-xs text-zinc-500">formal_statement</p><div class="h-72"><LeanEditor value={detail.request.formal_statement ?? ""} readOnly minHeight="18rem" /></div></div>
            <div class="rounded-lg border border-white/10"><p class="border-b border-white/5 px-3 py-1.5 font-mono text-xs text-zinc-500">content (the proof)</p><div class="h-72"><LeanEditor value={detail.request.content ?? ""} readOnly minHeight="18rem" /></div></div>
        </div>
        <div class="mt-3"><Results phase="done" result={detail.response} tool="verify_proof" {...responseCoordinates(detail.request.content, detail.response)} sourceLineCount={detail.request.content?.split("\n").length ?? Infinity} /></div>
    </Modal>
{/if}

{#if jobDetail}
    <Modal title="Eureka job · {jobTitle(jobDetail)}" onclose={() => (jobDetail = null)} wide>
        <div class="flex flex-wrap items-center gap-2 text-xs text-zinc-500"><span class={badge(jobStatus(jobDetail).tone)}>{jobStatus(jobDetail).label}</span><span>submitted {when(jobDetail.created_at)}</span>{#if jobDetail.finished_at}<span>finished {when(jobDetail.finished_at)}</span>{/if}
            {#if canReplayJob(jobDetail)}<button type="button" onclick={() => verifyJob(jobDetail)} class="ml-auto {primary}">Verify again in workbench</button>{/if}</div>
        {#if jobDetail.result_files?.length > 1}<a href={href("job", { id: jobDetail.id })} class={btn}>Open all {jobDetail.result_files.length} verified files</a>{/if}
        <div class="mt-3 grid gap-3 lg:grid-cols-2">
            <div class="rounded-lg border border-white/10"><p class="border-b border-white/5 px-3 py-1.5 font-mono text-xs text-zinc-500">statement (as submitted)</p><div class="h-80"><LeanEditor value={jobDetail.lean} readOnly minHeight="20rem" /></div></div>
            {#if jobDetail.proof}
                <div class="rounded-lg border border-white/10"><p class="border-b border-white/5 px-3 py-1.5 font-mono text-xs text-zinc-500">{jobDetail.result_files?.[0]?.path || "Solution.lean"} (verified)</p><div class="h-80"><LeanEditor value={jobDetail.proof} readOnly minHeight="20rem" /></div></div>
            {:else if jobDetail.log}
                <CodeBlock code={jobDetail.log} label="harness log (tail)" tall />
            {:else}
                <p class="text-sm text-zinc-500">No proof yet{jobDetail.status === "queued" ? "; the job is waiting for a worker" : jobDetail.status === "running" ? "; the harness is working on it" : ""}.</p>
            {/if}
        </div>
    </Modal>
{/if}
