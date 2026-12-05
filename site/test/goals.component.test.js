import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import GoalPanel from "../src/app/components/GoalPanel.svelte";

let panel;
afterEach(async () => {
    if (panel) await unmount(panel);
    document.body.replaceChildren();
});

test("refreshing an empty goal panel calls the workbench action", async () => {
    const refresh = vi.fn();
    panel = mount(GoalPanel, { target: document.body, props: { onrefresh: refresh } });
    await expect.element(page.getByText(/No goals yet/)).toBeVisible();
    await page.getByRole("button", { name: "Refresh goals" }).click();
    expect(refresh).toHaveBeenCalledTimes(1);
});

test("an earlier goal stays marked as inferred and stale while a refresh runs", async () => {
    const close = vi.fn();
    panel = mount(GoalPanel, { target: document.body, props: {
        states: [{ line: 2, proof_state: "case main\nn : Nat\n⊢ n = n" }],
        line: 3, stale: true, running: true, onclose: close,
    } });
    for (const name of ["(from 2)", "stale", "case main", "n : Nat", "⊢ n = n"]) {
        await expect.element(page.getByText(name, { exact: true })).toBeVisible();
    }
    await expect.element(page.getByRole("button", { name: "Refreshing…" })).toBeDisabled();
    await page.getByRole("button", { name: "Hide goals" }).click();
    expect(close).toHaveBeenCalledTimes(1);
});

test("a cursor before the first recorded state shows no proof state", async () => {
    panel = mount(GoalPanel, { target: document.body, props: {
        states: [{ line: 3, proof_state: "no goals" }], line: 1,
    } });
    await expect.element(page.getByText(/No proof state on this line/)).toBeVisible();
});

test("a completed proof displays its recorded result at the matching line", async () => {
    panel = mount(GoalPanel, { target: document.body, props: {
        states: [{ line: 3, proof_state: "no goals" }], line: 3,
    } });
    await expect.element(page.getByText("no goals ✓", { exact: true })).toBeVisible();
});
