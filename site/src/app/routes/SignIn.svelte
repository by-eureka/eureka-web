<script>
    // /app/signin: the sign-in panel in the shell. Signed-in visitors are sent
    // back where they came from by the shell (App.svelte), or to the workbench.
    import SignInPanel from "../components/SignInPanel.svelte";
    import { auth } from "../lib/stores.svelte.js";
    import { href } from "../lib/router.js";
    import { link } from "../lib/styles.js";
</script>

<div class="mx-auto flex max-w-screen-2xl flex-col items-center px-4 py-12 sm:px-6">
    {#if auth.session}
        <p class="text-sm text-zinc-400" role="status">You're signed in as {auth.session.user.email}. <a href={href("workbench")} class={link}>Go to the workbench</a>.</p>
    {:else}
        <SignInPanel completeSignIn />
        <p class="mt-6 max-w-md text-center text-xs leading-5 text-zinc-500">Your account keeps your runs, files, projects and the theorems you hand to Eureka. If you used Eureka before with GitHub or an email link, sign in with the TACC account that has the same email and everything is there. Proving with the AI prover also needs our approval, which you can ask for on the Prove page.</p>
    {/if}
</div>
