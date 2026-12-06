// Example files for the workbench's Examples menu: short, and each shows a
// different kind of work (a Mathlib lemma to check, a "find the answer"
// statement for verify_proof, a sorry-filled skeleton for sorry2lemma, a
// tactic proof worth stepping through with the goal panel).
export const EXAMPLES = [
    {
        title: "A Mathlib lemma (check)",
        name: "Examples/Sum.lean",
        tool: "check",
        content: `import Mathlib

/-- The sum of the first n odd numbers is n². -/
theorem sum_odd (n : ℕ) : ∑ i ∈ Finset.range n, (2 * i + 1) = n ^ 2 := by
  induction n with
  | zero => simp
  | succ k ih =>
    rw [Finset.sum_range_succ, ih]
    ring
`,
    },
    {
        title: "Follow the goals (extract_proof_states)",
        name: "Examples/Goals.lean",
        tool: "extract_proof_states",
        content: `import Mathlib

namespace WorkbenchExample

theorem add_comm' (a b : ℕ) : a + b = b + a := by
  induction a with
  | zero => simp
  | succ n ih =>
    rw [Nat.succ_add, ih]
    rfl

example (p q : Prop) (hp : p) (hq : q) : p ∧ q := by
  constructor
  · exact hp
  · exact hq

end WorkbenchExample
`,
    },
    {
        title: "Find the answer (verify_proof)",
        name: "Examples/Answer.lean",
        tool: "verify_proof",
        formal_statement: `import Mathlib

/-- The least n with n^2 > 50. -/
def answer : ℕ := sorry

theorem question : IsLeast {n : ℕ | 50 < n ^ 2} answer := sorry
`,
        content: `import Mathlib

def answer : ℕ := 8

theorem question : IsLeast {n : ℕ | 50 < n ^ 2} answer := by
  constructor
  · norm_num [answer]
  · intro n hn
    change 50 < n ^ 2 at hn
    change 8 ≤ n
    by_contra! h
    have bound := Nat.pow_le_pow_left (by omega : n ≤ 7) 2
    omega
`,
    },
    {
        title: "A skeleton with sorries (sorry2lemma)",
        name: "Examples/Skeleton.lean",
        tool: "sorry2lemma",
        content: `import Mathlib

/-- Every even number greater than two is a sum of two primes… or at least,
here is how one would lay the proof out before filling it in. -/
theorem main_result (n : ℕ) (hn : 2 < n) (he : Even n) :
    ∃ p q : ℕ, p.Prime ∧ q.Prime ∧ p + q = n := by
  have h1 : ∃ p : ℕ, p.Prime ∧ p ≤ n := by
    sorry
  obtain ⟨p, hp, hpn⟩ := h1
  have h2 : (n - p).Prime := by
    sorry
  exact ⟨p, n - p, hp, h2, by omega⟩
`,
    },
];

export const DEFAULT_CONTENT = EXAMPLES[0].content;
