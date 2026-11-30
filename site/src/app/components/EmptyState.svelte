<script>
    // An empty state that teaches: a title, a short explanation and optional
    // actions (snippet). `signIn` adds the sign-in call to action.
    import { primary } from "../lib/styles.js";
    import { rememberReturn, signInHref } from "../lib/auth.js";
    let { title, body = "", signIn = false, children = null, compact = false } = $props();
</script>

<div class="rounded-lg border border-dashed border-white/10 {compact ? 'p-5' : 'p-8'} text-center">
    <p class="text-sm font-semibold text-zinc-200">{title}</p>
    {#if body}<p class="mx-auto mt-1.5 max-w-md text-sm leading-6 text-zinc-500">{body}</p>{/if}
    {#if signIn}
        <a href={signInHref} onclick={rememberReturn} class="mt-4 {primary}">Sign in</a>
        <p class="mt-2 text-xs text-zinc-600">With your TACC account; you come back here afterwards.</p>
    {/if}
    {#if children}<div class="mt-4 flex flex-wrap items-center justify-center gap-2">{@render children()}</div>{/if}
</div>
