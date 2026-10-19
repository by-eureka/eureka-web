// The symbol palette: groups of symbols a mathematician reaches for, each shown
// with the shortest `\abbreviation` from the VS Code table so people learn to
// type them instead. Pure data plus one lookup.
import { abbreviationsFor } from "./abbreviations.js";

const GROUPS = [
    { title: "Logic", symbols: ["∀", "∃", "∃!", "¬", "∧", "∨", "→", "↔", "⊢", "⊤", "⊥", "≠", "=", "≡", "≃", "≅", "∘", "λ", "↦", "∣"] },
    { title: "Sets", symbols: ["∈", "∉", "⊆", "⊂", "⊇", "⊃", "∪", "∩", "∅", "ᶜ", "×", "⋃", "⋂", "𝒫", "ℕ", "ℤ", "ℚ", "ℝ", "ℂ", "𝔽"] },
    { title: "Order & arithmetic", symbols: ["≤", "≥", "<", ">", "≪", "≫", "⁻¹", "√", "∞", "∑", "∏", "∫", "∂", "∇", "±", "⬝", "•", "⊕", "⊗", "⊓", "⊔"] },
    { title: "Arrows", symbols: ["→", "←", "↔", "⇒", "⇐", "⟶", "⟵", "↑", "↓", "↦", "⟹", "⟸", "⇑", "⇓", "⥤", "≫"] },
    { title: "Greek", symbols: ["α", "β", "γ", "δ", "ε", "ζ", "η", "θ", "ι", "κ", "λ", "μ", "ν", "ξ", "π", "ρ", "σ", "τ", "υ", "φ", "χ", "ψ", "ω", "Γ", "Δ", "Θ", "Λ", "Ξ", "Π", "Σ", "Φ", "Ψ", "Ω"] },
    { title: "Sub/superscripts", symbols: ["₀", "₁", "₂", "₃", "₄", "₅", "₆", "₇", "₈", "₉", "ᵢ", "ⱼ", "ₙ", "ₘ", "⁰", "¹", "²", "³", "⁴", "⁵", "⁶", "⁷", "⁸", "⁹", "ⁿ", "ᵐ"] },
    { title: "Brackets", symbols: ["⟨", "⟩", "⦃", "⦄", "‹", "›", "«", "»", "⟦", "⟧", "⌊", "⌋", "⌈", "⌉", "‖", "∣", "·"] },
    { title: "Calculus & analysis", symbols: ["∫", "∬", "∮", "∂", "∇", "Δ", "∞", "ℓ", "𝓝", "→", "⟶", "⨆", "⨅", "∑", "∏", "∘", "ε", "δ"] },
];

// [{title, items: [{symbol, abbreviation}]}]: the abbreviation is the shortest
// in the table (null when the symbol has none, e.g. "=" or "<").
export const palette = GROUPS.map((g) => ({
    title: g.title,
    items: g.symbols.map((symbol) => ({ symbol, abbreviation: abbreviationsFor(symbol)[0] ?? null })),
}));
