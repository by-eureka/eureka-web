import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EXAMPLES } from "../../site/src/app/lib/examples.js";

const [worker] = process.argv.slice(2);
assert.ok(worker, "Pass the path to engine-worker and run in a matching Mathlib environment.");
const requests = EXAMPLES.map(({ name, tool, content, formal_statement }) => ({
    id: name, tool, args: { content, formal_statement },
}));
const verifier = requests.find(request => request.tool === "verify_proof");
requests.push({
    id: "wrong claim", tool: verifier.tool,
    args: { ...verifier.args, content: "import Mathlib\n\ndef answer : ℕ := 7\n\ntheorem question : True := trivial\n" },
});

const child = spawnSync(worker, ["--imports", "import Mathlib"], {
    input: requests.map(request => JSON.stringify(request)).join("\n") + "\n",
    encoding: "utf8", timeout: 5 * 60_000,
});
if (child.error) throw child.error;
assert.equal(child.status, 0, child.stderr);
const [ready, ...responses] = child.stdout.trim().split("\n").map(line => JSON.parse(line));
assert.equal(ready.event, "ready");
assert.ok(ready.imports.includes("Mathlib"));
assert.deepEqual(responses.map(response => response.id), requests.map(request => request.id));
for (const [index, { id, result }] of responses.entries()) {
    const { tool } = requests[index];
    assert.deepEqual(result.lean_messages?.errors, [], id + ": " + JSON.stringify(result));
    if (id === "wrong claim") {
        assert.equal(result.okay, false, id);
        assert.ok(result.failed_declarations.includes("question"));
        continue;
    }
    assert.deepEqual(result.tool_messages.errors, [], id);
    switch (tool) {
        case "check":
        case "verify_proof":
            assert.equal(result.okay, true, id);
            assert.deepEqual(result.failed_declarations, [], id);
            break;
        case "extract_proof_states": {
            const states = result.proof_states.map(state => state.proof_state);
            assert.equal(result.truncated, false);
            assert.ok(states.some(state => state.includes("⊢ p ∧ q")), id);
            assert.ok(states.some(state => state.includes("⊢ p") && state.includes("⊢ q")), id);
            assert.ok(states.includes("no goals"), id);
            break;
        }
        case "sorry2lemma":
            assert.equal(result.lemma_names.length, 2, id);
            assert.equal(new Set(result.lemma_names).size, 2, id);
            for (const name of result.lemma_names) assert.ok(result.content.includes("lemma " + name + " "), name);
            break;
        default:
            assert.fail("Define the expected Engine result for " + tool);
    }
    console.log(id + " passed " + tool);
}
console.log("verify_proof rejected a type-correct proof of a different claim");
