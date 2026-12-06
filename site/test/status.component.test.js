import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import Status from "../src/app/routes/Status.svelte";
import { getJSON } from "../src/lib/engine.js";
import { getProverStatus, watchProverStatus } from "../src/app/data/prover.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));
vi.mock(import("../src/lib/engine.js"), () => ({ getJSON: vi.fn() }));
vi.mock(import("../src/app/data/prover.js"), async original => ({
    ...await original(), getProverStatus: vi.fn(), watchProverStatus: vi.fn(),
}));

let panel, timer, originalURL;
const unwatch = vi.fn();
const clock = () => new Date(Date.now()).toISOString();
function show() {
    panel = mount(Status, { target: document.body });
    return () => timer.mock.calls.find(([, delay]) => delay === 15000)[0]();
}
beforeEach(() => {
    originalURL = location.href;
    timer = vi.spyOn(window, "setInterval");
    getProverStatus.mockResolvedValue(null);
    watchProverStatus.mockReturnValue(unwatch);
});
afterEach(async () => {
    if (panel) await unmount(panel);
    panel = null;
    history.replaceState(null, "", originalURL);
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.resetAllMocks();
});

test("gateway statistics include environments whose only activity is queued work", async () => {
    getJSON.mockResolvedValue({ status: "healthy", up_since: new Date(Date.now() - 26*3600000).toISOString(),
        queue: { current_size: 3, total_active: 1 }, capacity: { healthy_available: 2, total_capacity: 3, healthy_in_flight: 1 },
        cache: { size: 4, hits: 2, hit_rate_percent: 50 }, executors: { local: { name: "core", backend: "local", in_flight: 1, capacity: 3, healthy: true } },
        environments: { waiting: { warm: 0, busy: 0, starting: 0, queued: 3 }, absent: {} },
        stats: { total_requests: 5, failed_requests: 1, by_tool: {
            check: { total_requests: 2, successful_requests: 1, failed_requests: 1 },
            verify_proof: { total_requests: 3, successful_requests: 3, failed_requests: 0, okay_proof_count: 2 },
        } },
    });
    show();
    await expect.element(page.getByText("3 waiting")).toBeVisible();
    const workers = page.getByRole("region", { name: "Workers per environment" });
    await expect.element(workers.getByRole("row", { name: "waiting 0 0 0 3" })).toBeVisible();
    await expect.element(workers.getByText("absent")).not.toBeInTheDocument();
    await expect.element(page.getByText("up 1 d 2 h")).toBeVisible();
    await expect.element(page.getByText("4 responses · 2 hits")).toBeVisible();
    const tools = page.getByRole("region", { name: "Requests by tool" });
    await expect.element(tools.getByRole("listitem").first().getByText("verify_proof")).toBeVisible();
    await expect.element(tools.getByRole("img", { name: "3 requests, 0 failed" })).toBeInTheDocument();
    expect(getJSON).toHaveBeenCalledWith("/v1/status");
});

test("slower gateway and worker reads cannot overwrite a newer snapshot", async () => {
    const gateway = Promise.withResolvers(), worker = Promise.withResolvers();
    getJSON.mockReturnValueOnce(gateway.promise).mockResolvedValue({ status: "healthy" });
    getProverStatus.mockReturnValueOnce(worker.promise).mockResolvedValue({ worker_alive_at: clock(), pool: "tapis", serving: "shared", harness: "current controller" });
    const refresh = show();
    await expect.poll(() => getJSON.mock.calls.length).toBe(1);
    await refresh();
    await watchProverStatus.mock.calls[0][0]();
    gateway.resolve({ status: "degraded" });
    worker.resolve({ worker_alive_at: clock(), harness: "old controller" });
    await new Promise(resolve => setTimeout(resolve, 0));
    await expect.element(page.getByText("healthy", { exact: true })).toBeVisible();
    await expect.element(page.getByText("current controller")).toBeVisible();
    await expect.element(page.getByText("old controller")).not.toBeInTheDocument();
});

test("loss of the worker heartbeat becomes visible while the engine keeps responding", async () => {
    let now = Date.UTC(2026, 0, 2);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    getProverStatus.mockResolvedValue({ worker_alive_at: clock(), serving: "shared", pool: "local" });
    getJSON.mockResolvedValue({ status: "healthy" });
    const refresh = show();
    const prover = page.getByRole("region", { name: "Eureka prover" });
    await expect.element(prover.getByText("Prover online")).toBeVisible();
    now += 301000;
    await refresh();
    await expect.element(prover.getByText("Prover worker not running")).toBeVisible();
    await expect.element(page.getByText("healthy", { exact: true })).toBeVisible();
});

test("the first outage, recovery and a later failed refresh have distinct displays", async () => {
    getProverStatus.mockRejectedValue(new Error("no heartbeat"));
    getJSON.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ status: "healthy" }).mockRejectedValueOnce("lost connection");
    const refresh = show();
    await expect.element(page.getByRole("alert").getByText("offline")).toBeVisible();
    await refresh();
    await expect.element(page.getByText("No requests recorded yet.")).toBeVisible();
    await refresh();
    await expect.element(page.getByText(/Last refresh failed \(lost connection\)/)).toBeVisible();
    await expect.element(page.getByText("healthy", { exact: true })).toBeVisible();
    const clear = vi.spyOn(window, "clearInterval");
    await unmount(panel);
    panel = null;
    expect(unwatch).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledWith(timer.mock.results.find((_, i) => timer.mock.calls[i][1] === 15000).value);
});

test.each([["pods=connected", "TACC account connected."], ["pods_error=expired", "expired"]])("the TACC callback %s is displayed once", async (fragment, notice) => {
    history.replaceState(null, "", location.pathname + "?from=pods#" + fragment);
    getJSON.mockResolvedValue({});
    show();
    await expect.element(page.getByRole("status").filter({ hasText: notice })).toBeVisible();
    expect(location.hash).toBe("");
    expect(location.search).toBe("?from=pods");
});
