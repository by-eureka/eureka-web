<script>
    // Renders markdown (lib/markdown.js): compact for help text from tools.json,
    // full-size for documentation pages. `resolveLink` maps relative links.
    import { renderMarkdown } from "../../lib/markdown.js";
    import { copyText } from "../lib/format.js";
    let { source = "", compact = true, headingOffset = compact ? 2 : 0, resolveLink = null, class: extra = "" } = $props();
    const html = $derived(renderMarkdown(source, { headingOffset, resolveLink, copyable: !compact }));
    function copyExamples(node) {
        async function onClick(event) {
            const button = event.target.closest?.("[data-doc-copy]");
            if (!button) return;
            const code = button.closest(".doc-code")?.querySelector("pre code");
            if (!code) return;
            button.textContent = await copyText(code.textContent) ? "Copied" : "Select code to copy";
            setTimeout(() => { button.textContent = "Copy"; }, 1800);
        }
        node.addEventListener("click", onClick);
        return { destroy() { node.removeEventListener("click", onClick); } };
    }
</script>

<div use:copyExamples class="prose-docs {compact ? 'prose-compact' : ''} {extra}">
    {@html html}
</div>
