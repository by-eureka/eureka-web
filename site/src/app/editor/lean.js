// A Lean 4 mode for CodeMirror 6 as a StreamLanguage: a hand-written tokenizer
// (no grammar) that knows comments (nested `/- -/`, `--`), doc comments,
// strings, characters, numbers, attributes, the declaration/term/tactic
// keywords, `sorry` and `#commands`. Good enough for colour, folding by
// indentation and bracket matching; not a parser.
import { StreamLanguage, LanguageSupport, indentUnit, foldService } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

const DECL = new Set(["theorem", "lemma", "def", "example", "structure", "class", "instance", "inductive", "abbrev", "axiom", "opaque", "namespace", "section", "end", "open", "variable", "universe", "import", "set_option", "attribute", "macro", "macro_rules", "syntax", "elab", "notation", "infix", "infixl", "infixr", "prefix", "postfix", "declare_syntax_cat", "mutual", "deriving", "export", "where", "extends", "noncomputable", "private", "protected", "partial", "unsafe", "nonrec", "scoped", "local", "termination_by", "decreasing_by"]);
const MODIFIER = new Set(["noncomputable", "private", "protected", "partial", "unsafe", "nonrec", "scoped", "local"]);
const TERM = new Set(["fun", "λ", "match", "with", "do", "let", "have", "show", "from", "by", "at", "calc", "if", "then", "else", "in", "only", "using", "return", "for", "mut", "unless", "break", "continue", "try", "catch", "finally", "Type", "Sort", "Prop", "forall", "exists", "this", "true", "false", "generalizing", "induction", "cases"]);
const TACTIC = new Set(["intro", "intros", "rintro", "apply", "exact", "exact?", "exacts", "refine", "refine'", "rw", "rwa", "rewrite", "simp", "simp?", "simp_all", "simpa", "simp_rw", "dsimp", "omega", "decide", "norm_num", "ring", "ring_nf", "linarith", "nlinarith", "positivity", "field_simp", "constructor", "use", "exists", "obtain", "rcases", "cases", "cases'", "induction", "induction'", "subst", "symm", "trans", "congr", "ext", "funext", "contradiction", "exfalso", "absurd", "by_contra", "by_cases", "push_neg", "aesop", "tauto", "trivial", "rfl", "assumption", "specialize", "generalize", "clear", "revert", "change", "unfold", "delta", "split", "split_ifs", "left", "right", "exists", "norm_cast", "push_cast", "exact_mod_cast", "apply_fun", "gcongr", "bound", "grind", "polyrith", "nlinarith", "interval_cases", "fin_cases", "mono", "abel", "group", "noncomm_ring", "module", "zify", "qify", "lift", "choose", "set", "let", "have", "show", "suffices", "calc", "conv", "all_goals", "any_goals", "repeat", "first", "try", "iterate", "focus", "case", "next", "rename_i", "rename", "infer_instance", "exact?", "apply?", "rw?", "hint", "library_search", "nth_rewrite", "nth_rw", "convert", "convert_to", "refine", "haveI", "letI", "exacts", "nomatch", "nofun", "sorry", "admit", "done", "skip", "fail", "guard_target", "guard_hyp", "slim_check", "plausible", "native_decide", "simp_arith", "bv_decide", "and_intros", "injection", "exact_mod_cast", "filter_upwards", "measurability", "continuity", "fun_prop", "norm_num1", "linear_combination", "compute_degree", "monicity", "reduce", "whnf", "beta_reduce", "with_reducible", "erw", "rwa", "subst_vars", "classical", "peel", "wlog", "borelize", "tfae_have", "tfae_finish", "field", "cancel_denoms", "push_neg", "contrapose", "contrapose!", "by_contra!", "omega_nat", "simp_intro", "ac_rfl", "exact_mod_cast", "rel", "calc"]);
const COMMAND = /^#(check|eval|print|reduce|exit|lint|help|guard|guard_msgs|synth|simp|norm_num|find|where|align|whnf|conv|instances|explode|min_imports|html|leansearch|loogle)\b/;

// Lean identifiers: letters (any script), digits, _ ' ! ? and subscripts, with
// dotted parts, or anything between « ».
const IDENT = /^(?:«[^»]*»|[\p{L}_][\p{L}\p{N}_'!?₀-₉ᵢ-ᵪⱼ]*)(?:\.(?:«[^»]*»|[\p{L}_][\p{L}\p{N}_'!?₀-₉ᵢ-ᵪⱼ]*))*/u;
const OPERATOR = /^(?::=|=>|<-|->|<->|↔|→|←|↦|∀|∃|λ|¬|∧|∨|≤|≥|≠|∈|∉|⊆|⊂|∪|∩|∘|×|⁻¹|≡|≃|≅|∣|∑|∏|∫|√|∞|⊢|·|∙|•|⊤|⊥|⟹|⟸|⇒|⇐|⊕|⊗|∅|ℕ|ℤ|ℚ|ℝ|ℂ|[-+*/=<>!&|^%~?@$:;,.])/u;

function tokenBase(stream, state) {
    // inside a block comment (possibly nested, possibly a doc comment)
    if (state.comment > 0) {
        while (!stream.eol()) {
            if (stream.match("/-")) { state.comment++; continue; }
            if (stream.match("-/")) { state.comment--; if (state.comment === 0) { const tag = state.doc ? "docComment" : "comment"; state.doc = false; return tag; } continue; }
            stream.next();
        }
        return state.doc ? "docComment" : "comment";
    }
    if (state.string) {
        while (!stream.eol()) {
            const ch = stream.next();
            if (ch === "\\") { stream.next(); continue; }
            if (ch === '"') { state.string = false; return "string"; }
        }
        return "string";
    }
    if (state.attribute > 0) {
        while (!stream.eol()) {
            const ch = stream.next();
            if (ch === "[") state.attribute++;
            else if (ch === "]") { state.attribute--; if (state.attribute === 0) return "attribute"; }
        }
        return "attribute";
    }

    if (stream.eatSpace()) return null;

    if (stream.match("--")) { stream.skipToEnd(); return "comment"; }
    if (stream.match("/--") || stream.match("/-!")) { state.comment = 1; state.doc = true; return tokenBase(stream, state); }
    if (stream.match("/-")) { state.comment = 1; state.doc = false; return tokenBase(stream, state); }
    if (stream.match('"')) { state.string = true; return tokenBase(stream, state); }
    if (stream.match(/^'(?:\\.|[^'\\])'/)) return "character";
    if (stream.match("@[")) { state.attribute = 1; return "attribute"; }
    if (stream.match(COMMAND)) return "command";
    if (stream.match(/^(?:0x[0-9a-fA-F]+|0b[01]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)/)) return "number";

    const ident = stream.match(IDENT);
    if (ident) {
        const word = ident[0];
        // `sorry` stands out wherever it is.
        if (word === "sorry" || word === "admit") return "sorry";
        if (state.afterDecl) { state.afterDecl = false; if (!DECL.has(word) && !MODIFIER.has(word)) return "definition"; }
        if (MODIFIER.has(word)) return "modifier";
        if (DECL.has(word)) {
            if (["theorem", "lemma", "def", "abbrev", "instance", "structure", "class", "inductive", "axiom", "opaque", "namespace", "macro", "syntax", "elab"].includes(word)) state.afterDecl = true;
            return "declKeyword";
        }
        if (TERM.has(word)) return "keyword";
        if (TACTIC.has(word) && state.inTactic) return "tactic";
        // Capitalised identifiers are mostly types and namespaces.
        if (/^[A-Z]/.test(word) || /^[ℕℤℚℝℂ]/.test(word)) return "typeName";
        return "variable";
    }
    // Anything that is not an identifier ends the "name after a declaration keyword" state.
    state.afterDecl = false;
    if (stream.match(/^[()[\]{}⟨⟩⦃⦄‹›«»]/u)) return "bracket";
    if (stream.match(OPERATOR)) return "operator";
    stream.next();
    return null;
}

// `by` and tactic blocks: once a line has `by` (or we are inside a tactic block
// by indentation) tactic names are coloured. Tracked loosely per line.
function token(stream, state) {
    if (stream.sol()) {
        state.afterDecl = false;
        const indent = stream.indentation();
        if (indent === 0 && state.comment === 0) state.inTactic = false;
        if (state.tacticIndent != null && indent > state.tacticIndent) state.inTactic = true;
    }
    const style = tokenBase(stream, state);
    if (style === "keyword" && stream.current() === "by") { state.inTactic = true; state.tacticIndent = stream.indentation(); }
    return style;
}

export const leanLanguage = StreamLanguage.define({
    name: "lean",
    startState: () => ({ comment: 0, doc: false, string: false, attribute: 0, afterDecl: false, inTactic: false, tacticIndent: null }),
    token,
    blankLine(state) { if (state.comment === 0) state.afterDecl = false; },
    tokenTable: {
        declKeyword: t.definitionKeyword,
        keyword: t.keyword,
        modifier: t.modifier,
        tactic: t.controlKeyword,
        definition: t.definition(t.variableName),
        typeName: t.typeName,
        variable: t.variableName,
        sorry: t.invalid,
        command: t.macroName,
        attribute: t.annotation,
        docComment: t.docComment,
        comment: t.lineComment,
        string: t.string,
        character: t.character,
        number: t.number,
        operator: t.operator,
        bracket: t.bracket,
    },
    languageData: {
        commentTokens: { line: "--", block: { open: "/-", close: "-/" } },
        closeBrackets: { brackets: ["(", "[", "{", "⟨", "⦃", "«", '"'] },
        indentOnInput: /^\s*(\||\)|\]|\}|⟩)$/,
        wordChars: "_'!?₀₁₂₃₄₅₆₇₈₉",
    },
});

// Fold a declaration: from the end of a line that starts a declaration (or any
// line followed by deeper-indented lines) to the last deeper-indented line.
const foldByIndent = foldService.of((state, from, to) => {
    const line = state.doc.lineAt(from);
    const indent = /^\s*/.exec(line.text)[0].length;
    if (!line.text.trim()) return null;
    let last = null;
    for (let n = line.number + 1; n <= state.doc.lines; n++) {
        const next = state.doc.line(n);
        if (!next.text.trim()) continue;
        const nextIndent = /^\s*/.exec(next.text)[0].length;
        if (nextIndent <= indent) break;
        last = next;
    }
    return last ? { from: to, to: last.to } : null;
});

export function lean() {
    return new LanguageSupport(leanLanguage, [indentUnit.of("  "), foldByIndent]);
}
