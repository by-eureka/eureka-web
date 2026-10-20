// Client-side checks that mirror worker.py and the jobs table, so problems
// show up before submitting rather than as a failed job.

// worker.py accepts only plain Lean identifiers as theorem names.
export const NAME = /^[A-Za-z_][A-Za-z0-9_'.!?]*$/;
export const MAX_FILE = 100_000; // jobs.lean length check
export const MAX_NAMES = 200; // jobs.theorems cardinality check (schema-live.sql)

// The theorems the prover will accept in a job, exactly as the harness finds them
// (verify.rs declared_theorems): a line whose first word is `theorem` or `lemma` and whose second
// word is the name, with `namespace X` / `end X` tracked. Not a Lean parser.
export function harnessTheorems(source) {
    const names = [];
    const spaces = [];
    for (const raw of source.split("\n")) {
        const words = raw.split(/\s+/).filter(Boolean);
        const [first, second] = words;
        if (first === "namespace" && second) spaces.push(second);
        else if (first === "end" && second && spaces.at(-1) === second) spaces.pop();
        else if ((first === "theorem" || first === "lemma") && second) names.push([...spaces, second].join("."));
    }
    return [...new Set(names)];
}

// Theorems the file declares in a form the harness does not see: an attribute, `private`,
// `protected` or `noncomputable` before `theorem` on the same line. Each with the line number.
export function hiddenTheorems(source) {
    const visible = new Set(harnessTheorems(source));
    const out = [];
    const spaces = [];
    source.split("\n").forEach((raw, i) => {
        const line = raw.replace(/--.*$/, "").trim();
        let m;
        if ((m = line.match(/^namespace\s+([^\s]+)/))) spaces.push(m[1]);
        else if ((m = line.match(/^end\s+([^\s]+)/)) && spaces.at(-1) === m[1]) spaces.pop();
        else if ((m = line.match(/^((?:@\[[^\]]*\]\s*|private\s+|protected\s+|noncomputable\s+)+)(?:theorem|lemma)\s+([^\s:({[]+)/))) {
            const name = [...spaces, m[2]].join(".");
            if (!visible.has(name)) out.push({ name, line: i + 1, prefix: m[1].trim() });
        }
    });
    return out;
}

// Fully qualified names of the theorems the prover can be asked for: the harness's view.
export function declaredTheorems(source) {
    return harnessTheorems(source);
}

export function parseNames(text) {
    return text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

// Problems that would make the job fail straight away, in the worker's words.
export function problems(source, names) {
    const out = [];
    if (!source.trim()) out.push("Paste a Lean file.");
    else if (!/\bsorry\b/.test(source)) out.push("The file has no sorry for Eureka to fill in.");
    if (source.length > MAX_FILE) out.push(`The file is over ${MAX_FILE.toLocaleString()} characters.`);
    if (!names.length) out.push("Name at least one theorem to prove.");
    if (names.length > MAX_NAMES) out.push(`At most ${MAX_NAMES} theorems per job.`);
    const bad = names.filter((n) => !NAME.test(n));
    if (bad.length) out.push(`Not a plain Lean name: ${bad.join(", ")}`);
    if (source.trim() && names.length) {
        const visible = new Set(harnessTheorems(source));
        const hidden = new Map(hiddenTheorems(source).map((h) => [h.name, h]));
        const unseen = names.filter((n) => NAME.test(n) && !visible.has(n));
        for (const n of unseen) {
            const h = hidden.get(n);
            if (h) out.push(`${n} (line ${h.line}) starts with \`${h.prefix}\`: the prover only recognises a line that begins with \`theorem\` or \`lemma\`. Put \`${h.prefix}\` on its own line above it.`);
            else out.push(`${n} is not declared as a theorem or lemma in the file.`);
        }
    }
    return out;
}

export const EXAMPLE = `import Mathlib

namespace Demo

theorem sum_sq_nonneg (a b : ℝ) : 0 ≤ a ^ 2 + b ^ 2 := by
  sorry

theorem two_mul_eq (n : ℕ) : 2 * n = n + n := by
  sorry

end Demo
`;
