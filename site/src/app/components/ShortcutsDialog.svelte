<script>
    // The `?` dialog: every keyboard shortcut in one place.
    import Modal from "./Modal.svelte";
    import { kbd } from "../lib/styles.js";
    let { onclose } = $props();
    const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
    const mod = mac ? "⌘" : "Ctrl";
    const GROUPS = [
        { title: "Everywhere", keys: [[[mod, "K"], "Command palette: pages, tools, environments"], [["?"], "This dialog"], [["Esc"], "Close dialogs and menus"]] },
        { title: "Workbench", keys: [[[mod, "↵"], "Check the file"], [[mod, "⇧", "↵"], "Refresh goals (extract_proof_states)"], [[mod, "S"], "Save the file"], [[mod, "F"], "Search in the editor"], [[mod, "/"], "Toggle line comment"], [["Tab"], "Convert the abbreviation being typed, else indent"], [["Esc"], "Keep the abbreviation as typed"], [[mod, "Z"], "Undo"], [[mod, "⇧", "Z"], "Redo"], [["Alt", "↑/↓"], "Move line"], [[mod, "D"], "Select next occurrence"]] },
        { title: "Explorer and tabs", keys: [[[mod, "B"], "Show or hide the Explorer"], [[mod, "P"], "Open any of your files by name"], [[mod, "Tab"], "Next tab (browsers may keep this key; Alt+→ also works)"], [[mod, "⇧", "Tab"], "Previous tab (Alt+← also works)"], [["Alt", "1…9"], "Go to tab N"], [[mod, "W"], "Close tab (when the browser lets it through; the × always works)"]] },
        { title: "Unicode input", keys: [[["\\", "alpha"], "α (any Greek letter by name)"], [["\\", "to"], "→   \\l ←   \\iff ↔   \\mapsto ↦"], [["\\", "forall"], "∀   \\exists ∃   \\not ¬   \\and ∧   \\or ∨"], [["\\", "le"], "≤   \\ne ≠   \\in ∈   \\sub ⊆   \\cap ∩   \\cup ∪"], [["\\", "N"], "ℕ   \\R ℝ   \\Z ℤ   \\Q ℚ   \\C ℂ"], [["\\", "<"], "⟨   \\> ⟩   \\sum ∑   \\_1 ₁   \\^-1 ⁻¹   \\\\ \\"]] },
        { title: "Runs", keys: [[["J", "/", "K"], "Move between rows"], [["↵"], "Open the run"]] },
    ];
</script>

<Modal title="Keyboard shortcuts" {onclose} wide>
    <div class="grid gap-6 sm:grid-cols-2">
        {#each GROUPS as g}
            <section>
                <h3 class="text-xs font-semibold tracking-wide text-zinc-500 uppercase">{g.title}</h3>
                <dl class="mt-2 space-y-1.5">
                    {#each g.keys as [keys, what]}
                        <div class="flex items-baseline gap-3 text-sm">
                            <dt class="flex shrink-0 items-center gap-1">{#each keys as k}<kbd class={kbd}>{k}</kbd>{/each}</dt>
                            <dd class="text-zinc-400">{what}</dd>
                        </div>
                    {/each}
                </dl>
            </section>
        {/each}
    </div>
    <p class="mt-5 text-xs text-zinc-500">Abbreviations follow the Lean 4 VS Code extension: a unique match converts as you type (<span class="font-mono">\alpha</span>); otherwise the longest matching prefix converts when the next character cannot extend it (<span class="font-mono">\l </span> → ← ). The symbol palette (Ω in the status bar) shows the abbreviation for every symbol.</p>
</Modal>
