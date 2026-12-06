import assert from "node:assert/strict";
import { decodeShare, encodeShare, exampleBody, fromBody, httpExampleBody, toBody } from "../src/app/lib/form.js";

export async function checkToolExamples(portal) {
    const response = await fetch(portal + "/v1/tools");
    assert.equal(response.status, 200);
    const tools = await response.json();
    for (const name of ["check", "verify_proof", "merge"]) assert.ok(Object.hasOwn(tools, name), name);

    for (const [name, spec] of Object.entries(tools)) {
        const http = httpExampleBody(spec);
        assert.ok(http?.environment, name + " must have a usable HTTP example");
        const examples = [http];
        if (spec.web_ui_example_data) {
            const published = JSON.parse(Buffer.from(decodeURIComponent(spec.web_ui_example_data), "base64").toString("utf8"));
            assert.deepEqual(exampleBody(spec), published, name + " Web example");
            examples.push(published);
        }
        for (const example of examples) {
            const values = fromBody(spec, example);
            const { body, problems } = toBody(spec, values, example.environment);
            assert.deepEqual(problems, [], name + " example validation");
            const defaults = new Map(spec.inputs.map(input => [input.name, input.default]));
            for (const [field, value] of Object.entries(example)) {
                const submitted = Object.hasOwn(body, field) ? body[field] : defaults.get(field);
                assert.deepEqual(submitted, value, name + "." + field);
            }
            assert.deepEqual(decodeShare(encodeShare(name, body)), { tool: name, ...body });
        }
    }
    console.log("Passed Web form contract for " + Object.keys(tools).length + " Engine tools");
}
