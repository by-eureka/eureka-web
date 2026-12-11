import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "playwright/test";
import { encodeShare } from "../src/app/lib/form.js";
import { lineOffset, parseMessage } from "../src/app/lib/messages.js";
import { toolResultCases } from "../../tests/integration/tool-result-cases.mjs";

export async function checkToolResults(page, origin, environment, contractPath) {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const contract = JSON.parse(await readFile(contractPath, "utf8"));
    const catalog = await (await page.request.get(origin + "/v1/tools")).json();
    assert.deepEqual(Object.keys(contract.tools).sort(), Object.keys(catalog).sort());
    const cases = toolResultCases(contract);
    cases.push(["extract_theorems", {
        name: "extraction without local dependencies",
        args: { content: "import Init\nnamespace Standalone\ntheorem truth : True := trivial\nend Standalone\n" },
        expected: { documents: { "Standalone.truth": {
            line_pos: 3, end_line_pos: 3, local_type_dependencies: [], local_value_dependencies: [],
        } } },
        document: "Standalone.truth",
        consumer: "example : True := Standalone.truth",
    }]);
    const lastStep = 40;
    const steps = Array.from({ length: lastStep }, (_, index) =>
        `def step${index + 1} : Nat := step${index} + 1`).join("\n");
    cases.push(["extract_theorems", {
        name: "extraction beyond the editor viewport",
        args: {
            content: `import Init\nnamespace LongResult\ndef step0 : Nat := 0\n${steps}\n` +
                `theorem done : step${lastStep} = ${lastStep} := rfl\nend LongResult\n`,
        },
        expected: { documents: { "LongResult.done": { kind: "theorem" } } },
        document: "LongResult.done",
        consumer: `example : LongResult.step${lastStep} = ${lastStep} := LongResult.done`,
    }]);
    cases.push(["extract_proof_states", {
        name: "proof states with an explicit import",
        args: { content: "import Init\ntheorem complete : True := by\n  trivial" },
        expected: { truncated: false, proof_states: [
            { line: 2, proof_state: "⊢ True" },
            { line: 3, proof_state: "no goals" },
        ] },
    }]);
    cases.push(["extract_proof_states", {
        name: "goals for an unfinished nested proof",
        args: {
            content: "import Init\ntheorem unfinished (n : Nat) : n = n := by\n" +
                "  have nested : True := by",
            ignore_imports: false,
        },
        leanError: "unsolved goals",
        expected: { truncated: false, proof_states: [
            { line: 2, proof_state: "n : Nat\n⊢ n = n" },
            { line: 3, proof_state: "n : Nat\n⊢ True" },
        ] },
    }]);
    for (const [tool, sample] of cases) {
        const args = { ...sample.args, environment, timeout_seconds: 30 };
        if (!args.documents) args.content ??= contract.source;
        const sharedArgs = tool === "merge"
            ? { ...args, documents: [args.documents[0], "def discardedDraft := 0", ...args.documents.slice(1)] }
            : args;
        const share = encodeShare(tool, sharedArgs);
        await page.goto(origin + "/app/" + share.replace("#", "?"));
        if (tool === "merge") {
            const docs = page.getByRole("group", { name: /^documents/ });
            await docs.getByRole("button", { name: "Remove document 1", exact: true }).click();
        }
        const posted = page.waitForResponse(r => r.url() === origin + "/api/v1/" + tool && r.request().method() === "POST");
        await page.getByRole("button", { name: "Run " + tool, exact: true }).click();
        const response = await posted;
        assert.equal(response.status(), 200, tool);
        const sent = response.request().postDataJSON();
        const defaults = new Map(catalog[tool].inputs.map(input => [input.name, input.default]));
        for (const [k, value] of Object.entries(args)) {
            assert.deepEqual(Object.hasOwn(sent, k) ? sent[k] : defaults.get(k), value, tool + "." + k);
        }
        const result = await response.json();
        if (sample.leanError) {
            assert.ok(result.lean_messages.errors.some(error => error.includes(sample.leanError)), sample.name);
        } else {
            assert.deepEqual(result.lean_messages.errors, [], tool);
        }
        assert.deepEqual(result.tool_messages.errors, [], tool);
        assert.equal(result.info.environment, environment);
        if (sample.expected) assert.partialDeepStrictEqual(result, sample.expected, sample.name ?? tool);
        const status = page.getByRole("status").filter({ hasText: result.info.request_id.slice(0, 8) });
        await status.waitFor();
        if (typeof result.okay === "boolean") assert.ok((await status.innerText()).includes("okay: " + result.okay), tool);
        if (result.comparator) assert.ok((await status.innerText()).includes("Comparator: " + result.comparator.verdict));
        if (result.negation) await page.getByRole("heading", { name: /Negation.*does not prove the negation/ }).waitFor();
        const processed = page.getByText("content (as processed)", { exact: true }).locator("../..").locator("pre code");
        assert.equal(await processed.textContent(), result.content, tool + " processed source");
        if (sample.contains) assert.ok(result.content.includes(sample.contains), tool);
        for (const field of ["timings", "normalize_stats", "simplification_stats", "repair_stats"]) {
            if (!result[field] || !Object.keys(result[field]).length) continue;
            const table = page.getByRole("heading", { name: field, exact: true }).locator("..").getByRole("table");
            for (const [metric, value] of Object.entries(result[field])) {
                const row = table.getByRole("row").filter({ has: page.getByRole("rowheader", { name: metric, exact: true }) });
                if (field === "timings") await row.waitFor();
                else assert.equal(await row.getByRole("cell").textContent(), String(value), tool + "." + metric);
            }
        }
        if (result.documents) {
            await checkExtractedDocument(page, args, result, sample);
        }
        if (result.proof_states) await checkProofStates(page, args.content, result, sample);
        if (sample.editorDiagnostic) {
            const { line, column } = sample.editorDiagnostic;
            await page.getByRole("button", { name: `line ${line}:${column}`, exact: true }).click();
            const editor = page.locator(".cm-editor.cm-focused .cm-content");
            await expect.poll(() => editor.evaluate(content => {
                const selection = document.getSelection();
                const node = selection?.anchorNode;
                const row = (node instanceof Element ? node : node?.parentElement)?.closest(".cm-line");
                if (!row || !content.contains(row)) return null;
                const before = document.createRange();
                before.setStart(row, 0);
                before.setEnd(node, selection.anchorOffset);
                return { text: row.textContent, column: [...before.toString()].length };
            })).toEqual({ text: args.content.split("\n")[line - 1], column });
        }
        if (result.lemma_names) {
            const names = page.getByRole("heading", { name: /^Lemma names/ }).locator("..").getByRole("listitem");
            assert.deepEqual(await names.allTextContents(), result.lemma_names);
        }
        if (result.disproved_theorems) {
            const verdict = page.getByRole("heading", { name: /^Disprove/ }).locator("..");
            assert.deepEqual(result.disproved_theorems, sample.expected.disproved_theorems);
            const typedOutcomes = catalog[tool].outputs.some(field => field.name === "disproof_outcomes");
            if (typedOutcomes) {
                const outcomes = Object.keys(sample.expected.results).map(name => [name,
                    sample.expected.disproved_theorems.includes(name) ? "negation_proved" : "inconclusive"]);
                assert.deepEqual(result.disproof_outcomes, Object.fromEntries(outcomes));
            }
            for (const [name, message] of Object.entries(sample.expected.results)) {
                const row = verdict.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
                const accepted = result.disproved_theorems.includes(name);
                const label = typedOutcomes ? (accepted ? "negation proved" : "inconclusive") : (accepted ? "disproved" : "not disproved");
                await row.getByText(label, { exact: true }).waitFor();
                await row.getByText(sample.expected.negated[name], { exact: true }).waitFor();
                assert.equal(await row.locator("pre").textContent(), message);
            }
        }
        await status.getByRole("button", { name: "Raw JSON", exact: true }).click();
        const raw = page.getByText("Response", { exact: true }).locator("../..").locator("pre code");
        assert.deepEqual(JSON.parse(await raw.textContent()), result, tool + " raw response");
        if (sample.leanError && result.proof_states) {
            const saved = await openSavedResponse(page, origin, result.info.request_id);
            const states = saved.getByRole("heading", { name: /^Proof states/ }).locator("..").getByRole("listitem");
            await expect(states).toHaveCount(sample.expected.proof_states.length);
            assert.deepEqual(await states.locator("pre").allTextContents(),
                sample.expected.proof_states.map(state => state.proof_state), sample.name);
            if (sample.editorLines) {
                for (const [index, line] of sample.editorLines.entries()) {
                    await states.nth(index).getByText(`line ${line}`, { exact: true }).waitFor();
                }
            }
            if (sample.editorDiagnostic) {
                const { line, column } = sample.editorDiagnostic;
                await saved.getByText(`line ${line}:${column}`, { exact: true }).waitFor();
            }
            await saved.getByText(sample.leanError).first().waitFor();
        }
        let verificationContent = result.content;
        if (sample.consumer) {
            const documentName = sample.document;
            const block = documentName
                ? page.getByRole("listitem").filter({ has: page.getByText(documentName, { exact: true }) })
                : page.getByText("content (as processed)", { exact: true }).locator("../..");
            const source = documentName ? result.documents[documentName].content : result.content;
            const checked = await checkReturnedSource(page, origin, block, source, sample.consumer, args,
                sample.unfinished ?? []);
            verificationContent = checked.processed;
            if (tool === "have2sorry") await repairLocalProofs(page, origin, args, checked.submitted, sample.repair);
            console.log("Checked " + (documentName ?? sample.name ?? tool + " result") + " in a new workbench tab");
        }
        if (tool === "repair_proofs") {
            await verifyRepairedSource(page, origin, args, result, {
                statement: sample.formal_statement,
                candidate: verificationContent,
            });
        }
    }
    await checkImportPolicy(page, origin, environment);
    await checkSavedDiagnostic(page, origin, environment, {
        name: "type error after import substitution",
        args: { content: "theorem broken : False := by\n  exact True.intro", timeout_seconds: 30 },
        okay: false,
    }, 2);
    await checkVerificationResult(page, origin, environment, {
        name: "disproof of a direct answer",
        args: {
            formal_statement: "def answer : Nat := sorry\ntheorem claim : answer < answer := sorry",
            content: "theorem claim : ∀ n : Nat, ¬ n < n := Nat.lt_irrefl",
            verify_negation: true,
        },
        okay: false,
        failed_declarations: ["answer", "claim"],
        negation: { okay: true, failed_declarations: [], tool_messages: { errors: [] } },
    });
    const proofResults = JSON.parse(await readFile(join(dirname(contractPath), "proof-results.json"), "utf8"));
    for (const sample of proofResults) {
        if (sample.tool === "verify_proof") {
            await checkVerificationResult(page, origin, environment, sample);
        }
        if (sample.tool === "check" && !sample.okay && sample.failed_declarations?.length) {
            await checkSavedDiagnostic(page, origin, environment, sample);
        }
    }
    for (const ignoreImports of [true, false]) {
        await checkDeadlineRecovery(page, origin, environment, ignoreImports);
    }
    console.log("Passed all " + cases.length + " compiled Lean tool results through the signed-in workbench");
}

async function checkDeadlineRecovery(page, origin, environment, ignoreImports) {
    const content = ignoreImports
        ? "import Init\n#eval IO.sleep 1500\ntheorem recoveredDeadline : True := trivial\n"
        : "import Lean.Environment\n#eval IO.sleep 1500\n" +
          "theorem recoveredStrictDeadline (env : Lean.Environment) : env = env := rfl\n";
    const share = encodeShare("check", { content, environment, ignore_imports: ignoreImports, timeout_seconds: 1 });
    await page.goto(origin + "/app/" + share.replace("#", "?"));

    async function runCheck(timeout) {
        const [response] = await Promise.all([
            page.waitForResponse(r => r.url() === origin + "/api/v1/check" && r.request().method() === "POST"),
            page.getByRole("button", { name: "Run check", exact: true }).click(),
        ]);
        assert.equal(response.status(), 200);
        const request = response.request().postDataJSON();
        assert.partialDeepStrictEqual(request, { content, environment, timeout_seconds: timeout });
        assert.equal(request.ignore_imports ?? true, ignoreImports);
        const result = await response.json();
        assert.equal(result.info.cached_response, false);
        return result;
    }

    const expired = await runCheck(1);
    assert.equal(expired.error_type, "LeanTimeout");
    assert.equal(expired.error, "lean worker timeout after 1.0s");
    assert.equal(expired.okay, undefined);
    const liveAlert = page.getByRole("alert").filter({ hasText: expired.error });
    await liveAlert.getByRole("heading", { name: /^Timed out/ }).waitFor();
    await liveAlert.getByText("timeout_seconds", { exact: true }).waitFor();

    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitem", { name: "Options for check", exact: true }).click();
    const form = page.getByRole("form", { name: "check arguments" });
    const timeout = form.getByRole("spinbutton", { name: /^timeout_seconds/ });
    if (!await timeout.isVisible()) await form.locator("summary").click();
    await timeout.fill("10");
    const completed = await runCheck(10);
    assert.equal(completed.okay, true);
    assert.deepEqual(completed.failed_declarations, []);
    assert.equal(completed.content, content);
    assert.notEqual(completed.info.request_id, expired.info.request_id);
    await page.getByRole("status").filter({ hasText: "okay: true" })
        .filter({ hasText: completed.info.request_id.slice(0, 8) }).waitFor();

    const savedTimeout = await openSavedResponse(page, origin, expired.info.request_id);
    await savedTimeout.getByRole("alert").getByText(expired.error, { exact: true }).waitFor();
    const savedCompletion = await openSavedResponse(page, origin, completed.info.request_id);
    await savedCompletion.getByRole("status").filter({ hasText: "okay: true" }).waitFor();
    const processed = savedCompletion.getByText("content (as processed)", { exact: true })
        .locator("../..").locator("pre code");
    assert.equal(await processed.textContent(), content);
    console.log(`Passed the ${ignoreImports ? "cached" : "strict"}-import Lean deadline, retry and saved Workbench results`);
}

async function checkProofStates(page, source, result, sample) {
    const rows = page.getByRole("heading", { name: /^Proof states/ }).locator("..").getByRole("listitem");
    assert.equal(await rows.count(), result.proof_states.length);
    const offset = sample.editorLines ? 0 : lineOffset(source, result.content);
    const editorLines = sample.editorLines ?? result.proof_states.map(state => state.line - offset);
    assert.equal(editorLines.length, result.proof_states.length);
    const panel = page.getByRole("region", { name: "Goals", exact: true });
    if (result.proof_states.length && !(await panel.isVisible())) {
        await page.getByRole("button", { name: "Show goals panel", exact: true }).click();
    }
    for (const [index, state] of result.proof_states.entries()) {
        const row = rows.nth(index);
        const line = "line " + editorLines[index];
        assert.equal(await row.locator("pre").textContent(), state.proof_state);
        await row.getByRole("button", { name: line, exact: true }).click();
        await panel.getByText(line, { exact: true }).waitFor();
        const expected = state.proof_state === "no goals" ? ["no goals ✓"] : state.proof_state.split("\n");
        assert.deepEqual(await panel.locator("pre > span").allTextContents(), expected, line);
    }
}

async function checkExtractedDocument(page, args, result, sample) {
    const name = sample.document ?? Object.keys(sample.expected?.documents ?? result.documents)[0];
    const doc = result.documents[name];
    assert.ok(doc, "Expected an extracted document for " + name);
    const item = page.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
    if (doc.signature) await item.getByText(doc.signature, { exact: true }).waitFor();
    const offset = lineOffset(args.content, result.content);
    const start = doc.line_pos - offset;
    const end = (doc.end_line_pos ?? doc.line_pos) - offset;
    const lines = start === end ? `line ${start}` : `lines ${start}–${end}`;
    await item.getByRole("button", { name: lines, exact: true }).click();

    const dependencies = Object.entries(doc).filter(([key]) => key.endsWith("_dependencies"));
    const expected = sample.expected?.documents?.[name] ?? {};
    for (const [key, values] of dependencies) {
        if (key in expected) assert.deepEqual(values, expected[key], name + " " + key);
    }
    const groups = dependencies.filter(([, values]) => values.length)
        .map(([key, values]) => [key.replace(/_dependencies$/, ""), values.join(", ")]);
    const details = item.getByText("Content and dependencies", { exact: true });
    if (doc.content || groups.length) await details.click();
    else assert.equal(await details.count(), 0, name + " dependency details");
    assert.deepEqual((await item.locator("dt").allTextContents()).sort(),
                     groups.map(([label]) => label).sort(), name + " dependency groups");
    for (const [label, value] of groups) {
        const values = item.getByText(label, { exact: true }).locator("xpath=following-sibling::dd[1]");
        assert.equal(await values.innerText(), value, name + " " + label);
    }
}

async function checkReturnedSource(page, origin, block, source, consumer, {
    environment, ignore_imports = true,
}, unfinished) {
    await block.getByRole("button", { name: "Open in new file", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Lean source", exact: true });
    // Copy the full document because CodeMirror only renders lines near the viewport.
    await page.evaluate(() => navigator.clipboard.writeText(""));
    await editor.press("ControlOrMeta+a");
    await editor.press("ControlOrMeta+c");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(source);
    const withConsumer = source + "\n" + consumer;
    await editor.fill(withConsumer);
    let check = page.getByRole("button", { name: "Check", exact: true });
    if (!ignore_imports) {
        const { form, ignoreImports } = await openCheckImportOptions(page);
        await ignoreImports.setChecked(false);
        check = form.getByRole("button", { name: "Run check", exact: true });
    }
    const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + "/api/v1/check" && r.request().method() === "POST"),
        check.click(),
    ]);
    assert.equal(response.status(), 200);
    const request = response.request().postDataJSON();
    assert.equal(request.content, withConsumer);
    assert.equal(request.environment, environment);
    assert.equal(request.ignore_imports ?? true, ignore_imports);
    const checked = await response.json();
    assert.equal(checked.okay, true);
    assert.deepEqual(checked.lean_messages.errors, []);
    assert.deepEqual(checked.failed_declarations, unfinished);
    await page.getByRole("status").filter({ hasText: checked.info.request_id.slice(0, 8) }).waitFor();
    return { submitted: withConsumer, processed: checked.content };
}

async function repairLocalProofs(page, origin, originalArgs, checkedSource, {
    terminal_tactics = ["trivial"], applied = 2,
} = {}) {
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitem", { name: "Options for repair_proofs", exact: true }).click();
    const form = page.getByRole("form", { name: "repair_proofs arguments" });
    const repairs = form.getByLabel("repairs", { exact: true });
    if (!await repairs.isVisible()) await form.locator("summary").filter({ hasText: /^Options/ }).click();
    await repairs.fill("apply_terminal_tactics");
    await form.getByLabel("terminal_tactics", { exact: true }).fill(terminal_tactics.join(", "));
    const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + "/api/v1/repair_proofs" && r.request().method() === "POST"),
        form.getByRole("button", { name: "Run repair_proofs" }).click(),
    ]);
    assert.equal(response.status(), 200);
    const request = response.request().postDataJSON();
    assert.equal(request.content, checkedSource);
    assert.equal(request.environment, originalArgs.environment);
    assert.deepEqual(request.repairs, ["apply_terminal_tactics"]);
    assert.deepEqual(request.terminal_tactics, terminal_tactics);
    const repaired = await response.json();
    assert.deepEqual(repaired.lean_messages.errors, []);
    assert.deepEqual(repaired.tool_messages.errors, []);
    assert.equal(repaired.repair_stats.apply_terminal_tactics, applied);
    await page.getByRole("status").filter({ hasText: repaired.info.request_id.slice(0, 8) }).waitFor();
    await verifyRepairedSource(page, origin, originalArgs, repaired);
}

async function verifyRepairedSource(page, origin, args, repaired, {
    statement = args.content, candidate = repaired.content,
} = {}) {
    assert.equal(repaired.okay, true);
    assert.notEqual(repaired.content, args.content);
    const sourceBlock = page.getByText("content (as processed)", { exact: true }).locator("../..");
    await sourceBlock.getByRole("button", { name: "Replace editor text", exact: true }).click();
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitem", { name: "Options for verify_proof", exact: true }).click();
    await page.getByLabel(/^formal_statement/).fill(statement);
    const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + "/api/v1/verify_proof" && r.request().method() === "POST"),
        page.getByRole("button", { name: "Run verify_proof", exact: true }).click(),
    ]);
    assert.equal(response.status(), 200);
    const request = response.request().postDataJSON();
    assert.equal(request.content, candidate);
    assert.equal(request.formal_statement, statement);
    assert.equal(request.environment, args.environment);
    const verdict = await response.json();
    assert.equal(verdict.okay, true);
    assert.deepEqual(verdict.failed_declarations, []);
    assert.notEqual(verdict.info.request_id, repaired.info.request_id);
    await page.getByRole("status").filter({ hasText: "okay: true" }).filter({ hasText: verdict.info.request_id.slice(0, 8) }).waitFor();
    console.log("Verified the repaired editor text against its statement through the signed-in workbench");
}

async function openCheckImportOptions(page) {
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitem", { name: "Options for check", exact: true }).click();
    const form = page.getByRole("form", { name: "check arguments" });
    const ignoreImports = form.getByRole("checkbox", { name: /^ignore_imports/ });
    if (!await ignoreImports.isVisible()) await form.locator("summary").click();
    return { form, ignoreImports };
}

async function checkImportPolicy(page, origin, environment) {
    const body = "theorem env_refl (env : Lean.Environment) : env = env := rfl";
    const content = "import Lean.Environment\n" + body;
    const share = encodeShare("check", { content, environment });
    await page.goto(origin + "/app/" + share.replace("#", "?"));
    const { form, ignoreImports } = await openCheckImportOptions(page);
    assert.equal(await ignoreImports.isChecked(), true);

    let strict;
    for (const substitute of [false, true]) {
        await ignoreImports.setChecked(substitute);
        const [response] = await Promise.all([
            page.waitForResponse(r => r.url() === origin + "/api/v1/check" && r.request().method() === "POST"),
            page.getByRole("button", { name: "Run check", exact: true }).click(),
        ]);
        assert.equal(response.status(), 200);
        const request = response.request().postDataJSON();
        assert.equal(request.content, content);
        assert.equal(request.ignore_imports ?? true, substitute);
        const result = await response.json();
        assert.equal(result.okay, !substitute, JSON.stringify(result));
        const status = page.getByRole("status").filter({ hasText: result.info.request_id.slice(0, 8) });
        await status.waitFor();
        assert.ok((await status.innerText()).includes("okay: " + !substitute));
        const processed = page.getByText("content (as processed)", { exact: true }).locator("../..").locator("pre code");
        assert.equal(await processed.textContent(), result.content);
        if (substitute) {
            assert.equal(result.content, "import Init\n" + body + "\n");
            assert.ok(result.lean_messages.errors.some(message => message.includes("Lean.Environment")));
        } else {
            strict = result;
            assert.equal(strict.content, content + "\n");
            assert.deepEqual(strict.failed_declarations, []);
            assert.deepEqual(strict.lean_messages.errors, []);
        }
    }
    const saved = await openSavedResponse(page, origin, strict.info.request_id);
    const processed = saved.getByText("content (as processed)", { exact: true }).locator("../..").locator("pre code");
    assert.equal(await processed.textContent(), strict.content);
}

async function checkSavedDiagnostic(page, origin, environment, sample, expectedEditorLine) {
    const share = encodeShare("check", { timeout_seconds: 30, ...sample.args, environment });
    await page.goto(origin + "/app/" + share.replace("#", "?"));
    const editor = page.getByRole("textbox", { name: "Lean source", exact: true });
    await editor.getByText(sample.args.content.split("\n")[0], { exact: true }).waitFor();
    const [posted] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + "/api/v1/check" && r.request().method() === "POST"),
        page.getByRole("button", { name: "Run check", exact: true }).click(),
    ]);
    assert.equal(posted.status(), 200, sample.name);
    assert.equal(posted.request().postDataJSON().content, sample.args.content, sample.name);
    const result = await posted.json();
    assert.equal(result.okay, sample.okay, sample.name);
    if (sample.failed_declarations) {
        assert.deepEqual(result.failed_declarations, sample.failed_declarations, sample.name);
    }

    const offset = lineOffset(sample.args.content, result.content);
    const diagnostic = result.lean_messages.errors.map(raw => parseMessage(raw, "error"))
        .find(message => message.line !== null &&
            (expectedEditorLine === undefined || message.line - offset === expectedEditorLine));
    assert.ok(diagnostic, "Missing source diagnostic for " + sample.name);
    const location = `line ${diagnostic.line - offset}:${diagnostic.col}`;
    const entry = scope => scope.getByRole("listitem").filter({ has: page.getByText(diagnostic.text, { exact: true }) });
    await entry(page).getByRole("button", { name: location, exact: true }).waitFor();
    if (sample.failed_declarations) await checkFailedDeclarations(page, sample.failed_declarations, sample.name);

    const response = await openSavedResponse(page, origin, result.info.request_id);
    await entry(response).getByText(location, { exact: true }).waitFor();
    assert.equal(await response.getByRole("button", { name: location, exact: true }).count(), 0);
    if (sample.failed_declarations) await checkFailedDeclarations(response, sample.failed_declarations, sample.name);
    console.log("Checked live and saved Workbench diagnostics for " + sample.name);
}

async function checkFailedDeclarations(scope, expected, name) {
    const heading = scope.getByRole("heading", { name: "Failed declarations", exact: true });
    await heading.waitFor();
    assert.deepEqual(await heading.locator("..").getByRole("listitem").allTextContents(), expected, name);
}

async function openSavedResponse(page, origin, requestId) {
    // Gateway history writes asynchronously. Read it through the signed-in Runs page.
    const deadline = Date.now() + 15000;
    let row;
    do {
        const history = page.waitForResponse(response => {
            const url = new URL(response.url());
            return url.pathname.endsWith("/rest/v1/engine_runs") && url.searchParams.get("select")?.split(",").includes("request_id")
                && response.request().method() === "GET" && response.ok();
        }).then(response => response.json());
        const [rows] = await Promise.all([history, page.goto(origin + "/app/runs")]);
        row = rows.find(r => r.request_id === requestId);
    } while (!row && Date.now() < deadline);
    assert.ok(row, "Missing signed-in history for request " + requestId);
    await page.locator('a[href="/app/runs/' + row.id + '"]').click();
    return page.getByRole("region", { name: "Response" });
}

async function checkVerificationResult(page, origin, environment, sample) {
    const { name, args, okay, failed_declarations, negation, tool_errors, comparator_verdict } = sample;
    const share = encodeShare("verify_proof", { ...args, environment });
    await page.goto(origin + "/app/" + share.replace("#", "?"));
    const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + "/api/v1/verify_proof" && r.request().method() === "POST"),
        page.getByRole("button", { name: "Run verify_proof", exact: true }).click(),
    ]);
    assert.equal(response.status(), 200);
    assert.deepEqual(response.request().postDataJSON(), { ...args, environment }, name);
    const result = await response.json();
    assert.deepEqual(result.lean_messages.errors, []);
    assert.equal(result.okay, okay, name);
    if (failed_declarations) assert.deepEqual(result.failed_declarations, failed_declarations, name);
    if (tool_errors) assert.deepEqual(result.tool_messages.errors, tool_errors, name);
    if (comparator_verdict) assert.equal(result.comparator.verdict, comparator_verdict, name);
    if (negation) {
        assert.equal(result.negation.okay, negation.okay, name);
        assert.deepEqual(result.negation.failed_declarations, negation.failed_declarations, name);
        for (const [level, messages] of Object.entries(negation.tool_messages)) {
            assert.deepEqual(result.negation.tool_messages[level], messages, name);
        }
    }

    async function checkVerdicts(scope) {
        const status = scope.getByRole("status").filter({ hasText: result.info.request_id.slice(0, 8) })
            .filter({ hasText: "okay: " + okay });
        await status.waitFor();
        if (comparator_verdict) await status.getByText("Comparator: " + comparator_verdict, { exact: true }).waitFor();
        if (negation) {
            const label = negation.okay ? "content proves the negation" : "does not prove the negation";
            const heading = scope.getByRole("heading", { name: "Negation " + label, exact: true });
            await heading.waitFor();
            const panel = heading.locator("..");
            if (negation.failed_declarations.length) {
                await panel.getByText("failed: " + negation.failed_declarations.join(", "), { exact: true }).waitFor();
            }
            for (const messages of Object.values(negation.tool_messages)) {
                for (const message of messages) await panel.getByText(message, { exact: true }).waitFor();
            }
        }
        if (result.failed_declarations.length) await checkFailedDeclarations(scope, result.failed_declarations, name);
        else assert.equal(await scope.getByRole("heading", { name: "Failed declarations", exact: true }).count(), 0, name);
        const messages = scope.getByText("Tool messages", { exact: true }).locator("../..");
        for (const message of result.tool_messages.errors) await messages.getByText(message, { exact: true }).waitFor();
    }
    await checkVerdicts(page);
    const saved = await openSavedResponse(page, origin, result.info.request_id);
    await checkVerdicts(saved);
    console.log("Checked live and saved Workbench verdicts for " + name);
}
