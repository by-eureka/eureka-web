<script>
    // A dropdown menu: a trigger button (the `trigger` snippet gets {open}) and
    // a panel of items (the `children` snippet gets {close}). Closes on Escape,
    // on a click outside and after an item is chosen. Arrow keys move between
    // menu items.
    let { trigger, children, align = "left", label = "Menu", width = "w-56" } = $props();
    let open = $state(false);
    let root;
    let panel = $state(null);

    function toggle() { open = !open; if (open) queueMicrotask(() => panel?.querySelector("[role=menuitem]:not([disabled])")?.focus()); }
    function close() { open = false; }

    function onDocumentClick(event) { if (open && !root.contains(event.target)) open = false; }
    function keydown(event) {
        if (!open) return;
        if (event.key === "Escape") { event.stopPropagation(); open = false; root.querySelector("button")?.focus(); return; }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const items = [...panel.querySelectorAll("[role=menuitem]:not([disabled])")];
            const i = items.indexOf(document.activeElement);
            const next = items[(i + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
            next?.focus();
        }
    }
    $effect(() => {
        if (!open) return;
        document.addEventListener("click", onDocumentClick, true);
        return () => document.removeEventListener("click", onDocumentClick, true);
    });
</script>

<!-- svelte-ignore a11y_no_static_element_interactions a11y_click_events_have_key_events -->
<div bind:this={root} class="relative inline-flex" onkeydown={keydown} role="presentation">
    <div role="presentation" onclick={toggle}>
        {@render trigger({ open })}
    </div>
    {#if open}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div bind:this={panel} role="menu" aria-label={label} tabindex="-1"
            class="absolute top-full z-40 mt-1 {width} {align === 'right' ? 'right-0' : 'left-0'} rounded-md border border-white/10 bg-ink p-1 shadow-xl shadow-black/40 outline-none"
            onclick={(e) => { if (e.target.closest("[role=menuitem]") && !e.target.closest("[data-keep-open]")) close(); }}>
            {@render children({ close })}
        </div>
    {/if}
</div>
