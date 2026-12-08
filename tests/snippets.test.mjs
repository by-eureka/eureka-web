import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cliSnippet, curlSnippet, KEY_PLACEHOLDER, pythonSnippet, toPython } from "../site/src/app/lib/snippets.js";

const origin = "https://example.test";
const prefix = "ek_ab12…(your full key)";
const source = "theorem reader's_result : True := by\n  trivial\n-- λ\nLEAN";

test("cURL sends the full request and the selected placeholder as one header", () => {
    const body = { content: source, environment: "lean-core", global_options: { autoImplicit: false } };
    for (const placeholder of [null, prefix]) {
        // Capture the arguments the shell would pass to curl, without making a request.
        const script = 'curl() { printf "%s\\0" "$@"; }\n' + curlSnippet(origin, "check", body, placeholder);
        const argv = execFileSync("sh", ["-c", script], { encoding: "utf8" }).split("\0");
        assert.ok(argv.includes(origin + "/api/v1/check"));
        assert.ok(argv.includes("Authorization: Bearer " + (placeholder ?? KEY_PLACEHOLDER)));
        assert.ok(argv.includes("Content-Type: application/json"));
        assert.deepEqual(JSON.parse(argv[argv.indexOf("-d") + 1]), body);
    }
});

test("generated Python literals round-trip through Python, including nested options and Unicode", () => {
    const value = { content: source, flags: [true, false, null, 4.5], empty: [{}, []], 'key"with a quote': "a\\b" };
    const result = execFileSync("python3", ["-c", "import ast,json,sys; print(json.dumps(ast.literal_eval(sys.stdin.read())))"],
        { input: toPython(value), encoding: "utf8" });
    assert.deepEqual(JSON.parse(result), value);
});

test("Python uses typed methods for upstream tools and the raw SDK request for the comparator", () => {
    const body = { content: source, formal_statement: "theorem t : True := by sorry" };
    const regular = pythonSnippet(origin, "verify_proof", body);
    assert.ok(regular.includes("result = await client.verify_proof("));
    assert.ok(regular.includes("api_key=" + JSON.stringify(KEY_PLACEHOLDER)));
    const comparator = pythonSnippet(origin, "verify_proof", { ...body, use_comparator: true }, prefix);
    assert.ok(comparator.includes("api_key=" + JSON.stringify(prefix)));
    assert.ok(comparator.includes('client.run_one("verify_proof", {'));
    assert.ok(comparator.includes('"use_comparator": True,'));
    const cli = cliSnippet(origin, "verify_proof", { ...body, use_comparator: true }, prefix);
    assert.ok(cli.startsWith("# The axle CLI has no comparator flag."));
    assert.equal(cli.slice(cli.indexOf("\n") + 1), curlSnippet(origin, "verify_proof", { ...body, use_comparator: true }, prefix));
});

test("shell examples preserve positional order and source bytes and leave existing files alone", t => {
    const dir = mkdtempSync(join(tmpdir(), "eureka-cli-unit-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "file.lean"), "my proof");
    const capture = `axle() {
    python3 -c 'import json, os, pathlib, sys
args = sys.argv[1:]
files = [sys.stdin.read() if arg == "-" else pathlib.Path(arg).read_bytes().decode() for arg in args if arg == "-" or arg.endswith(".lean")]
print(json.dumps([os.environ["AXLE_API_KEY"], os.environ["AXLE_API_URL"], args, files]))' "$@"
}
`;
    function execute(tool, body, key) {
        const result = execFileSync("sh", ["-c", capture + cliSnippet(origin, tool, body, key)], {
            cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: dir },
        });
        const [usedKey, url, args, files] = JSON.parse(result);
        assert.equal(usedKey, key ?? KEY_PLACEHOLDER);
        assert.equal(url, origin);
        assert.equal(args[0], tool.replace(/_/g, "-"));
        assert.deepEqual(readdirSync(dir), ["file.lean"]);
        assert.equal(readFileSync(join(dir, "file.lean"), "utf8"), "my proof");
        return { args: args.slice(1), files };
    }
    const check = execute("check", { content: source, names: ["a", "b"], ignore_imports: false,
        mathlib_options: true, global_options: { maxHeartbeats: 150 }, timeout_seconds: 30 }, prefix);
    assert.deepEqual(check.files, [source]);
    assert.deepEqual(check.args, ["-", "--names", "a,b", "--no-ignore-imports", "--mathlib-options", "--global-options",
        '{"maxHeartbeats":150}', "--timeout-seconds", "30"]);
    assert.deepEqual(execute("disprove", { content: source, indices: [-4, 0] }).args, ["-", "--indices=-4,0"]);
    assert.deepEqual(execute("disprove", { content: source, indices: [0, -4] }).args, ["-", "--indices", "0,-4"]);
    assert.deepEqual(execute("verify_proof", { content: source, formal_statement: "a\n" }).files, ["a\n", source]);
    assert.deepEqual(execute("merge", { documents: ["first\n\n", source, "last"] }).files, ["first\n\n", source, "last"]);
    assert.deepEqual(execute("check", {}).files, [""]);
    assert.deepEqual(execute("verify_proof", { formal_statement: "a" }).files, ["a", ""]);
});
