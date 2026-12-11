// Run the workbench's examples with curl and the installed axiom-axle package.
// The Engine test fixture supplies a loopback gateway backed by a compiled Lean worker.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { toBody, fromBody } from "../../site/src/app/lib/form.js";
import { curlSnippet, pythonSnippet, cliSnippet, KEY_PLACEHOLDER } from "../../site/src/app/lib/snippets.js";
import { toolResultCases } from "./tool-result-cases.mjs";

const run = promisify(execFile);
const gateway = new URL(process.env.EUREKA_ENGINE_URL);
assert.equal(gateway.hostname, "127.0.0.1");
const environment = process.env.EUREKA_ENGINE_ENVIRONMENT;
assert.ok(environment);
const contract = JSON.parse(await readFile(process.argv[2], "utf8"));
const proofResults = JSON.parse(await readFile(join(dirname(process.argv[2]), "proof-results.json"), "utf8"));
const catalog = await (await fetch(new URL("/v1/tools", gateway))).json();
assert.deepEqual(Object.keys(catalog).sort(), Object.keys(contract.tools).sort());
const key = "local-snippet-fixture";
let calls = [];

// Record the exact request on its way to the worker. A successful Lean result alone
// cannot distinguish a dropped option or an extra newline in the reader's proof.
const proxy = createServer(async (req, res) => {
    try {
        if (req.method !== "POST" || !req.url.startsWith("/api/v1/") || !Object.hasOwn(catalog, req.url.slice("/api/v1/".length))) {
            res.writeHead(404).end();
            return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const upstream = await fetch(new URL(req.url, gateway), {
            method: "POST", body,
            headers: { authorization: req.headers.authorization || "", "content-type": "application/json" },
        });
        const raw = await upstream.text();
        calls.push({ method: req.method, path: req.url, key: req.headers.authorization,
            body: JSON.parse(body), result: JSON.parse(raw), status: upstream.status });
        res.writeHead(upstream.status, { "content-type": "application/json" }).end(raw);
    } catch (error) {
        res.writeHead(500).end(String(error));
    }
});
await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + proxy.address().port;
const root = await mkdtemp(join(tmpdir(), "eureka-snippets-"));
const languages = [
    ["curl", curlSnippet, "sh"], ["python", pythonSnippet, "python"], ["cli", cliSnippet, "sh"],
];
let count = 0, checkedSources = 0;
try {
    const samples = [
        ["disprove", {
            name: "disproof with a negative first index",
            args: {
                content: "theorem first : False := sorry\ntheorem second : False := sorry\ntheorem third : False := sorry\n",
                indices: [-3, 1],
                terminal_tactics: ["exact id"],
            },
            expected: { disproved_theorems: ["first", "second"] },
        }],
        ...toolResultCases(contract),
    ];
    // Exercise the native verify-proof command and the Eureka comparator option separately.
    const verify = contract.tools.verify_proof;
    const { use_comparator, ...verifyArgs } = verify.args;
    const { comparator, ...verifyExpected } = verify.expected;
    assert.equal(use_comparator, true);
    assert.ok(comparator);
    samples.push(["verify_proof", { args: verifyArgs, expected: verifyExpected }]);
    for (const sample of proofResults) {
        const { name, tool, args, okay, failed_declarations, tool_errors, negation } = sample;
        const invalid = tool === "check" && okay === false;
        if (!invalid && (tool !== "verify_proof" || (!tool_errors && !negation))) continue;
        const expected = { okay };
        if (failed_declarations) expected.failed_declarations = failed_declarations;
        if (tool_errors) expected.tool_messages = { errors: tool_errors };
        if (negation) expected.negation = negation;
        samples.push([tool, { name, args, expected, invalid }]);
    }
    for (const [tool, sample] of samples) {
        const args = { environment, timeout_seconds: 30, ...sample.args };
        if (!args.documents) args.content ??= contract.source;
        const spec = catalog[tool];
        const { body, problems } = toBody(spec, fromBody(spec, args), environment);
        assert.deepEqual(problems, [], tool);
        for (const [field, value] of Object.entries(args)) {
            const effective = Object.hasOwn(body, field) ? body[field] : spec.inputs.find(i => i.name === field).default;
            assert.deepEqual(effective, value, tool + "." + field);
        }
        for (const [language, generate, command] of languages) {
            const label = language + " " + (sample.name ?? tool);
            const cwd = await mkdtemp(join(root, "example-"));
            const code = generate(origin, tool, body).replace(KEY_PLACEHOLDER, key);
            calls = [];
            const options = { cwd, timeout: 45000, maxBuffer: 4 * 1024 * 1024,
                env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, PYTHONUTF8: "1" } };
            const { stdout } = await run(command, ["-c", code], options);
            assert.ok(stdout.trim(), label + " shows a result");
            assert.equal(calls.length, 1, label);
            const [call] = calls;
            assert.deepEqual([call.method, call.path, call.key, call.status],
                ["POST", "/api/v1/" + tool, "Bearer " + key, 200], label);
            assert.deepEqual(call.body, body, label + " request");
            const result = call.result;
            assert.equal(result.info.environment, environment, label);
            if (language === "python") {
                assert.ok(stdout.includes(result.info.request_id), label + " prints the returned request ID");
                if (body.use_comparator) assert.ok(stdout.includes(result.comparator.verdict), label + " prints the comparator verdict");
            } else if (language === "cli" && spec.cli_output.mode === "lean_stdout") {
                assert.equal(stdout, result.content, label + " prints the transformed Lean source");
            } else {
                assert.deepEqual(JSON.parse(stdout), result, label + " prints the complete worker response");
            }
            if (language === "cli" && spec.cli_output.mode === "multiple_files") {
                const output = join(cwd, spec.cli_output.output_dir_default);
                const files = await readdir(output);
                assert.deepEqual(files.sort(), Object.keys(result.documents).map(name => name + ".lean").sort(), label);
                for (const name of files) {
                    const declaration = result.documents[name.slice(0, -".lean".length)];
                    assert.equal(await readFile(join(output, name), "utf8"), declaration.content, label + " " + name);
                }
            }
            const toolErrors = sample.expected?.tool_messages?.errors;
            if (toolErrors || !sample.expected?.negation || sample.expected.okay) {
                assert.deepEqual(result.tool_messages.errors, toolErrors ?? [], label);
            }
            if (sample.leanError) {
                assert.ok(result.lean_messages.errors.some(error => error.includes(sample.leanError)), label);
            } else if (sample.invalid) {
                assert.ok(result.lean_messages.errors.length, label);
                if (sample.expected?.failed_declarations) {
                    assert.deepEqual(result.failed_declarations, sample.expected.failed_declarations, label);
                }
            } else assert.deepEqual(result.lean_messages.errors, [], label);
            if (sample.contains) assert.ok(result.content.includes(sample.contains), label);
            if (sample.expected) assert.partialDeepStrictEqual(result, sample.expected, label);
            if (language === "cli" && (sample.consumer || sample.formal_statement)) {
                const source = sample.document
                    ? await readFile(join(cwd, spec.cli_output.output_dir_default, sample.document + ".lean"), "utf8")
                    : spec.cli_output.mode === "lean_stdout" ? stdout : JSON.parse(stdout).content;
                assert.equal(typeof source, "string", label + " source for consumer proof");
                const content = sample.consumer ? source + "\n" + sample.consumer : source;
                const checkArgs = { content, environment, timeout_seconds: 30 };
                if (typeof args.ignore_imports === "boolean") checkArgs.ignore_imports = args.ignore_imports;
                const checkTool = sample.formal_statement ? "verify_proof" : "check";
                if (sample.formal_statement) checkArgs.formal_statement = sample.formal_statement;
                const checkCode = cliSnippet(origin, checkTool, checkArgs, key);
                const checked = JSON.parse((await run("sh", ["-c", checkCode], options)).stdout);
                assert.equal(calls.length, 2, label + " follow-up request");
                assert.deepEqual([calls[1].path, calls[1].body], ["/api/v1/" + checkTool, checkArgs], label);
                assert.equal(checked.okay, true, label + " consumer proof");
                assert.equal(checked.info.environment, environment, label);
                assert.deepEqual(checked.lean_messages.errors, [], label);
                assert.deepEqual(checked.failed_declarations, sample.unfinished ?? [], label);
                checkedSources++;
            }
            const entries = await readdir(cwd);
            assert.ok(!entries.some(name => name.endsWith(".lean")), label + " leaves no input files in the current directory");
            count++;
        }
    }
    console.log("Passed " + count + " generated examples against " + Object.keys(catalog).length +
        " compiled Engine tools and checked " + checkedSources + " returned sources with the CLI");
} finally {
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
    await rm(root, { recursive: true, force: true });
}
