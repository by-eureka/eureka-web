import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import Results from "../src/app/components/Results.svelte";

let panel;
function show(result, props = {}) {
    panel = mount(Results, { target: document.body, props: { phase: "done", result, ...props } });
}
afterEach(async () => {
    if (panel) await unmount(panel);
    document.body.replaceChildren();
});

test("a successful Lean check with an unavailable Comparator exposes both verdicts", async () => {
    const report = "Comparator verification is only available for the matching environment";
    show({
        okay: true, comparator: { okay: false, verdict: "unavailable", report },
        tool_messages: { errors: [], warnings: ["Comparator did not run: " + report], infos: [] },
    });
    const status = page.getByRole("status");
    await expect.element(status).toBeVisible();
    expect(status.element().innerText).toMatch(/okay:\s*true/);
    expect(status.element().innerText).toContain("Comparator: unavailable");
    await page.getByText("Comparator report", { exact: true }).click();
    await expect.element(page.getByText(report, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Raw JSON" }).click();
    await expect.element(page.getByRole("button", { name: "Hide raw JSON" })).toHaveAttribute("aria-pressed", "true");
    const raw = document.querySelector("pre code");
    expect(JSON.parse(raw.textContent).comparator.verdict).toBe("unavailable");
});

test("a rejected candidate shows the checker report and the failed declarations", async () => {
    show({
        okay: false, failed_declarations: ["Demo.keep"],
        comparator: { okay: false, verdict: "rejected", report: "Theorem statement does not match" },
    });
    const status = page.getByRole("status");
    await expect.element(status).toBeVisible();
    expect(status.element().innerText).toMatch(/okay:\s*false/);
    expect(status.element().innerText).toContain("Comparator: rejected");
    await expect.element(page.getByRole("heading", { name: "Failed declarations" })).toBeVisible();
    await expect.element(page.getByText("Demo.keep", { exact: true })).toBeVisible();
});

test("a Lean timeout renders recovery guidance and the original diagnostic", async () => {
    show({ error_type: "LeanTimeout", error: "worker exceeded the proof deadline", info: { total_request_time_ms: 2500, request_id: "timeout-a" } });
    const alert = page.getByRole("alert");
    await expect.element(alert.getByRole("heading", { name: /Timed out/ })).toBeVisible();
    await expect.element(alert.getByText("worker exceeded the proof deadline", { exact: true })).toBeVisible();
    await expect.element(alert.getByText("timeout_seconds", { exact: true })).toBeVisible();
    await expect.element(alert.getByText("2.5 s · request timeout-a", { exact: true })).toBeVisible();
    expect(page.getByRole("status").elements()).toHaveLength(0);
});

test("proof-state links move the editor to the original line in a selected fragment", async () => {
    const jump = vi.fn();
    show({ okay: true, proof_states: [{ line: 11, proof_state: "⊢ True" }] }, { offset: 6, onjump: jump });
    await expect.element(page.getByText("⊢ True", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "line 5" }).click();
    expect(jump).toHaveBeenCalledExactlyOnceWith(5, 0);
});

test.each([
    ["idle", null, "Results appear here."], ["running", null, "Running normalize… 3 s"],
    ["failed", "network", "No connection"], ["failed", "busy", "The engine is busy"],
    ["failed", "request", "Request failed"],
])("reports %s (%s) before a result is available", async (phase, kind, label) => {
    show(null, { phase, error: { kind, message: "Try again" }, elapsed: 3, tool: "normalize" });
    await expect.element(page.getByText(label, { exact: phase !== "idle" })).toBeVisible();
    if (kind) await expect.element(page.getByRole("alert").getByText("Try again")).toBeVisible();
});

test("declaration results preserve the extracted source, dependencies and source range", async () => {
    const onjump = vi.fn(), onopen = vi.fn(), onreplace = vi.fn();
    const declaration = "theorem answer : True := sorry";
    show({
        content: "import Init\n" + declaration,
        documents: { answer: { content: declaration, signature: "theorem answer : True", kind: "theorem", type: "True", is_sorry: true,
            index: 1, line_pos: 3, end_line_pos: 5, declaration_messages: { errors: ["first", "second"] }, local_type_dependencies: ["Aux.T"] } },
    }, { offset: 2, sourceLineCount: 2, onjump, onreplace, onopen });
    await page.getByRole("button", { name: "lines 1–2", exact: true }).click();
    expect(onjump).toHaveBeenCalledExactlyOnceWith(1, 0);
    await expect.element(page.getByText("sorry", { exact: true })).toBeVisible();
    await expect.element(page.getByText("2 errors", { exact: true })).toBeVisible();
    await page.getByText("Content and dependencies").click();
    await expect.element(page.getByText("Aux.T", { exact: true })).toBeVisible();
    await page.getByRole("listitem").getByRole("button", { name: "Open in new file" }).click();
    await page.getByRole("listitem").getByRole("button", { name: "Replace editor text" }).click();
    expect(onopen).toHaveBeenCalledExactlyOnceWith(declaration);
    expect(onreplace).toHaveBeenCalledExactlyOnceWith(declaration);
});

test("messages and proof states identify worker-only locations and use original lines in read-only results", async () => {
    show({ truncated: true, lean_messages: { errors: ["-:1:0: error: header", "-:3:2: error: mismatch"] },
        tool_messages: { errors: ["tool failed"] }, documents: { header: { line_pos: 1 }, unknown: {} },
        proof_states: [{ line: 3, proof_state: "⊢ True" }, { line: 5, proof_state: "no goals" }] },
        { offset: 1, sourceLineCount: 2 });
    await expect.element(page.getByRole("status").getByText("3 errors", { exact: true })).toBeVisible();
    for (const label of ["processed line 1:0", "line 2:2", "line 2", "processed line 5", "processed line 1"]) {
        await expect.element(page.getByText(label, { exact: true })).toBeVisible();
    }
    await expect.element(page.getByRole("note")).toBeVisible();
    expect(page.getByRole("button", { name: /(?:processed )?line \d/ }).elements()).toHaveLength(0);
});

test("an engine header or trailer cannot send the editor outside the submitted source", async () => {
    const jump = vi.fn();
    show({ tool_messages: { errors: ["-:1:0: error: header"], infos: ["-:3:2: info: proof"] },
        documents: { generated: { line_pos: 6, end_line_pos: 7 } },
        proof_states: [{ line: 5, proof_state: "no goals" }] }, { onjump: jump, offset: 1, sourceLineCount: 2 });
    await page.getByRole("button", { name: "line 2:2", exact: true }).click();
    expect(jump).toHaveBeenCalledExactlyOnceWith(2, 2);
    const toggle = page.getByRole("button", { name: /Tool messages/ });
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(page.getByRole("button", { name: "line 2:2" }).elements()).toHaveLength(0);
    await toggle.click();
    await expect.element(page.getByRole("button", { name: "line 2:2" })).toBeVisible();
    expect(page.getByRole("button", { name: /processed/ }).elements()).toHaveLength(0);
    await expect.element(page.getByText("processed lines 6–7", { exact: true })).toBeVisible();
    await expect.element(page.getByText("1 error", { exact: true })).toBeVisible();
});

test("shows both disproof verdicts and the failed negation declarations", async () => {
    show({ results: { Good: "no counterexample", Bad: "proof by decide\n" }, disproved_theorems: ["Bad"],
        negated: { Bad: "¬ False" }, negation: { okay: true, failed_declarations: ["Bad"], tool_messages: { warnings: ["partial"] } } });
    await expect.element(page.getByRole("heading", { name: "Disprove 1 of 2 disproved" })).toBeVisible();
    const bad = page.getByRole("listitem").filter({ has: page.getByText("Bad", { exact: true }) });
    for (const label of ["disproved", "¬ False", "proof by decide"]) await expect.element(bad.getByText(label, { exact: true })).toBeVisible();
    await expect.element(page.getByText("not disproved", { exact: true })).toBeVisible();
    await expect.element(page.getByText("content proves the negation", { exact: true })).toBeVisible();
    await expect.element(page.getByText("failed: Bad", { exact: true })).toBeVisible();
});

test("a counterexample report is distinct from a proved negation", async () => {
    show({
        results: { FalseClaim: "Disprove: Plausible reported a counterexample.\n\nx := ()", Unequal: "Proof of negation by decide.", Certain: "Disprove: failed to prove negation." },
        disproved_theorems: ["FalseClaim", "Unequal"],
        disproof_outcomes: { FalseClaim: "counterexample", Unequal: "negation_proved", Certain: "inconclusive" },
    });
    await expect.element(page.getByRole("heading", { name: "Disprove 1 negation proved · 1 counterexample reported" })).toBeVisible();
    const row = (name) => page.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
    await expect.element(row("FalseClaim").getByText("counterexample reported", { exact: true })).toBeVisible();
    await expect.element(row("FalseClaim").getByText(/x := \(\)/)).toBeVisible();
    await expect.element(row("Unequal").getByText("negation proved", { exact: true })).toBeVisible();
    await expect.element(row("Certain").getByText("inconclusive", { exact: true })).toBeVisible();
});

test("renders named lemmas and distinguishes timings from numeric and structured statistics", async () => {
    show({ lemma_names: ["Demo.answer"], timings: { elaborate: 1500 }, repair_stats: { replaced: 2 },
        simplification_stats: { changes: { goals: 4 } }, normalize_stats: {},
        info: { request_id: "abcd1234-5678", execution_time_ms: 1200, queue_time_ms: 120, total_request_time_ms: 1500 } });
    await expect.element(page.getByText("Demo.answer", { exact: true })).toBeVisible();
    for (const value of ["1.5 s", "2", '{"goals":4}']) await expect.element(page.getByRole("cell", { name: value, exact: true })).toBeVisible();
    expect(page.getByRole("status").element().innerText).toContain("queued 120 ms");
    expect(page.getByRole("heading", { name: "normalize_stats" }).elements()).toHaveLength(0);
});

test("an empty cached extraction reports zero names", async () => {
    show({ lemma_names: [], info: { cached_response: true, request_id: "cachedid" } });
    await expect.element(page.getByText("None were extracted.", { exact: true })).toBeVisible();
    expect(page.getByRole("status").element().innerText).toContain("cached");
});
