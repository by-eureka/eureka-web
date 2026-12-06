import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WORKFLOWS } from "../../site/src/lib/lean.js";

const root = process.argv[2];
if (!root) throw new Error("Pass the path to a harness checkout.");
const contract = JSON.parse(readFileSync(join(root, "harness/contracts/v1/workflows.json"), "utf8"));
assert.equal(contract.version, 1);
assert.deepEqual(WORKFLOWS.map(flow => flow.id).sort(), Object.keys(contract.workflows).sort());
for (const { id, group, ends } of WORKFLOWS) {
    const source = { Prove: "proof", Improve: "proof", Formalize: "draft", Understand: "inspect" }[group];
    const outcomes = { verified: ["verified"], either: ["verified", "reported"], report: ["reported"] }[ends];
    assert.deepEqual({ source, outcomes }, contract.workflows[id], id);
}
