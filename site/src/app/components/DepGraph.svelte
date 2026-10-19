<script>
    // The dependency graph of a snapshot as inline SVG: nodes are declarations
    // coloured by status, edges are local dependencies, laid out in layers
    // (lib/blueprint.js). No library. Click a node to open its row.
    import { layoutGraph } from "../lib/blueprint.js";

    let { declarations = [], selected = null, onselect } = $props();
    const layout = $derived(layoutGraph(declarations));
    const pos = $derived(new Map(layout.nodes.map((n) => [n.name, n])));
    const fill = { proved: "var(--color-emerald-400)", sorry: "var(--color-amber-300)", error: "var(--color-rose-400)" };
    const pad = 16;
    const related = $derived(new Set(selected ? layout.edges.filter((e) => e.from === selected || e.to === selected).flatMap((e) => [e.from, e.to]) : []));

    function path(e) {
        const a = pos.get(e.from), b = pos.get(e.to);
        if (!a || !b) return "";
        const x1 = a.x + layout.nodeWidth / 2, y1 = a.y + layout.nodeHeight;
        const x2 = b.x + layout.nodeWidth / 2, y2 = b.y;
        const my = (y1 + y2) / 2;
        return `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
    }
    function label(name) { return name.length > 20 ? name.slice(0, 19) + "…" : name; }
</script>

{#if !declarations.length}
    <p class="p-6 text-center text-sm text-zinc-500">Nothing to draw yet.</p>
{:else}
    <div class="wb-scroll overflow-auto">
        <svg width={layout.width + pad * 2} height={layout.height + pad * 2} viewBox="{-pad} {-pad} {layout.width + pad * 2} {layout.height + pad * 2}" role="img" aria-label="Dependency graph: {declarations.length} declarations, {layout.edges.length} dependencies" class="block min-w-full">
            <defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="currentColor" class="text-zinc-500" /></marker></defs>
            {#each layout.edges as e (e.from + "→" + e.to)}
                <path d={path(e)} class="wb-graph-edge {selected && (e.from === selected || e.to === selected) ? 'active' : ''}" stroke-width={selected && (e.from === selected || e.to === selected) ? 2 : 1.2} marker-end="url(#arrow)" />
            {/each}
            {#each layout.nodes as n (n.name)}
                <g class="wb-graph-node" transform="translate({n.x},{n.y})" role="button" tabindex="0" aria-label="{n.name}, {n.kind}, {n.status}" onclick={() => onselect?.(n.name)} onkeydown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onselect?.(n.name); } }} opacity={selected && selected !== n.name && !related.has(n.name) ? 0.35 : 1}>
                    <rect width={layout.nodeWidth} height={layout.nodeHeight} rx="6" fill="var(--color-zinc-950)" stroke={selected === n.name ? "var(--color-sky-400)" : "color-mix(in oklab, var(--color-white) 15%, transparent)"} stroke-width={selected === n.name ? 2 : 1} />
                    <rect x="0" y="0" width="4" height={layout.nodeHeight} rx="2" fill={fill[n.status] ?? "var(--color-zinc-500)"} />
                    <text x="12" y={layout.nodeHeight / 2 + 4} font-family="var(--font-mono)" font-size="11" fill="var(--color-zinc-100)">{label(n.name)}</text>
                    <title>{n.kind} {n.name} · {n.status}</title>
                </g>
            {/each}
        </svg>
    </div>
    <p class="flex flex-wrap items-center gap-3 px-3 py-2 text-[11px] text-zinc-500"><span><span class="mr-1 inline-block size-2 rounded-sm bg-emerald-400"></span>proved</span><span><span class="mr-1 inline-block size-2 rounded-sm bg-amber-300"></span>sorry</span><span><span class="mr-1 inline-block size-2 rounded-sm bg-rose-400"></span>error</span><span>Arrows point from a dependency to what uses it; rows are layers of the longest dependency path.</span></p>
{/if}
