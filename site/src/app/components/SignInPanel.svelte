<script>
    // Sign in with Tapis (TACC), GitHub or a magic link (no password). Used by /app/signin and
    // inline wherever an action needs an account. `compact` drops the heading.
    import { signInWithGitHub, sendMagicLink, tapisLoginHref, finishTapisSignIn, rememberReturn } from "../lib/auth.js";
    import { onMount } from "svelte";
    import { focus, primary, btn, input as inputClass, card, link } from "../lib/styles.js";

    let { compact = false, title = "Sign in", intro = "Use your TACC account, GitHub or your email. There's no password to set here." } = $props();
    let email = $state("");
    let login = $state({ state: "idle", message: "" }); // idle | sending | sent | error
    let github = $state("");
    let tapis = $state(""); // "" | "finishing" | an error message

    // Coming back from TACC: /app/signin#tapis=... (the shell then leaves the sign-in page).
    onMount(async () => {
        if (!/[#&]tapis/.test(location.hash)) return;
        tapis = "finishing";
        const result = await finishTapisSignIn();
        tapis = result?.error || "";
    });

    async function withGitHub() {
        github = "";
        const { error } = await signInWithGitHub();
        if (error) github = error.message;
    }
    async function sendLink(event) {
        event?.preventDefault();
        login = { state: "sending", message: "" };
        const { error } = await sendMagicLink(email);
        login = error ? { state: "error", message: error.message } : { state: "sent", message: "" };
    }
</script>

<section aria-label={title} class="{compact ? '' : card + ' p-5'} w-full max-w-md">
    {#if !compact}
        <h1 class="text-lg font-semibold text-white">{title}</h1>
        <p class="mt-1 text-sm leading-6 text-zinc-400">{intro}</p>
    {/if}

    <a href={tapisLoginHref} onclick={rememberReturn} class="{primary} {compact ? 'mt-0' : 'mt-5'} h-9 w-full" aria-busy={tapis === "finishing"}>
        {tapis === "finishing" ? "Signing you in…" : "Continue with TACC (Tapis)"}
    </a>
    {#if tapis && tapis !== "finishing"}<p class="mt-2 text-sm text-rose-300" role="alert">{tapis}</p>{/if}

    <button type="button" onclick={withGitHub} class="{btn} mt-3 h-9 w-full">
        <svg viewBox="0 0 24 24" fill="currentColor" class="size-4" aria-hidden="true"><path fill-rule="evenodd" d="M12 2C6.48 2 2 6.58 2 12.23c0 4.52 2.87 8.35 6.84 9.7.5.1.68-.22.68-.49 0-.24-.01-.87-.01-1.71-2.78.62-3.37-1.37-3.37-1.37-.45-1.18-1.11-1.49-1.11-1.49-.91-.64.07-.62.07-.62 1 .07 1.53 1.06 1.53 1.06.89 1.57 2.34 1.12 2.91.85.09-.66.35-1.12.63-1.37-2.22-.26-4.56-1.14-4.56-5.07 0-1.12.39-2.04 1.03-2.76-.1-.26-.45-1.3.1-2.7 0 0 .84-.28 2.75 1.05A9.36 9.36 0 0 1 12 6.84c.85 0 1.71.12 2.51.34 1.91-1.33 2.75-1.05 2.75-1.05.55 1.4.2 2.44.1 2.7.64.72 1.03 1.64 1.03 2.76 0 3.94-2.34 4.81-4.57 5.06.36.32.68.94.68 1.9 0 1.37-.01 2.47-.01 2.81 0 .27.18.6.69.49A10.1 10.1 0 0 0 22 12.23C22 6.58 17.52 2 12 2Z" clip-rule="evenodd"/></svg>
        Continue with GitHub
    </button>
    {#if github}<p class="mt-2 text-sm text-rose-300" role="alert">{github}</p>{/if}

    <div class="mt-4 flex items-center gap-3" aria-hidden="true">
        <div class="h-px flex-1 bg-white/10"></div>
        <span class="text-xs text-zinc-500">or use email</span>
        <div class="h-px flex-1 bg-white/10"></div>
    </div>

    {#if login.state === "sent"}
        <div class="mt-4 rounded-lg border border-emerald-400/25 bg-emerald-400/[0.04] p-4" role="status">
            <h2 class="text-sm font-semibold text-white">Check your inbox</h2>
            <p class="mt-1.5 text-sm leading-6 text-zinc-400">We sent a sign-in link to <span class="text-zinc-200">{email}</span>. It can take a minute to arrive, and may land in spam.</p>
            <div class="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                <button type="button" onclick={sendLink} class={link}>Send it again</button>
                <button type="button" onclick={() => (login = { state: "idle", message: "" })} class="rounded text-zinc-400 hover:text-white {focus}">Use a different email</button>
            </div>
        </div>
    {:else}
        <form onsubmit={sendLink} class="mt-4">
            <label for="signin-email" class="block text-sm font-medium text-zinc-200">Email address</label>
            <input id="signin-email" type="email" required autocomplete="email" bind:value={email} placeholder="you@example.edu"
                aria-describedby={login.state === "error" ? "signin-error" : undefined} class="mt-1.5 {inputClass} h-9" />
            {#if login.state === "error"}<p id="signin-error" class="mt-2 text-sm text-rose-300" role="alert">{login.message}</p>{/if}
            <button type="submit" disabled={login.state === "sending"} class="{btn} mt-3 h-9 w-full disabled:cursor-wait">{login.state === "sending" ? "Sending…" : "Email me a sign-in link"}</button>
        </form>
    {/if}
</section>
