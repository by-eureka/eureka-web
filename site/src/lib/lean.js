// Client-side checks that mirror worker.py and the jobs table, so problems
// show up before submitting rather than as a failed job.

// worker.py accepts only plain Lean identifiers as theorem names.
export const NAME = /^[A-Za-z_][A-Za-z0-9_'.!?]*$/;
export const MAX_FILE = 100_000; // jobs.lean length check
export const MAX_NAMES = 200; // jobs.theorems cardinality check (schema-live.sql)

// Fully qualified names of the theorems and lemmas declared in a file, tracking
// `namespace X` / `end X`. A best guess the user can edit, not a Lean parser.
export function declaredTheorems(source) {
    const names = [];
    const spaces = [];
    for (const raw of source.split("\n")) {
        const line = raw.replace(/--.*$/, "").trim();
        let m;
        if ((m = line.match(/^namespace\s+([^\s]+)/))) spaces.push(m[1]);
        else if ((m = line.match(/^end\s+([^\s]+)/)) && spaces.at(-1) === m[1]) spaces.pop();
        else if ((m = line.match(/^(?:@\[[^\]]*\]\s*)?(?:private\s+|protected\s+)?(?:theorem|lemma)\s+([^\s:({[]+)/))) {
            names.push([...spaces, m[1]].join("."));
        }
    }
    return [...new Set(names)];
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
