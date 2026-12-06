import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import Environments from "../src/app/routes/Environments.svelte";
import { getJSON } from "../src/lib/engine.js";
import { catalog, prefs, toasts } from "../src/app/lib/stores.svelte.js";
import { navigate } from "../src/app/lib/router.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));
vi.mock(import("../src/lib/engine.js"), () => ({ getJSON: vi.fn() }));
vi.mock(import("../src/app/lib/router.js"), async (original) => ({ ...await original(), navigate: vi.fn() }));

const revision = "123456789a".repeat(4);
const installed = { name: "library", available: true, validated: true, lean_toolchain: "leanprover/lean4:v4.22.0",
    lean_version: "4.23.0", repo_url: "https://github.com/example/library", revision, subdir: "lean",
    imports: "import Library", mathlib: { rev: revision, input_rev: "v4.23.0" },
    dependencies: [{ name: "mathlib", rev: revision }, { name: "Batteries", rev: revision, input_rev: "stable" }],
    excluded_modules: [{ module: "Library.X", declaration: "x", conflicts_with: "Mathlib.X", dependents: ["Library.Y"] }] };
const snapshot = (counts) => ({ environments: { library: { starting: 0, warm: 0, busy: 0, queued: 0, ...counts } } });
let view, intervals;
function show({ list = [installed], status = () => snapshot({ warm: 1 }), catalogResponse = () => list, residents = () => list.filter(e => e.available) } = {}) {
    getJSON.mockImplementation(async path => {
        if (path === "/v1/status") return status();
        if (path === "/v1/catalog") return catalogResponse();
        if (path === "/v1/environments") return residents();
        if (path === "/v1/tools") return {};
        throw new Error("Unexpected request " + path);
    });
    view = mount(Environments, { target: document.body });
    return () => intervals.mock.calls.find(([, delay]) => delay === 15000)[0]();
}
beforeEach(() => {
    Object.assign(catalog, { tools: null, environments: null, error: "", loading: false });
    prefs.environment = "";
    toasts.list = [];
    intervals = vi.spyOn(window, "setInterval");
});
afterEach(async () => {
    if (view) await unmount(view);
    document.body.replaceChildren();
    localStorage.removeItem("wb.prefs");
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

test("a failed poll clears live capacity and the next good poll restores it", async () => {
    const status = vi.fn().mockResolvedValueOnce(snapshot({ warm: 1 }))
        .mockRejectedValueOnce(new Error("gateway unavailable")).mockResolvedValueOnce(snapshot({ busy: 1, queued: 2 }));
    const refresh = show({ status });
    await expect.element(page.getByText("1 warm", { exact: true })).toBeVisible();
    await refresh();
    await expect.element(page.getByText("status unavailable", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Worker state unknown.")).toBeVisible();
    await expect.element(page.getByText("1 warm", { exact: true })).not.toBeInTheDocument();
    await refresh();
    await expect.element(page.getByText("1 busy", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/2 queued/)).toBeVisible();
    await expect.element(page.getByText(/All workers are busy/)).toBeVisible();
});

test("an earlier response cannot replace the latest pool state", async () => {
    const first = Promise.withResolvers();
    const status = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(snapshot({ starting: 1 }));
    const refresh = show({ status });
    await expect.poll(() => status.mock.calls.length).toBe(1);
    await refresh();
    await expect.element(page.getByText("1 starting", { exact: true })).toBeVisible();
    first.resolve(snapshot({ warm: 3 }));
    await first.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    await expect.element(page.getByText("1 starting", { exact: true })).toBeVisible();
});

test("catalog pins, exclusions and availability survive navigation into the workbench", async () => {
    const list = [installed, { name: "archived", validated: true }, { name: "unbuilt" }, { name: "resident", available: true }];
    show({ list, status: () => snapshot({ warm: 1, busy: 2 }) });
    const content = page.getByRole("region", { name: "Contents of library" });
    await expect.element(content.getByRole("link", { name: "v4.23.0" })).toHaveAttribute("href", "https://github.com/leanprover-community/mathlib4/tree/" + revision);
    await expect.element(content.getByRole("link", { name: /@ 1234567/ })).toHaveAttribute("href", installed.repo_url + "/tree/" + revision + "/lean");
    await content.getByText(/2 of the library's modules/).click();
    await expect.element(content.getByText(/Library.Y/)).toBeVisible();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValueOnce().mockRejectedValueOnce(new Error("permission denied"));
    await content.getByRole("button", { name: "copy sha" }).click();
    expect(write).toHaveBeenCalledWith(revision);
    await expect.poll(() => toasts.list.at(-1)?.message).toBe("Copied");
    await page.getByRole("button", { name: "Copy", exact: true }).first().click();
    expect(write).toHaveBeenLastCalledWith("import Library");
    await expect.poll(() => toasts.list.at(-1)?.message).toBe("Could not copy");
    const packages = content.getByRole("button", { name: /All packages/ });
    await packages.click();
    await expect.element(content.getByText("Batteries", { exact: true })).toBeVisible();
    await packages.click();
    await expect.element(content.getByText("Batteries", { exact: true })).not.toBeInTheDocument();
    await expect.element(page.getByText("validated here", { exact: true })).toBeVisible();
    await expect.element(page.getByText("never built here", { exact: true })).toBeVisible();
    await expect.element(page.getByText("1 warm · 2 busy", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Use in workbench" }).click();
    expect(JSON.parse(localStorage.getItem("wb.prefs")).environment).toBe("resident");
    expect(navigate).toHaveBeenCalledWith("/app/");
});

test("an older gateway can still list resident environments when its full catalog is missing", async () => {
    show({ catalogResponse: () => { throw new Error("catalog unavailable"); }, status: () => snapshot({}) });
    await expect.element(page.getByRole("heading", { name: "library" })).toBeVisible();
    await expect.element(page.getByText("cold", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/1 of 1 catalog environments/)).toBeVisible();
});

test("a failed resident catalog request identifies the unavailable gateway", async () => {
    show({ residents: () => { throw new Error("engine offline"); } });
    await expect.element(page.getByRole("alert").filter({ hasText: "engine offline" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Use in workbench" })).not.toBeInTheDocument();
});
