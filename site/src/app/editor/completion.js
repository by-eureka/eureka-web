// Lean-aware autocompletion: tactic names and keywords from a local list, plus
// the declarations of the file being edited (theorem/def/... names) and the
// other identifiers it uses. No server round trip. Suppressed right after a
// backslash so it does not fight the unicode abbreviations.
import { autocompletion } from "@codemirror/autocomplete";
import { declaredNames } from "../lib/format.js";

const TACTICS = ["intro", "intros", "rintro", "apply", "exact", "exact?", "refine", "rw", "rwa", "simp", "simp?", "simp_all", "simpa", "simp_rw", "dsimp", "omega", "decide", "norm_num", "ring", "ring_nf", "linarith", "nlinarith", "positivity", "field_simp", "constructor", "use", "obtain", "rcases", "cases", "induction", "subst", "symm", "trans", "congr", "ext", "funext", "contradiction", "exfalso", "by_contra", "by_cases", "push_neg", "aesop", "tauto", "trivial", "rfl", "assumption", "specialize", "generalize", "clear", "revert", "change", "unfold", "split", "split_ifs", "left", "right", "norm_cast", "push_cast", "exact_mod_cast", "gcongr", "bound", "grind", "polyrith", "interval_cases", "fin_cases", "abel", "group", "zify", "qify", "lift", "choose", "set", "have", "show", "suffices", "calc", "conv", "all_goals", "any_goals", "repeat", "first", "try", "iterate", "focus", "case", "next", "rename_i", "infer_instance", "apply?", "rw?", "hint", "nth_rewrite", "nth_rw", "convert", "convert_to", "haveI", "letI", "nomatch", "nofun", "done", "skip", "native_decide", "bv_decide", "injection", "filter_upwards", "measurability", "continuity", "fun_prop", "linear_combination", "erw", "classical", "wlog", "contrapose", "contrapose!", "by_contra!", "ac_rfl", "rel", "sorry"];
const KEYWORDS = ["theorem", "lemma", "def", "example", "structure", "class", "instance", "inductive", "abbrev", "axiom", "opaque", "namespace", "section", "end", "open", "variable", "universe", "import", "set_option", "noncomputable", "private", "protected", "partial", "where", "extends", "deriving", "fun", "match", "with", "do", "let", "have", "show", "from", "by", "at", "only", "using", "if", "then", "else", "in", "Type", "Prop", "Sort", "forall", "exists", "termination_by", "decreasing_by", "mutual", "attribute", "macro", "syntax", "notation", "#check", "#eval", "#print", "#reduce", "#lint", "#synth"];
const SNIPPETS = [
    { label: "theorem", apply: "theorem name : stmt := by\n  sorry", detail: "skeleton", type: "keyword" },
    { label: "lemma", apply: "lemma name : stmt := by\n  sorry", detail: "skeleton", type: "keyword" },
    { label: "example", apply: "example : stmt := by\n  sorry", detail: "skeleton", type: "keyword" },
    { label: "induction", apply: "induction n with\n| zero => sorry\n| succ k ih => sorry", detail: "with cases", type: "keyword" },
];

const STATIC = [
    ...TACTICS.map((label) => ({ label, type: "function", detail: "tactic", boost: 1 })),
    ...KEYWORDS.map((label) => ({ label, type: "keyword", detail: "keyword" })),
    ...SNIPPETS,
];

const WORD = /[\p{L}_#][\p{L}\p{N}_'!?.₀-₉]*$/u;
const IDENT_ALL = /[\p{L}_][\p{L}\p{N}_'!?₀-₉]*(?:\.[\p{L}_][\p{L}\p{N}_'!?₀-₉]*)*/gu;

function fromDocument(state) {
    const text = state.doc.toString();
    const out = [];
    const seen = new Set();
    for (const { kind, name } of declaredNames(text)) {
        if (seen.has(name)) continue;
        seen.add(name);
        out.push({ label: name, type: kind === "theorem" || kind === "lemma" ? "property" : "variable", detail: kind, boost: 3 });
    }
    if (text.length < 200000) {
        for (const m of text.matchAll(IDENT_ALL)) {
            const w = m[0];
            if (w.length < 3 || seen.has(w) || /^\d/.test(w)) continue;
            seen.add(w);
            out.push({ label: w, type: "text" });
        }
    }
    return out;
}

function leanCompletions(context) {
    const word = context.matchBefore(WORD);
    if (!word || (word.from === word.to && !context.explicit)) return null;
    if (context.state.doc.sliceString(word.from - 1, word.from) === "\\") return null; // an abbreviation
    if (word.to - word.from < 2 && !context.explicit) return null;
    const typed = context.state.doc.sliceString(word.from, word.to);
    const options = [...STATIC, ...fromDocument(context.state)].filter((o) => o.label !== typed);
    return { from: word.from, options, validFor: /^[\p{L}\p{N}_'!?.₀-₉#]*$/u };
}

export function leanCompletion() {
    return autocompletion({ override: [leanCompletions], icons: false, activateOnTyping: true, maxRenderedOptions: 40, defaultKeymap: true });
}
