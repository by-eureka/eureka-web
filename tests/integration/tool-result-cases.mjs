export function toolResultCases(contract) {
    const cases = Object.entries(contract.tools);
    for (const sample of contract.additional_cases ?? []) cases.push([sample.tool, sample]);
    cases.push(["extract_decls", {
        name: "check an extracted theorem that needs a strict import",
        args: {
            content: "import Lean.Environment\ntheorem environment_identity (env : Lean.Environment) : env = env := rfl\n",
            ignore_imports: false,
        },
        document: "environment_identity",
        expected: { documents: { environment_identity: { kind: "theorem" } } },
        consumer: "example (env : Lean.Environment) : env = env := environment_identity env",
    }]);
    cases.push(["repair_proofs", {
        name: "repair an invalid proof and verify the returned source with a consumer",
        args: {
            content: "import Init\ntheorem answer : True ∧ True := by\n  constructor <;> trivial\n  exact True.intro\n",
            repairs: ["remove_extraneous_tactics"],
        },
        formal_statement: "import Init\ntheorem answer : True ∧ True := sorry\n",
        expected: { okay: true, repair_stats: { remove_extraneous_tactics: 1 } },
        consumer: "example : True := answer.2",
    }]);
    return cases;
}
