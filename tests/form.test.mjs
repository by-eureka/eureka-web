import assert from "node:assert/strict";
import test from "node:test";
import { decodeShare, defaultValues, encodeShare, exampleBody, formInputs, fromBody, groupTools, httpExampleBody, toBody } from "../site/src/app/lib/form.js";

const tool = { inputs: [
    { name: "environment", type: "text", required: true },
    { name: "content", type: "textarea", required: true },
    { name: "names", type: "list", default: ["demo"] },
    { name: "indices", type: "list", cli_list_type: "int" },
    { name: "options", type: "dict" },
    { name: "timeout_seconds", type: "number", default: 120 },
    { name: "ignore_imports", type: "checkbox", default: true },
] };
const env = "lean-core";
const proof = "theorem π_ok : True := by trivial\n";

test("loading a request preserves source and typed options through the form and its share link", () => {
    const body = { content: proof, indices: [0, -2], options: { pp: true }, timeout_seconds: 15, ignore_imports: false, environment: env };
    const shared = decodeShare(encodeShare("check", body));
    assert.deepEqual(shared, { tool: "check", ...body });
    const values = fromBody(tool, shared);
    assert.deepEqual(values, { content: proof, names: "demo", indices: "0, -2", options: '{"pp":true}', timeout_seconds: "15", ignore_imports: false });
    assert.deepEqual(toBody(tool, values, env), { body, problems: [] });
});

test("the form omits unchanged defaults and reports missing source before sending", () => {
    assert.ok(!formInputs(tool).some(input => input.name === "environment"));
    assert.deepEqual(formInputs(null), []);
    assert.deepEqual(toBody(tool, defaultValues(tool), env), { body: { environment: env }, problems: ["content is required."] });
    assert.deepEqual(toBody(tool, { ...defaultValues(tool), content: proof, names: " X, , Y " }, env),
        { body: { content: proof, names: ["X", "Y"], environment: env }, problems: [] });
});

test("integer list controls reject fractional, malformed and imprecise indices", () => {
    for (const indices of ["1, 2.5", "1, one", "9007199254740993"]) {
        const result = toBody(tool, { ...defaultValues(tool), content: proof, indices }, env);
        assert.match(result.problems.join(" "), /indices.*integer/i);
        assert.ok(!Object.hasOwn(result.body, "indices"));
    }
});

test("number and dictionary controls reject values that the gateway cannot use", () => {
    for (const [input, message] of [["oops", /valid JSON/], ["[]", /JSON object/], ["null", /JSON object/]]) {
        const { problems } = toBody(tool, { ...defaultValues(tool), content: proof, options: input, timeout_seconds: "Infinity" }, env);
        assert.equal(problems.length, 2);
        assert.match(problems[0], message);
        assert.match(problems[1], /timeout_seconds must be a number/);
    }
});

test("merge keeps document order and discards only empty editors", () => {
    const merge = { inputs: [{ name: "documents", type: "textarea_list", required: true }] };
    const values = defaultValues(merge);
    assert.deepEqual(values.documents, ["", ""]);
    assert.deepEqual(toBody(merge, values, env).problems, ["documents needs at least one document."]);
    assert.deepEqual(toBody(merge, fromBody(merge, { documents: ["first\n", "  ", "second"] }), env).body,
        { documents: ["first\n", "second"], environment: env });
});

test("legacy URL-encoded and URL-safe links restore Unicode, invalid links leave the editor alone", () => {
    const request = { tool: "check", content: proof, environment: env };
    const encoded = Buffer.from(JSON.stringify(request)).toString("base64");
    for (const value of [encodeURIComponent(encoded), Buffer.from(JSON.stringify(request)).toString("base64url")]) {
        assert.deepEqual(decodeShare("#section&data=" + value), request);
    }
    for (const hash of [null, "#data=bad!!", "#data=" + btoa("42")]) assert.equal(decodeShare(hash), null);
});

test("catalog examples prefer the Web example and fall back to the documented curl request", () => {
    const http = { http_example: 'curl -d \'{"environment":"lean-core"}\'' };
    const shared = { tool: "check", content: proof };
    assert.deepEqual(exampleBody({ ...http, web_ui_example_data: encodeShare("check", { content: proof }).slice(6) }), shared);
    for (const data of [undefined, "bad!!", btoa("null")]) {
        assert.deepEqual(exampleBody({ ...http, web_ui_example_data: data }), { environment: env });
    }
    assert.equal(httpExampleBody({ http_example: "curl -d 'bad'" }), null);
    assert.equal(httpExampleBody({}), null);
});

test("the catalog lists additional Engine tools without dropping or duplicating known tools", () => {
    assert.deepEqual(groupTools({ new_tool: {}, check: {}, verify_proof: {} }), [
        { title: "Verify", tools: ["verify_proof", "check"] }, { title: "Other", tools: ["new_tool"] },
    ]);
    assert.deepEqual(groupTools({}), []);
});

test("missing required controls each identify their own input, including an empty multi-document request", () => {
    const required = { inputs: ["text", "list", "dict", "number", "textarea_list"].map(type => ({ name: type, type, required: true })) };
    assert.deepEqual(toBody(required, {}, env), {
        body: { environment: env }, problems: ["text is required.", "list is required.", "dict is required.",
            "number is required.", "textarea_list needs at least one document."],
    });
    assert.deepEqual(defaultValues(required), { text: "", list: "", dict: "", number: "", textarea_list: ["", ""] });
});

test("catalog defaults seed independently editable documents and can be overridden", () => {
    const spec = { inputs: [
        { name: "declaration", type: "text", default: "lemma" },
        { name: "documents", type: "textarea_list", default: ["first", "second"] },
        { name: "options", type: "dict", default: { trace: true } },
    ] };
    const values = defaultValues(spec);
    values.documents[0] = "edited";
    assert.deepEqual(spec.inputs[1].default, ["first", "second"]);
    assert.deepEqual(toBody(spec, values, env), {
        problems: [], body: { documents: ["edited", "second"], options: { trace: true }, environment: env },
    });
    values.declaration = "theorem";
    assert.equal(toBody(spec, values, env).body.declaration, "theorem");
});

test("saved requests with scalar document and list values still fill the current controls", () => {
    const spec = { inputs: [
        { name: "documents", type: "textarea_list", default: [] }, { name: "names", type: "list" },
        { name: "options", type: "dict" }, { name: "mode", type: "select" }, { name: "unset", type: "select" },
    ] };
    const values = fromBody(spec, { names: "first, second", documents: proof, options: '{"trace": false}', mode: "auto" });
    assert.deepEqual(values.documents, [proof]);
    assert.deepEqual(toBody(spec, values, env), {
        problems: [], body: { documents: [proof], names: ["first", "second"], options: { trace: false }, mode: "auto", environment: env },
    });
});
