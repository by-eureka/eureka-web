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
    show({ error_type: "LeanTimeout", error: "worker exceeded the proof deadline" });
    const alert = page.getByRole("alert");
    await expect.element(alert.getByRole("heading", { name: /Timed out/ })).toBeVisible();
    await expect.element(alert.getByText("worker exceeded the proof deadline", { exact: true })).toBeVisible();
    await expect.element(alert.getByText("timeout_seconds", { exact: true })).toBeVisible();
    expect(page.getByRole("status").elements()).toHaveLength(0);
});

test("proof-state links move the editor to the original line in a selected fragment", async () => {
    const jump = vi.fn();
    show({ okay: true, proof_states: [{ line: 11, proof_state: "⊢ True" }] }, { offset: 6, onjump: jump });
    await expect.element(page.getByText("⊢ True", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "line 5" }).click();
    expect(jump).toHaveBeenCalledExactlyOnceWith(5, 0);
});
