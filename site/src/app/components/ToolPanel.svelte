<script>
    // The arguments panel for a tool, generated from /v1/tools metadata. The
    // main `content` is always the editor's text (not shown here); `merge` takes
    // the editor as its first document plus the extra documents entered here.
    // Required inputs come first, the rest under Options. The parent owns the
    // values (one object per tool) and runs the request.
    import Field from "./Field.svelte";
    import Markdown from "./Markdown.svelte";
    import { formInputs, defaultValues } from "../lib/form.js";
    import { focus, primary, btn, small, badge, link } from "../lib/styles.js";
    import { href } from "../lib/router.js";

    let { name, tool, values = $bindable(), running = false, problems = [], onrun, oncancel, onclose, onexample = null, hasExample = false } = $props();

    const HIDDEN = new Set(["content", "environment"]);
    const inputs = $derived(formInputs(tool).filter((i) => !HIDDEN.has(i.name)));
    const main = $derived(inputs.filter((i) => i.required || i.type === "textarea" || i.type === "textarea_list"));
    const options = $derived(inputs.filter((i) => !main.includes(i)));
    const defaults = $derived(defaultValues(tool));
    const changed = $derived(options.filter((i) => JSON.stringify(values?.[i.name]) !== JSON.stringify(defaults[i.name])).length);
    let optionsOpen = $state(false);
    let about = $state(false);

    function submit(event) { event.preventDefault(); onrun?.(); }
    function resetOptions() {
        for (const input of options) values[input.name] = defaults[input.name];
    }
</script>

<form onsubmit={submit} novalidate class="flex max-h-[60vh] min-h-0 shrink-0 flex-col rounded-lg border border-white/10 bg-white/[0.02]" aria-label="{name} arguments">
    <header class="flex items-center gap-2 border-b border-white/5 px-3 py-1.5">
        <h2 class="font-mono text-sm font-semibold text-white">{name}</h2>
        <span class="truncate text-xs text-zinc-500">{tool.title}</span>
        {#if tool.deprecated}<span class={badge("amber")}>deprecated</span>{/if}
        <span class="ml-auto flex items-center gap-1">
            <button type="button" onclick={() => (about = !about)} aria-expanded={about} class={small}>{about ? "Less" : "About"}</button>
            <a href={href("doc", { slug: `tools/${name}` })} class={small}>Docs</a>
            <button type="button" onclick={onclose} class={small} aria-label="Close arguments">×</button>
        </span>
    </header>
    <div class="wb-scroll min-h-0 flex-1 space-y-4 overflow-auto p-3">
        <p class="text-sm leading-5 text-zinc-400">{tool.description}</p>
        {#if about}
            <div class="rounded-md border border-white/10 bg-white/[0.02] p-3">
                <Markdown source={tool.details} />
                {#each Object.entries(tool.sections ?? {}).filter(([k]) => !k.startsWith("__")) as [heading, text]}
                    <h3 class="mt-3 text-sm font-semibold text-zinc-200">{heading}</h3>
                    <Markdown source={text} />
                {/each}
            </div>
        {/if}
        <p class="rounded-md border border-dashed border-white/10 px-2.5 py-1.5 text-xs text-zinc-500">
            <span class="font-mono text-zinc-300">{name === "merge" ? "documents[0]" : "content"}</span> is the editor's text{name === "merge" ? "; add the other files below" : ""}.
        </p>
        {#each main as input (input.name)}
            <Field {input} bind:value={values[input.name]} />
        {/each}
        {#if options.length}
            <details bind:open={optionsOpen} class="rounded-md border border-white/10">
                <summary class="flex h-8 cursor-pointer items-center justify-between rounded-md px-3 text-sm font-medium text-zinc-200 {focus}">
                    Options
                    <span class="text-xs font-normal text-zinc-500">{options.length}{changed ? ` · ${changed} changed` : ""}</span>
                </summary>
                <div class="space-y-4 border-t border-white/5 p-3">
                    {#each options as input (input.name)}
                        <Field {input} bind:value={values[input.name]} />
                    {/each}
                    <button type="button" onclick={resetOptions} class={small}>Reset options</button>
                </div>
            </details>
        {/if}
        {#if problems.length}
            <ul class="list-disc space-y-0.5 rounded-md border border-rose-400/25 bg-rose-400/[0.05] p-2.5 pl-6 text-sm text-rose-200" role="alert">
                {#each problems as problem}<li>{problem}</li>{/each}
            </ul>
        {/if}
    </div>
    <footer class="flex items-center gap-2 border-t border-white/5 px-3 py-2">
        {#if running}
            <button type="button" onclick={oncancel} class={btn}>Cancel</button>
            <span class="text-xs text-zinc-500" role="status">Running…</span>
        {:else}
            <button type="submit" class={primary}>Run {name}</button>
        {/if}
        {#if hasExample && onexample}<button type="button" onclick={onexample} disabled={running} class={btn}>Load example</button>{/if}
    </footer>
</form>
