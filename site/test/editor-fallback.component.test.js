import { expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import LeanEditor from "../src/app/editor/LeanEditor.svelte";

vi.mock(import("../src/app/editor/setup.js"), () => ({
    createEditor() { throw new Error("editor unavailable"); },
}));

test.each([true, false])("the fallback keeps the original proof and its read-only setting (%s)", async readOnly => {
    const value = "theorem local_goal : True := trivial";
    const component = mount(LeanEditor, { target: document.body, props: { value, readOnly } });
    try {
        await expect.element(page.getByRole("alert")).toHaveTextContent("The editor could not load: editor unavailable");
        const field = page.getByRole("textbox", { name: "Lean source", exact: true });
        await expect.element(field).toHaveValue(value);
        expect(field.element().readOnly).toBe(readOnly);
        if (!readOnly) {
            await field.fill("theorem personal_draft : True := trivial");
            await expect.element(field).toHaveValue("theorem personal_draft : True := trivial");
        }
    } finally { await unmount(component); }
});
