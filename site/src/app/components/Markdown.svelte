<script>
    // Renders markdown (lib/markdown.js): compact for help text from tools.json,
    // full-size for documentation pages. `resolveLink` maps relative links.
    import { renderMarkdown } from "../../lib/markdown.js";
    let { source = "", compact = true, headingOffset = compact ? 2 : 0, resolveLink = null, class: extra = "" } = $props();
    const html = $derived(renderMarkdown(source, { headingOffset, resolveLink }));
</script>

<div class="prose-docs {compact ? 'prose-compact' : ''} {extra}">
    {@html html}
</div>
