<script>
    // One form control, built from an entry of a tool's `inputs`. The value's
    // shape per type is described in form.js.
    import Markdown from "./Markdown.svelte";
    import { focus, input as inputClass, textarea as textareaClass, small } from "../lib/styles.js";

    let { input, value = $bindable() } = $props();
    const id = $derived(`field-${input.name}`);
    let showDetails = $state(false);

    // Checkboxes also have a default; mention it so people know what "off" means.
    const placeholder = $derived(input.placeholder ?? "");

    function addDocument() { value = [...(value ?? []), ""]; }
    function removeDocument(i) { value = value.filter((_, j) => j !== i); }
</script>

<div>
    <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
            {#if input.type === "checkbox"}
                <label class="flex min-h-9 cursor-pointer items-center gap-3 text-sm text-zinc-200">
                    <input {id} type="checkbox" bind:checked={value} class="size-4 rounded border-white/20 bg-white/5 accent-sky-400 {focus}" />
                    <span><span class="font-mono text-xs text-zinc-300">{input.name}</span> <span class="text-zinc-400">— {input.description}</span></span>
                </label>
            {:else}
                <svelte:element this={input.type === "textarea_list" ? "p" : "label"} id="{id}-label"
                    for={input.type === "textarea_list" ? undefined : id} class="block text-sm font-medium text-zinc-200">
                    <span class="font-mono text-xs text-zinc-300">{input.name}</span>
                    {#if input.required}<span aria-hidden="true" class="ml-1 text-rose-300" title="Required">*</span><span class="sr-only"> (required)</span>{/if}
                </svelte:element>
                <p id="{id}-help" class="mt-0.5 text-xs text-zinc-500">{input.description}</p>
            {/if}
        </div>
        {#if input.details}
            <button type="button" onclick={() => (showDetails = !showDetails)} aria-expanded={showDetails} aria-controls="{id}-details"
                aria-label="About {input.name}" title="About {input.name}"
                class="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-white/10 font-mono text-xs text-zinc-400 transition hover:border-white/30 hover:text-white {showDetails ? 'bg-white/10 text-white' : ''} {focus}">?</button>
        {/if}
    </div>

    {#if showDetails}
        <div id="{id}-details" class="mt-2 rounded-xl border border-white/10 bg-white/[0.02] p-3">
            <Markdown source={input.details} />
        </div>
    {/if}

    {#if input.type === "textarea"}
        <textarea {id} bind:value rows={input.required ? 10 : 4} spellcheck="false" autocapitalize="off" {placeholder}
            aria-describedby="{id}-help" aria-required={input.required || undefined} class="mt-2 {textareaClass}"></textarea>

    {:else if input.type === "textarea_list"}
        <div class="mt-2 space-y-3" role="group" aria-labelledby="{id}-label" aria-describedby="{id}-help">
            {#each value ?? [] as _, i}
                <div>
                    <div class="flex items-center justify-between">
                        <label for="{id}-{i}" class="text-xs text-zinc-500">Document {i + 1}</label>
                        {#if (value?.length ?? 0) > 1}
                            <button type="button" onclick={() => removeDocument(i)} aria-label="Remove document {i + 1}" class={small}>Remove</button>
                        {/if}
                    </div>
                    <textarea id="{id}-{i}" bind:value={value[i]} rows="6" spellcheck="false" autocapitalize="off" placeholder={placeholder || "theorem foo : 1 = 1 := rfl"}
                        class="mt-1 {textareaClass}"></textarea>
                </div>
            {/each}
            <button type="button" onclick={addDocument} class="inline-flex min-h-9 items-center rounded-full border border-dashed border-white/15 px-3 text-xs text-zinc-300 transition hover:border-white/30 hover:text-white {focus}">+ Add a document</button>
        </div>

    {:else if input.type === "list"}
        <input {id} type="text" bind:value spellcheck="false" autocapitalize="off" {placeholder}
            aria-describedby="{id}-help {id}-format" class="mt-2 font-mono {inputClass}" />
        <p id="{id}-format" class="mt-1 text-xs text-zinc-600">Separate items with commas.</p>

    {:else if input.type === "dict"}
        <textarea {id} bind:value rows="2" spellcheck="false" autocapitalize="off" {placeholder}
            aria-describedby="{id}-help {id}-format" aria-required={input.required || undefined} class="mt-2 {textareaClass}"></textarea>
        <p id="{id}-format" class="mt-1 text-xs text-zinc-600">A JSON object.</p>

    {:else if input.type === "number"}
        <input {id} type="number" bind:value step="any" {placeholder} aria-describedby="{id}-help"
            class="mt-2 max-w-40 font-mono {inputClass}" />

    {:else if input.type !== "checkbox"}
        <input {id} type="text" bind:value spellcheck="false" autocapitalize="off" {placeholder} aria-describedby="{id}-help"
            aria-required={input.required || undefined} class="mt-2 font-mono {inputClass}" />
    {/if}
</div>
