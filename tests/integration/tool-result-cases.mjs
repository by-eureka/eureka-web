export function toolResultCases(contract) {
    const cases = Object.entries(contract.tools);
    for (const sample of contract.additional_cases ?? []) cases.push([sample.tool, sample]);
    return cases;
}
