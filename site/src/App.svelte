<script>
    // The landing page at /. Same visual system as the portal under /app/:
    // hairline borders, small radii, dense type, the palette variables that
    // app.css remaps in light mode. No editor here: it stays light.
    import { onMount } from "svelte";
    import ThemeToggle from "./lib/ThemeToggle.svelte";

    // The theorem name types itself out, cycling through what people might bring.
    const names = ["what_you_discover_next", "your_next_idea", "the_lemma_youre_stuck_on", "the_conjecture_you_keep_coming_back_to"];
    let name = $state(names[0]);

    // The headline's last word rotates; all words share one grid cell, so the
    // line keeps the width of the longest and never jumps.
    const fields = ["mathematics", "science", "code", "everyone"];
    let field = $state(0);

    onMount(() => {
        if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        const rotate = setInterval(() => (field = (field + 1) % fields.length), 2800);
        let timer, word = 0, length = names[0].length, deleting = true;
        const tick = () => {
            if (deleting) {
                length--;
                if (length === 0) { deleting = false; word = (word + 1) % names.length; }
            } else {
                length++;
            }
            name = names[word].slice(0, length);
            const done = !deleting && length === names[word].length;
            if (done) deleting = true;
            timer = setTimeout(tick, done ? 2600 : deleting ? 28 : 55);
        };
        timer = setTimeout(tick, 2600);
        return () => { clearTimeout(timer); clearInterval(rotate); };
    });

    const building = [
        { title: "Proving", live: true, href: "/app/prove", cta: "Prove a theorem", body: "State a theorem in Lean, put sorry where you want a proof, and get back one that Lean has checked. Or start from words: Eureka drafts the Lean from a description or a whole paper, across the files of a project, then proves, golfs and refactors it." },
        { title: "Lean workbench", live: true, href: "/app/", cta: "Open the workbench", body: "An editor with goals and unicode input; check, verify, extract, transform and repair Lean files; run history and a proof ledger, on an open implementation of the AXLE API, in the browser or from a script." },
        { title: "Projects", live: true, href: "/app/projects", cta: "Start a project", body: "A set of Lean files analysed into a blueprint: every declaration with its status, docstring and dependencies, shared with collaborators who can claim pieces, leave notes and watch progress." },
        { title: "Our own open models", body: "Training open-weight models for mathematical reasoning on public research computing." },
        { title: "Autoformalization", body: "Turning ideas written in plain language into Lean, so more of them can be checked." },
        { title: "Our own interfaces", body: "Tools built around how people actually work, from first idea to finished proof." },
    ];

    const focus = "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky-400";
    const primary = "inline-flex h-9 items-center justify-center gap-1.5 rounded-md bg-white px-4 text-sm font-semibold text-zinc-900 transition hover:bg-zinc-200 " + focus;
    const secondary = "inline-flex h-9 items-center justify-center gap-1.5 rounded-md border border-white/10 bg-white/[0.03] px-3 text-sm font-medium text-zinc-200 transition hover:border-white/20 hover:bg-white/[0.07] hover:text-white " + focus;
    const navLink = "inline-flex h-8 items-center rounded-md px-2.5 text-sm text-zinc-400 transition hover:bg-white/5 hover:text-white " + focus;
</script>

<a href="#main" class="sr-only z-50 rounded-md bg-white px-4 py-2 text-sm font-semibold text-zinc-900 focus:not-sr-only focus:fixed focus:top-4 focus:left-4">Skip to content</a>

<div class="relative min-h-screen bg-ink font-sans text-zinc-300 antialiased">
    <header class="sticky top-0 z-30 border-b border-white/10 bg-ink/90 backdrop-blur">
        <nav aria-label="Main" class="mx-auto flex h-12 max-w-screen-2xl items-center gap-2 px-3 sm:px-4">
            <a href="/" class="shrink-0 rounded font-mono text-lg tracking-tight text-zinc-400 {focus}">by <span class="eureka animate-flow font-bold">eureka</span></a>
            <ul class="ml-3 hidden items-center gap-0.5 md:flex">
                <li><a href="/app/" class={navLink}>Workbench</a></li>
                <li><a href="/app/prove" class={navLink}>Prove</a></li>
                <li><a href="/app/projects" class={navLink}>Projects</a></li>
                <li><a href="/app/docs" class={navLink}>Docs</a></li>
                <li><a href="/app/status" class={navLink}>Status</a></li>
            </ul>
            <div class="ml-auto flex items-center gap-1.5">
                <ThemeToggle />
                <a href="/app/signin" class="inline-flex h-7 items-center rounded-md bg-white px-3 text-xs font-semibold text-zinc-900 transition hover:bg-zinc-200 {focus}">Sign in</a>
            </div>
        </nav>
    </header>

    <main id="main" class="relative">
        <!-- Hero -->
        <section class="relative overflow-hidden">
            <div aria-hidden="true" class="pointer-events-none absolute inset-x-0 -top-40 mx-auto h-[32rem] max-w-5xl rounded-full bg-linear-to-r from-fuchsia-600/15 via-sky-500/10 to-emerald-400/10 blur-3xl"></div>
            <div class="relative mx-auto max-w-screen-2xl px-4 pt-14 pb-16 sm:px-6 sm:pt-20">
                <div class="mx-auto max-w-3xl text-center">
                    <p class="inline-flex h-7 items-center gap-2 rounded-full border border-white/10 px-3 text-xs text-zinc-400">
                        <span class="size-1.5 rounded-full bg-emerald-400" aria-hidden="true"></span>
                        Open science · open math · open discovery
                    </p>
                    <h1 class="mt-6 text-4xl font-semibold tracking-tight text-white sm:text-6xl">
                        <span class="sr-only">Open discovery for mathematics, science and code.</span>
                        <span aria-hidden="true">Open discovery<br class="sm:hidden"> for
                            <span class="inline-grid text-left align-bottom">
                                {#each fields as word, i}
                                    <span class="eureka animate-flow col-start-1 row-start-1 transition-all duration-500 {i === field ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0'}">{word}.</span>
                                {/each}
                            </span>
                        </span>
                    </h1>
                    <p class="mt-5 text-lg leading-8 text-pretty text-zinc-400">An AI collaborator for proofs in mathematics, science and code, built in the open.</p>
                    <div class="mt-8 flex flex-wrap items-center justify-center gap-2">
                        <a href="/app/" class={primary}>Open the workbench <span aria-hidden="true">→</span></a>
                        <a href="/app/prove" class={secondary}>Prove a theorem with Eureka</a>
                        <a href="#mission" class="inline-flex h-9 items-center rounded-md px-3 text-sm text-zinc-400 transition hover:text-white {focus}">What we're building</a>
                    </div>
                </div>

                <figure class="mx-auto mt-14 max-w-3xl">
                    <div class="overflow-hidden rounded-lg border border-white/10 bg-zinc-950/70 shadow-2xl shadow-fuchsia-500/10">
                        <div class="flex items-center gap-2 border-b border-white/5 px-3 py-1.5" aria-hidden="true">
                            <span class="font-mono text-[11px] text-zinc-500">Discovery.lean</span>
                            <span class="ml-auto inline-flex items-center gap-1 rounded-full bg-emerald-400/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300 ring-1 ring-emerald-400/30 ring-inset">✓ okay</span>
                        </div>
                        <p class="sr-only">Lean code: theorem what_you_discover_next, then := by eureka.</p>
                        <pre aria-hidden="true" class="overflow-x-auto px-5 py-7 font-mono text-base leading-relaxed sm:px-8 sm:py-9 sm:text-2xl md:text-3xl"><code><span class="text-fuchsia-400">theorem</span> <span class="text-emerald-300">{name}</span><span class="ml-0.5 inline-block h-[1em] w-[0.08em] translate-y-[0.15em] animate-blink bg-zinc-300"></span> <span class="text-zinc-500">…</span>
  <span class="text-zinc-400">:=</span> <span class="text-fuchsia-400">by</span> <span class="eureka animate-flow font-bold drop-shadow-[0_0_24px_rgba(255,120,200,0.45)]">eureka</span></code></pre>
                    </div>
                </figure>
            </div>
        </section>

        <!-- Mission and what we're building -->
        <section id="mission" aria-labelledby="mission-title" class="scroll-mt-14 border-t border-white/10">
            <div class="mx-auto max-w-screen-2xl px-4 py-20 sm:px-6">
                <div class="mx-auto max-w-3xl text-center">
                    <h2 id="mission-title" class="text-2xl font-semibold tracking-tight text-balance text-white sm:text-4xl">Proofs have always been open. AI that finds them should be too.</h2>
                    <p class="mt-5 text-base leading-7 text-zinc-400 sm:text-lg sm:leading-8">We're building the models, tools and interfaces for AI-assisted proof as public research, so anyone can check the results and build on them.</p>
                </div>
                <ul class="mt-12 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {#each building as item}
                        <li class="flex flex-col rounded-lg border p-5 {item.live ? 'border-emerald-400/20 bg-emerald-400/[0.03]' : 'border-white/10 bg-white/[0.02]'}">
                            <span class="inline-flex w-fit items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset {item.live ? 'bg-emerald-400/10 text-emerald-300 ring-emerald-400/30' : 'bg-zinc-400/10 text-zinc-400 ring-zinc-400/20'}">
                                {#if item.live}<span class="size-1.5 rounded-full bg-emerald-400" aria-hidden="true"></span>{/if}
                                {item.live ? "Available now" : "In progress"}
                            </span>
                            <h3 class="mt-3 text-base font-semibold text-white">{item.title}</h3>
                            <p class="mt-1.5 text-sm leading-6 text-zinc-400">{item.body}</p>
                            {#if item.href}
                                <a href={item.href} class="mt-auto inline-flex h-8 items-center gap-1 pt-3 text-sm font-medium text-sky-300 hover:text-sky-200 {focus}">{item.cta} <span aria-hidden="true">→</span></a>
                            {/if}
                        </li>
                    {/each}
                </ul>
            </div>
        </section>

        <!-- Projects for collaborators -->
        <section aria-labelledby="collab-title" class="border-t border-white/10">
            <div class="mx-auto grid max-w-screen-2xl gap-8 px-4 py-20 sm:px-6 lg:grid-cols-2 lg:items-center">
                <div>
                    <p class="text-xs font-semibold tracking-wide text-sky-300 uppercase">Projects for collaborators</p>
                    <h2 id="collab-title" class="mt-2 text-2xl font-semibold tracking-tight text-white sm:text-3xl">Share the structure of a formalization, not a markdown file about it.</h2>
                    <p class="mt-4 text-base leading-7 text-zinc-400">A project is a set of Lean files analysed by the engine: every declaration with its status (proved, sorry, error), docstring, statement and dependencies, as a table, a dependency graph and a blueprint. Invite collaborators by email; they claim declarations, leave notes and questions, open the files in the workbench, and the change feed shows who proved what, live. Make it public and anyone with the link can follow along.</p>
                    <div class="mt-6 flex flex-wrap gap-2">
                        <a href="/app/projects" class={primary}>Start a project</a>
                        <a href="/app/docs" class={secondary}>Read the docs</a>
                    </div>
                </div>
                <div class="rounded-lg border border-white/10 bg-white/[0.02] p-4" aria-hidden="true">
                    <div class="flex items-center justify-between text-xs text-zinc-500"><span class="font-medium text-zinc-200">PrimeGaps / blueprint</span><span>14 / 21 proved</span></div>
                    <div class="mt-2 flex h-2 overflow-hidden rounded-full bg-white/5"><div class="w-2/3 bg-emerald-400/80"></div><div class="w-1/5 bg-amber-300/80"></div><div class="w-[8%] bg-rose-400/80"></div></div>
                    <ul class="mt-3 divide-y divide-white/5 font-mono text-xs">
                        <li class="flex items-center gap-2 py-1.5"><span class="rounded-full bg-emerald-400/10 px-2 py-0.5 text-[10px] text-emerald-300 ring-1 ring-emerald-400/30 ring-inset">✓ proved</span><span class="text-zinc-100">gap_bound_of_sieve</span><span class="ml-auto text-zinc-500">by m.</span></li>
                        <li class="flex items-center gap-2 py-1.5"><span class="rounded-full bg-amber-300/10 px-2 py-0.5 text-[10px] text-amber-300 ring-1 ring-amber-300/30 ring-inset">⚠ sorry</span><span class="text-zinc-100">density_estimate</span><span class="ml-auto text-sky-300">⚑ claimed by a.</span></li>
                        <li class="flex items-center gap-2 py-1.5"><span class="rounded-full bg-amber-300/10 px-2 py-0.5 text-[10px] text-amber-300 ring-1 ring-amber-300/30 ring-inset">⚠ sorry</span><span class="text-zinc-100">main_theorem</span><span class="ml-auto text-zinc-500">2 notes</span></li>
                        <li class="flex items-center gap-2 py-1.5"><span class="rounded-full bg-rose-400/10 px-2 py-0.5 text-[10px] text-rose-300 ring-1 ring-rose-400/30 ring-inset">✗ error</span><span class="text-zinc-100">aux_lemma_3</span><span class="ml-auto text-zinc-500">1 question</span></li>
                    </ul>
                </div>
            </div>
        </section>

        <!-- Contact -->
        <section aria-labelledby="contact-title" class="border-t border-white/10">
            <div class="mx-auto max-w-screen-2xl px-4 py-20 sm:px-6">
                <div class="relative overflow-hidden rounded-lg border border-white/10 bg-zinc-950/60 px-6 py-12 text-center sm:px-16">
                    <div aria-hidden="true" class="pointer-events-none absolute -bottom-24 left-1/2 h-48 w-[40rem] -translate-x-1/2 rounded-full bg-linear-to-r from-fuchsia-600/20 via-sky-500/15 to-emerald-400/15 blur-3xl"></div>
                    <h2 id="contact-title" class="relative font-mono text-2xl font-semibold tracking-tight text-white sm:text-3xl">
                        <span class="text-fuchsia-400">theorem</span> <span class="text-emerald-300">yours</span> := <span class="text-fuchsia-400">by</span> <span class="eureka animate-flow">eureka</span>
                    </h2>
                    <p class="relative mx-auto mt-3 max-w-xl text-sm leading-6 text-zinc-400">Start with a statement you care about.</p>
                    <div class="relative mt-6 flex flex-wrap justify-center gap-2">
                        <a href="/app/prove" class={primary}>Prove a theorem with Eureka</a>
                        <a href="/app/" class={secondary}>Open the workbench</a>
                    </div>
                </div>
            </div>
        </section>
    </main>

    <footer class="border-t border-white/10">
        <div class="mx-auto flex max-w-screen-2xl flex-col gap-2 px-4 py-6 text-xs text-zinc-500 sm:flex-row sm:items-center sm:justify-between sm:px-6">
            <p>Hosted at <a class="rounded text-zinc-300 hover:text-white {focus}" href="https://tacc.utexas.edu">TACC</a> · Eureka Engine is an open implementation of the AXLE Lean API.</p>
            <p>
                Contact:
                <a class="rounded hover:text-zinc-300 {focus}" href="mailto:debargha@case.edu">debargha@case.edu</a>,
                <a class="rounded hover:text-zinc-300 {focus}" href="mailto:jstubbs@tacc.utexas.edu">jstubbs@tacc.utexas.edu</a>,
                <a class="rounded hover:text-zinc-300 {focus}" href="mailto:vipin@case.edu">vipin@case.edu</a>
            </p>
        </div>
    </footer>
</div>
