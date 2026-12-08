export function toolResultCases(contract) {
    const cases = Object.entries(contract.tools);
    for (const sample of contract.additional_cases ?? []) cases.push([sample.tool, sample]);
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
