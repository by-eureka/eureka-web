<script>
    // The workbench shell: top bar, router outlet, command palette, shortcuts
    // dialog and toasts. Routes are loaded on demand (dynamic imports) so the
    // first paint of any page stays light; the editor loads only with the
    // workbench.
    import { onMount, tick } from "svelte";
    import TopBar from "./components/TopBar.svelte";
    import Toasts from "./components/Toasts.svelte";
    import CommandPalette from "./components/CommandPalette.svelte";
    import ShortcutsDialog from "./components/ShortcutsDialog.svelte";
    import { start, linkHandler, href, navigate } from "./lib/router.js";
    import { startAuth, loadCatalog, auth } from "./lib/stores.svelte.js";
    import { takeReturnTo } from "./lib/auth.js";
    import SignInPanel from "./components/SignInPanel.svelte";
    import { claimMemberships } from "./data/collab.js";

    const loaders = {
        workbench: () => import("./routes/Workbench.svelte"),
        file: () => import("./routes/Workbench.svelte"),
        prove: () => import("./routes/Prove.svelte"),
        job: () => import("./routes/Job.svelte"),
        signin: () => import("./routes/SignIn.svelte"),
        runs: () => import("./routes/Runs.svelte"),
        run: () => import("./routes/RunDetail.svelte"),
        proofs: () => import("./routes/Proofs.svelte"),
        files: () => import("./routes/Files.svelte"),
        environments: () => import("./routes/Environments.svelte"),
        docs: () => import("./routes/Docs.svelte"),
        doc: () => import("./routes/Docs.svelte"),
        status: () => import("./routes/Status.svelte"),
        api: () => import("./routes/Api.svelte"),
        projects: () => import("./routes/Projects.svelte"),
        project: () => import("./routes/Project.svelte"),
        project_public: () => import("./routes/Project.svelte"),
    };
    const TITLES = { workbench: "Workbench", file: "Workbench", prove: "Prove with Eureka", job: "Job", signin: "Sign in", runs: "Runs", run: "Run", proofs: "Proofs", files: "Files", environments: "Environments", docs: "Docs", doc: "Docs", status: "Status", api: "API", projects: "Projects", project: "Project", project_public: "Project" };

    // Eureka is for TACC accounts: without a session only the sign-in page and the reference
    // pages (docs, the environment catalog) open. Every other page shows the sign-in panel, and
    // the servers refuse the same requests whatever the page does.
    const OPEN = new Set(["signin", "docs", "doc", "environments"]);

    let route = $state({ name: "workbench", params: {}, path: "/", search: "", hash: "" });
    let Route = $state(null);
    let loading = $state(true);
    let loadError = $state("");
    let palette = $state(false);
    let shortcuts = $state(false);
    const loaded = new Map();
    let latestNavigation;

    async function show(r) {
        latestNavigation = r;
        loadError = "";
        const name = r.name === "notfound" ? "workbench" : r.name;
        const loader = loaders[name];
        if (!loaded.has(name)) {
            loading = true;
            try { loaded.set(name, (await loader()).default); }
            catch (error) {
                if (latestNavigation === r) { loadError = error.message || String(error); loading = false; }
                return;
            }
        }
        if (latestNavigation !== r) return;
        Route = loaded.get(name);
        loading = false;
        document.title = `${TITLES[name] ?? "Lean tools"} · by eureka`;
        if (!["workbench", "file"].includes(name)) window.scrollTo(0, 0);
    }

    // Once per signed-in account: bind project invitations sent to this email.
    let claimedFor = null;
    $effect(() => {
        const id = auth.session?.user?.id;
        if (!id || claimedFor === id) return;
        claimedFor = id;
        claimMemberships().catch((e) => console.warn("claim memberships:", e.message));
    });

    // Back to the page the person was on before signing in (auth.js remembered it).
    $effect(() => {
        if (!auth.session) return;
        const back = takeReturnTo();
        if (back && back !== location.pathname + location.search + location.hash) navigate(back, { replace: true });
        else if (route.name === "signin") navigate(href("workbench"), { replace: true });
    });

    async function togglePalette() {
        if (shortcuts) {
            shortcuts = false;
            await tick(); // Let the shortcut dialog return focus to its opener first.
        }
        palette = !palette;
    }

    onMount(() => {
        startAuth();
        loadCatalog();
        const stop = start((r) => { route = r; show(r); });
        const onKey = (event) => {
            const mod = event.ctrlKey || event.metaKey;
            if (mod && (event.key === "k" || event.key === "K")) { event.preventDefault(); togglePalette(); return; }
            if (palette || shortcuts) return;
            const inField = /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName) || event.target.isContentEditable || event.target.closest?.(".cm-editor");
            if (!inField && event.key === "?" && !mod) { event.preventDefault(); shortcuts = true; }
        };
        window.addEventListener("keydown", onKey);
        document.addEventListener("click", linkHandler);
        return () => { stop(); window.removeEventListener("keydown", onKey); document.removeEventListener("click", linkHandler); };
    });
</script>

<a href="#main" class="sr-only z-[70] rounded-md bg-white px-4 py-2 text-sm font-semibold text-zinc-900 focus:not-sr-only focus:fixed focus:top-4 focus:left-4">Skip to content</a>

<div class="min-h-screen bg-ink font-sans text-zinc-300 antialiased">
    <TopBar {route} onpalette={() => (palette = true)} onshortcuts={() => (shortcuts = true)} />

    <main id="main" class="relative">
        {#if route.name === "notfound"}
            <div class="mx-auto max-w-lg px-4 py-16 text-center">
                <p class="font-mono text-sm text-zinc-500">404</p>
                <h1 class="mt-2 text-lg font-semibold text-white">No such page under /app/</h1>
                <a href={href("workbench")} class="mt-4 inline-block text-sm text-sky-300 underline">Back to the workbench</a>
            </div>
        {:else if loadError}
            <div class="mx-auto max-w-lg px-4 py-16 text-center" role="alert">
                <h1 class="text-lg font-semibold text-rose-200">This page could not load</h1>
                <p class="mt-2 text-sm text-zinc-400">{loadError}</p>
                <button type="button" class="mt-4 text-sm text-sky-300 underline" onclick={() => location.reload()}>Reload</button>
            </div>
        {:else if !OPEN.has(route.name) && auth.session === undefined}
            <div class="mx-auto max-w-screen-2xl px-4 py-8 sm:px-6"><div class="wb-skeleton h-72"></div></div>
        {:else if !OPEN.has(route.name) && !auth.session}
            <div class="mx-auto flex max-w-screen-2xl flex-col items-center px-4 py-12 sm:px-6">
                <SignInPanel title="Sign in to use Eureka" />
            </div>
        {:else if Route}
            <Route {route} />
        {/if}
        {#if loading}
            <div class="fixed inset-x-0 top-12 z-30 h-0.5 overflow-hidden" aria-hidden="true"><div class="wb-skeleton h-full w-full bg-sky-400/40"></div></div>
        {/if}
    </main>

    {#if palette}<CommandPalette onclose={() => (palette = false)} />{/if}
    {#if shortcuts}<ShortcutsDialog onclose={() => (shortcuts = false)} />{/if}
    <Toasts />
</div>
