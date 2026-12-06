<script>
    // The Lean editor as a Svelte component. CodeMirror is loaded on mount with
    // a dynamic import (editor/setup.js), so pages without an editor never pay
    // for it. `value` is bindable; the editor pushes changes up and the parent's
    // changes are pushed down when they differ from the document.
    import { onMount } from "svelte";
    import { prefs } from "../lib/stores.svelte.js";

    let {
        value = $bindable(""),
        readOnly = false,
        placeholder = "",
        minHeight = "16rem",
        onrun, onrungoals, onsave,
        oncursor, onabbreviation, onfocuschange,
        editor = $bindable(null), // the handle from createEditor, for parents that need it
    } = $props();

    let host;
    let ready = $state(false);
    let failed = $state("");
    let handle = $state.raw(null);
    let lastPushed = value;

    onMount(() => {
        let cancelled = false;
        import("./setup.js")
            .then(({ createEditor }) => {
                if (cancelled) return;
                handle = createEditor({
                    parent: host,
                    doc: value,
                    readOnly,
                    wrap: prefs.wrap,
                    placeholder,
                    onChange: (text) => { lastPushed = text; value = text; },
                    onCursor: (pos) => oncursor?.(pos),
                    onAbbreviation: (text) => onabbreviation?.(text),
                    onRun: () => onrun?.(),
                    onRunGoals: () => onrungoals?.(),
                    onSave: () => onsave?.(),
                    onFocusChange: (focused) => onfocuschange?.(focused),
                });
                lastPushed = handle.getDoc();
                // Tabs: swap another document's state into the view and sync `value`.
                handle.swap = (state, scrollTop = 0) => {
                    handle.setState(state);
                    handle.setReadOnly(readOnly);
                    handle.setWrap(prefs.wrap);
                    handle.setScroll(scrollTop);
                    lastPushed = handle.getDoc();
                    value = lastPushed;
                };
                editor = handle;
                ready = true;
            })
            .catch((error) => { failed = error?.message || String(error); });
        return () => { cancelled = true; handle?.destroy(); handle = null; editor = null; };
    });

    // Parent changed the value (file opened, result applied): push it down.
    $effect(() => {
        if (handle && value !== lastPushed) { lastPushed = value; handle.setDoc(value); }
    });
    $effect(() => { handle?.setReadOnly(readOnly); });
    $effect(() => { handle?.setWrap(prefs.wrap); });
    $effect(() => { if (handle) { void prefs.fontSize; queueMicrotask(() => handle?.requestMeasure()); } });
</script>

<div class="relative h-full min-h-0 wb-scroll" style="--wb-font-size: {prefs.fontSize}px; min-height: {minHeight}">
    {#if !ready && !failed}
        <div class="absolute inset-0 p-3" aria-hidden="true">
            <div class="wb-skeleton h-4 w-2/3"></div>
            <div class="wb-skeleton mt-2 h-4 w-1/2"></div>
            <div class="wb-skeleton mt-2 h-4 w-3/4"></div>
        </div>
        <textarea class="sr-only" aria-label="Lean source (loading editor)" readonly>{value}</textarea>
    {:else if failed}
        <div class="p-3 text-sm text-rose-300" role="alert">The editor could not load: {failed}</div>
        <textarea class="block h-64 w-full bg-transparent p-3 font-mono text-sm text-zinc-100" bind:value readonly={readOnly} aria-label="Lean source"></textarea>
    {/if}
    <div bind:this={host} class="h-full min-h-0 {ready ? '' : 'invisible'}"></div>
</div>
