<script>
    // The top bar: logo, page navigation, the environment pill, sign-in state,
    // theme toggle and the command palette button. The navigation collapses
    // into a menu below the md breakpoint.
    import ThemeToggle from "../../lib/ThemeToggle.svelte";
    import Menu from "./Menu.svelte";
    import { href } from "../lib/router.js";
    import { auth, signOut, prefs } from "../lib/stores.svelte.js";
    import { focus, btn, kbd, menuItem, icon } from "../lib/styles.js";
    import { rememberReturn, signInHref } from "../lib/auth.js";

    let { route, onpalette, onshortcuts } = $props();

    const NAV = [
        ["workbench", "Workbench", ["workbench", "file"]],
        ["prove", "Prove", ["prove", "job"]],
        ["runs", "Runs", ["runs", "run"]],
        ["proofs", "Proofs", ["proofs"]],
        ["files", "Files", ["files"]],
        ["projects", "Projects", ["projects", "project", "project_public"]],
        ["environments", "Environments", ["environments"]],
        ["docs", "Docs", ["docs", "doc"]],
        ["status", "Status", ["status"]],
        ["api", "API", ["api"]],
    ];
    const current = (names) => names.includes(route.name);
    const CRUMB = { workbench: "Workbench", file: "Workbench", prove: "Prove", job: "Prove", signin: "Sign in", runs: "Runs", run: "Runs", proofs: "Proofs", files: "Files", projects: "Projects", project: "Projects", project_public: "Project", environments: "Environments", docs: "Docs", doc: "Docs", status: "Status", api: "API", notfound: "Not found" };
    const crumb = $derived(CRUMB[route.name] ?? "Workbench");
    const onWorkbench = $derived(route.name === "workbench" || route.name === "file");
</script>

<header class="sticky top-0 z-30 border-b border-white/10 bg-ink/90 backdrop-blur">
    <nav aria-label="Main" class="flex h-12 items-center gap-2 px-3 sm:px-4">
        <a href="/" class="shrink-0 rounded font-mono text-lg tracking-tight text-zinc-400 {focus}">by <span class="eureka animate-flow font-bold">eureka</span></a>
        <span class="hidden text-zinc-700 sm:inline" aria-hidden="true">/</span>
        <span class="hidden text-sm font-medium text-zinc-200 sm:inline" aria-current="page">{crumb}</span>

        <ul class="ml-3 hidden items-center gap-0.5 xl:flex">
            {#each NAV as [name, label, names]}
                <li>
                    <a href={href(name)} aria-current={current(names) ? "page" : undefined}
                        class="inline-flex h-8 items-center rounded-md px-2.5 text-sm transition {current(names) ? 'bg-white/10 text-white' : 'text-zinc-400 hover:bg-white/5 hover:text-white'} {focus}">{label}</a>
                </li>
            {/each}
        </ul>

        <div class="ml-auto flex items-center gap-1.5">
            {#if prefs.environment && !onWorkbench}
                <a href={href("environments")} class="hidden h-7 items-center gap-1.5 rounded-full border border-white/10 px-2.5 font-mono text-[11px] text-zinc-400 hover:border-white/25 hover:text-white sm:inline-flex {focus}" title="Current environment">
                    <span class="size-1.5 rounded-full bg-emerald-400" aria-hidden="true"></span>{prefs.environment}
                </a>
            {/if}
            <div class="hidden items-center gap-1.5 sm:flex">
            <button type="button" onclick={onpalette} class="{btn} h-7 gap-2 border-white/10 text-xs text-zinc-400" title="Command palette">
                Jump to… <span class={kbd}>⌘K</span>
            </button>
            <button type="button" onclick={onshortcuts} class={icon} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">
                <span class="font-mono text-sm">?</span>
            </button>
            </div>
            <ThemeToggle />
            {#if auth.session}
                <Menu label="Account" align="right" width="w-56">
                    {#snippet trigger({ open })}
                        <button type="button" class="{btn} h-7 max-w-40 text-xs" aria-expanded={open}><span class="truncate">{auth.session.user.email}</span> <span aria-hidden="true" class="text-zinc-500">▾</span></button>
                    {/snippet}
                    {#snippet children()}
                        <a href={href("prove")} role="menuitem" class={menuItem}>Your theorems</a>
                        <a href={href("api")} role="menuitem" class={menuItem}>API keys</a>
                        <div class="my-1 border-t border-white/10"></div>
                        <button type="button" role="menuitem" class={menuItem} onclick={signOut}>Sign out</button>
                    {/snippet}
                </Menu>
            {:else if auth.session === null}
                <a href={signInHref} onclick={rememberReturn} class="inline-flex h-7 items-center rounded-md bg-white px-3 text-xs font-semibold text-zinc-900 transition hover:bg-zinc-200 {focus}">Sign in</a>
            {/if}
            <div class="xl:hidden">
                <Menu label="Pages" align="right" width="w-56">
                    {#snippet trigger({ open })}
                        <button type="button" class={icon} aria-label="Pages" aria-expanded={open}>
                            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" class="size-5" aria-hidden="true"><path d="M3 5h14M3 10h14M3 15h14"/></svg>
                        </button>
                    {/snippet}
                    {#snippet children()}
                        {#each NAV as [name, label, names]}
                            <a href={href(name)} role="menuitem" aria-current={current(names) ? "page" : undefined} class="{menuItem} {current(names) ? 'bg-white/10 text-white' : ''}">{label}</a>
                        {/each}
                        <div class="my-1 border-t border-white/10"></div>
                        <button type="button" role="menuitem" class={menuItem} onclick={onpalette}>Jump to… <span class="ml-auto {kbd}">⌘K</span></button>
                        <button type="button" role="menuitem" class={menuItem} onclick={onshortcuts}>Keyboard shortcuts <span class="ml-auto {kbd}">?</span></button>
                    {/snippet}
                </Menu>
            </div>
        </div>
    </nav>
</header>
