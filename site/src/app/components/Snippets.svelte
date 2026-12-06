<script>
    // The current request as a cURL command, Python with the axle client, or the
    // axle CLI. `keyLabel` names the key placeholder shown (a prefix like
    // "ek_3f9a…" once the user picks one of theirs on the API page).
    import CodeBlock from "./CodeBlock.svelte";
    import { curlSnippet, pythonSnippet, cliSnippet } from "../lib/snippets.js";
    import { origin } from "../../lib/engine.js";
    import { focus } from "../lib/styles.js";

    let { tool, body, keyPlaceholder = null } = $props();
    let lang = $state("curl");
    const code = $derived(
        lang === "curl" ? curlSnippet(origin(), tool, body, keyPlaceholder)
        : lang === "python" ? pythonSnippet(origin(), tool, body, keyPlaceholder)
        : cliSnippet(origin(), tool, body, keyPlaceholder),
    );
</script>

<div class="space-y-2">
    <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="inline-flex rounded-md border border-white/10 p-0.5 text-xs" role="group" aria-label="Snippet language">
            {#each [["curl", "cURL"], ["python", "Python"], ["cli", "CLI"]] as [value, label]}
                <button type="button" onclick={() => (lang = value)} aria-pressed={lang === value}
                    class="h-6 rounded px-2.5 font-medium transition {lang === value ? 'bg-white text-zinc-900' : 'text-zinc-400 hover:text-white'} {focus}">{label}</button>
            {/each}
        </div>
        <p class="text-xs text-zinc-500">Replace the key with one of yours: every call needs a key of a TACC account.</p>
    </div>
    <CodeBlock {code} label={lang === "python" ? "python" : lang === "cli" && !Object.hasOwn(body, "use_comparator") ? "shell · pip install axiom-axle" : "shell"} tall />
</div>
