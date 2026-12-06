<script>
    // Sign in with a TACC account (Tapis), the only way in. Used by /app/signin, by the shell for
    // any page opened without a session, and inline where an action needs an account. `compact`
    // drops the heading.
    import { tapisLoginHref, finishTapisSignIn, rememberReturn } from "../lib/auth.js";
    import { onMount } from "svelte";
    import { primary, card, link } from "../lib/styles.js";

    let { compact = false, completeSignIn = false, title = "Sign in", intro = "Eureka uses your TACC account. You sign in at TACC and come straight back; there is no separate password here." } = $props();
    let tapis = $state(""); // "" | "finishing" | an error message

    // Coming back from TACC: /app/signin#tapis=... (the shell then leaves the sign-in page).
    onMount(async () => {
        if (!completeSignIn || !/[#&]tapis/.test(location.hash)) return;
        tapis = "finishing";
        const result = await finishTapisSignIn();
        tapis = result?.error || "";
    });
</script>

<section aria-label={title} class="{compact ? '' : card + ' p-5'} w-full max-w-md">
    {#if !compact}
        <h1 class="text-lg font-semibold text-white">{title}</h1>
        <p class="mt-1 text-sm leading-6 text-zinc-400">{intro}</p>
    {/if}

    <a href={tapisLoginHref} onclick={rememberReturn} class="{primary} {compact ? 'mt-0' : 'mt-5'} h-9 w-full" aria-busy={tapis === "finishing"}>
        {tapis === "finishing" ? "Signing you in…" : "Sign in with TACC"}
    </a>
    {#if tapis && tapis !== "finishing"}<p class="mt-2 text-sm text-rose-300" role="alert">{tapis}</p>{/if}

    <p class="mt-4 text-xs leading-5 text-zinc-500">No TACC account? <a href="https://accounts.tacc.utexas.edu/register" target="_blank" rel="noopener" class={link}>Create one at TACC</a>, then come back and sign in. You stay signed in for 24 hours.</p>
</section>
