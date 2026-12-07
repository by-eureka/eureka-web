import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import ModelKey from "../src/app/components/ModelKey.svelte";
import { db } from "../src/lib/supabase.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: { from: vi.fn() } }));
let panel;
const write = vi.fn(), update = vi.fn(), remove = vi.fn(), changed = vi.fn(), close = vi.fn();
const fixtureKey = "unit-fixture-value-for-this-form";
const existing = { user_id: "reader", gateway: "custom", base_url: "https://fixture.example/v1", model: "proof-model",
    key_hint: "form", spend_limit_usd: 5, spent_usd: 5, use_when: "offline", jobs_run: 1, input_tokens: 22, output_tokens: 10,
    last_used_at: "2026-01-01T00:00:00Z", checked_at: "2026-01-01T00:00:00Z", check_error: "gateway rejected the model", last_error: "request failed" };
function show(props = {}) { panel = mount(ModelKey, { target: document.body, props: { onchange: changed, onclose: close, ...props } }); }
const field = name => page.getByLabelText(name);
const button = name => page.getByRole("button", { name, exact: true });
beforeEach(() => {
    vi.resetAllMocks();
    db.from.mockImplementation(table => {
        expect(table).toBe("model_keys");
        return { insert: write, update: fields => ({ eq: (name, value) => update(fields, name, value) }),
            delete: () => ({ not: remove }) };
    });
});
afterEach(async () => { if (panel) await unmount(panel); panel = null; document.body.replaceChildren(); vi.restoreAllMocks(); });

test("a failed save keeps the draft and a successful retry clears the key", async () => {
    write.mockResolvedValueOnce({ error: { message: "save unavailable" } }).mockResolvedValue({ error: null });
    show();
    await field(/^Model \*/).fill("proof-model");
    await field(/^API key/).fill(fixtureKey);
    await button("Save").click();
    await expect.element(page.getByText("save unavailable")).toBeVisible();
    await expect.element(field(/^API key/)).toHaveValue(fixtureKey);
    expect(changed).not.toHaveBeenCalled();
    await button("Save").click();
    await expect.element(page.getByText(/Saved. We are trying/)).toBeVisible();
    await expect.element(field(/^API key/)).toHaveValue("");
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1][0]).toMatchObject({ gateway: "openrouter", model: "proof-model", spend_limit_usd: 5, key_hint: "form", api_key: fixtureKey });
    expect(changed).toHaveBeenCalledOnce();
    await button("Close").click();
    expect(close).toHaveBeenCalledOnce();
});

test("editing a saved model keeps its key and requires a replacement when changing gateways", async () => {
    update.mockResolvedValue({ error: null });
    show({ modelKey: existing });
    await expect.element(page.getByText("gateway rejected the model")).toBeVisible();
    await expect.element(page.getByText(/limit reached/)).toBeVisible();
    await expect.element(page.getByText("request failed")).toBeVisible();
    await field(/^Spend limit/).fill("8.25");
    await button("Save changes").click();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ spend_limit_usd: 8.25, use_when: "offline" }), "user_id", "reader");
    expect(update.mock.calls[0][0]).not.toHaveProperty("api_key");
    await field(/^Gateway address/).fill("https://new.example/v1");
    await button("Save changes").click();
    await expect.element(page.getByText(/You changed the gateway/)).toBeVisible();
    expect(update).toHaveBeenCalledTimes(1);
});

test("clearing model prices updates the spending help and leaves both price fields editable", async () => {
    update.mockResolvedValue({ error: null });
    show({ modelKey: { ...existing, price_input: 0, price_output: 1.25 } });
    const inputPrice = field("Input, $ per million tokens");
    const outputPrice = field("Output, $ per million tokens");
    const counted = page.getByText("Counted at the prices you give below.", { exact: false });
    const unknown = page.getByText(/We know no price for this gateway/);
    await expect.element(counted).toBeVisible();
    await expect.element(inputPrice).toHaveValue(0);

    await inputPrice.fill("");
    await expect.element(unknown).toBeVisible();
    await expect.element(outputPrice).toBeVisible();
    await button("Save changes").click();
    await expect.element(page.getByText("Give both the input and the output price, or neither.")).toBeVisible();
    expect(update).not.toHaveBeenCalled();

    await outputPrice.fill("");
    await button("Save changes").click();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ price_input: null, price_output: null }), "user_id", "reader");
});

test("cancelled removal, refusal by the server and removal show distinct outcomes", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    remove.mockResolvedValueOnce({ error: { message: "removal refused" } }).mockResolvedValue({ error: null });
    show({ modelKey: existing, serviceModel: true });
    await button("Remove").click();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("model Eureka provides"));
    expect(remove).not.toHaveBeenCalled();
    await button("Remove").click();
    await expect.element(page.getByText("removal refused")).toBeVisible();
    await button("Remove").click();
    await expect.element(page.getByText("Removed.")).toBeVisible();
    expect(changed).toHaveBeenCalledOnce();
});
