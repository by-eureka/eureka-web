<script>
    // An environment's name with a muted suffix saying what it contains
    // ("physlib · Mathlib v4.34.1"), looked up in the catalog (available
    // environments first, then the full catalog, fetched once).
    import { environmentInfo, loadFullCatalog, catalog } from "../lib/stores.svelte.js";
    import { environmentSuffix, describeEnvironment } from "../lib/environment.js";

    let { name, class: extra = "" } = $props();
    const env = $derived.by(() => { void catalog.environments; void catalog.full; return environmentInfo(name); });
    const suffix = $derived(environmentSuffix(env));
    $effect(() => { if (name && !env) loadFullCatalog(); });
</script>

{#if name}
    <span class="inline-flex min-w-0 items-baseline gap-1.5 {extra}" title={env ? describeEnvironment(env) : name}>
        <span class="font-mono">{name}</span>
        {#if suffix}<span class="truncate text-[11px] font-normal text-zinc-500">· {suffix}</span>{/if}
    </span>
{/if}
