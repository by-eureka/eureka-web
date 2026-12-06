import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, tick, unmount } from "svelte";
import Proofs from "../src/app/routes/Proofs.svelte";
import { auth, catalog, handoff, prefs } from "../src/app/lib/stores.svelte.js";
import { verifiedProofs, proofCounts } from "../src/app/data/runs.js";
import { listJobs } from "../src/app/data/jobs.js";
import { navigate } from "../src/app/lib/router.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));
vi.mock(import("../src/app/data/runs.js"), async original => ({ ...await original(), verifiedProofs: vi.fn(), proofCounts: vi.fn() }));
vi.mock(import("../src/app/data/jobs.js"), async original => ({ ...await original(), listJobs: vi.fn() }));
vi.mock(import("../src/app/lib/router.js"), async original => ({ ...await original(), navigate: vi.fn() }));
const statement = "theorem together : True := sorry";
const proof = id => ({ id, request: { formal_statement: statement, content: "theorem together : True := trivial",
    use_comparator: true }, response: { okay: true }, created_at: new Date().toISOString(), environment: "original-lean" });
const job = (id, fields) => ({ id, theorems: [id], status: "verified", created_at: new Date().toISOString(),
    lean: statement, ...fields });
let component;
function show() { component = mount(Proofs, { target: document.body }); }
const verified = () => page.getByRole("region", { name: "Verified by you" });
const dialog = () => page.getByRole("dialog");
beforeEach(() => {
    vi.resetAllMocks();
    catalog.full = []; catalog.environments = []; catalog.tools = {};
    prefs.environment = "fallback"; handoff.request = null;
    auth.session = { user: { id: "reader" } };
    verifiedProofs.mockResolvedValue([]); listJobs.mockResolvedValue([]);
    proofCounts.mockResolvedValue({ all: 5, okay: 3, week: 4, okayWeek: 2 });
});
afterEach(async () => {
    if (component) await unmount(component);
    component = null; document.body.replaceChildren();
});

test("the ledger groups equivalent statements and reopens the exact request of the newest verified run", async () => {
    const recent = proof("recent"), earlier = proof("earlier");
    earlier.request.formal_statement = statement.replaceAll(" ", "  ");
    earlier.response.comparator = { verdict: "unavailable" }; recent.response.comparator = { okay: true, verdict: "accepted" };
    verifiedProofs.mockResolvedValue([recent, earlier]);
    show();
    await expect.element(verified().getByText("×2")).toBeVisible();
    await expect.element(verified().getByText("accepted")).toBeVisible();
    await expect.element(page.getByText("2 this week · 5 verification runs in all")).toBeVisible();
    await verified().getByRole("button", { name: "Open →" }).click();
    expect(dialog().getByRole("link", { name: "Run details" }).element().pathname).toBe("/app/runs/recent");
    await dialog().getByRole("button", { name: "Verify again in workbench" }).click();
    expect(handoff.request).toEqual({ tool: "verify_proof", body: { ...recent.request, environment: "original-lean" } });
    expect(navigate).toHaveBeenCalledWith("/app/");
});

test("account changes clear the open proof and discard the previous reader's unfinished query", async () => {
    verifiedProofs.mockResolvedValueOnce([proof("initial")]);
    show();
    await verified().getByRole("button", { name: "Open →" }).click();
    const delayed = Promise.withResolvers();
    verifiedProofs.mockReturnValueOnce(delayed.promise);
    auth.session = { user: { id: "pending" } }; await tick();
    expect(dialog().elements()).toHaveLength(0);
    auth.session = { user: { id: "current" } }; await tick();
    await expect.element(page.getByText("No verified proofs yet")).toBeVisible();
    delayed.resolve([proof("previous")]); await delayed.promise; await tick();
    expect(verified().getByRole("row").elements()).toHaveLength(0);
    auth.session = null;
    await expect.element(page.getByText("The ledger belongs to an account")).toBeVisible();
    auth.session = undefined; await tick();
    expect(verifiedProofs).toHaveBeenCalledTimes(3);
});

test("an incomplete recorded request stays readable, and a failed counts query preserves the proofs", async () => {
    const partial = proof("cut");
    partial.truncated = true; partial.request.content = "theorem together… [20 more characters]";
    verifiedProofs.mockResolvedValue([partial]);
    proofCounts.mockRejectedValue(new Error("counts unavailable"));
    listJobs.mockRejectedValue(new Error("job list unavailable"));
    show();
    await expect.element(page.getByRole("alert")).toHaveTextContent("job list unavailable · counts unavailable");
    await verified().getByText(statement, { exact: true }).click();
    await expect.element(dialog().getByRole("button", { name: "Verify again in workbench" })).toBeDisabled();
    await expect.element(dialog().getByText(/saved request is incomplete/)).toBeVisible();
    await expect.element(dialog().getByRole("link", { name: "Run details" })).toHaveFocus();
    await dialog().getByRole("button", { name: "Close" }).click();
    expect(dialog().elements()).toHaveLength(0);
});

test("worker jobs link to every verified file and keep single-file replay and unfinished logs readable", async () => {
    const files = [{ path: "Main.lean", content: "first module" }, { path: "Helper.lean", content: "second module" }];
    listJobs.mockResolvedValue([
        job("project", { proof: "first module", result_files: files, started_at: "2026-01-01T00:00:00Z", finished_at: "2026-01-01T00:00:02Z" }),
        job("recorded", { proof: "restored", harness: "dev abcdef0 · Lean 4.36.0-rc2" }),
        job("legacy", { proof: "recovered" }), job("failed", { status: "failed", log: "controller exited" }),
        job("queued", { status: "queued", workflow: "refactor" }),
    ]);
    show();
    const row = name => page.getByRole("row").filter({ has: page.getByRole("cell", { name, exact: true }) });
    await row("project").getByRole("button", { name: "Proof", exact: true }).click();
    expect(dialog().getByRole("link", { name: "Open all 2 verified files" }).element().pathname).toBe("/app/prove/project");
    await expect.element(dialog().getByText("Main.lean (verified)")).toBeVisible();
    expect(dialog().getByRole("button", { name: "Verify again in workbench" }).elements()).toHaveLength(0);
    await dialog().getByRole("button", { name: "Close" }).click();
    expect(row("project").getByRole("button", { name: "Verify again" }).elements()).toHaveLength(0);
    await row("recorded").getByRole("button", { name: "Verify again" }).click();
    expect(handoff.request.body.environment).toBe("lean-4.36.0-rc2");
    await row("legacy").getByRole("button", { name: "Proof", exact: true }).click();
    await dialog().getByRole("button", { name: "Verify again in workbench" }).click();
    expect(handoff.request.body).toEqual({ formal_statement: statement, content: "recovered", environment: "lean-4.33.0" });
    await dialog().getByRole("button", { name: "Close" }).click();
    await row("failed").getByRole("button", { name: "Details" }).click();
    await expect.element(dialog().getByText("controller exited")).toBeVisible();
    await dialog().getByRole("button", { name: "Close" }).click();
    await page.getByRole("row").filter({ hasText: "queued" }).getByRole("button", { name: "Details" }).click();
    await expect.element(dialog().getByText(/waiting for a worker/)).toBeVisible();
});
