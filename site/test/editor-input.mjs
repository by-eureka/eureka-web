import assert from "node:assert/strict";

export async function checkEditorInput(page) {
    await page.getByRole("button", { name: "Just show me the editor" }).click();
    const editor = page.getByRole("textbox", { name: "Lean source", exact: true }).first();
    await editor.fill("");
    await editor.pressSequentially("example : \\forall x, x \\to");
    await editor.press("Tab");
    await editor.pressSequentially(" x := by");
    await editor.press("Enter");
    await editor.pressSequentially("exact \\<>h");
    assert.match(await editor.innerText(), /example : ∀ x, x → x := by\n\s*exact ⟨h⟩/);
    await editor.press("End");
    await editor.pressSequentially(" -- \\al");
    await editor.press("Escape");
    await editor.pressSequentially(" stays literal");
    assert.match(await editor.innerText(), /-- \\al stays literal$/);
    await editor.press("Shift+Home");
    await editor.pressSequentially("\\alpha");
    assert.match(await editor.innerText(), /\n\s*α$/);
    console.log("Passed Unicode proof entry, selected-text replacement, cursor placement and Escape in the signed-in editor");
}
