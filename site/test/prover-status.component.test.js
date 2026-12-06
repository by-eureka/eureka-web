import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import { fromStore, writable } from "svelte/store";
import ProverStatus from "../src/app/components/ProverStatus.svelte";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));

const now = Date.UTC(2026, 0, 1);
const online = { worker_alive_at: new Date(now).toISOString(), serving: "shared", user_credit_usd: 5 };
const key = { model: "personal", base_url: "https://model.example.test/v1", use_when: "offline",
    checked_at: new Date(now).toISOString(), spend_limit_usd: 10, spent_usd: 2 };
let panel;
function show(props) {
    panel = mount(ProverStatus, { target: document.body, props: { now, keyLoaded: true, ...props } });
    return page.getByRole("status", { name: "Prover status" });
}
afterEach(async () => {
    if (panel) await unmount(panel);
    document.body.replaceChildren();
});

test("the first render can precede both the worker heartbeat and the account lookup", async () => {
    panel = mount(ProverStatus, { target: document.body });
    const status = page.getByRole("status", { name: "Prover status" });
    await expect.element(status.getByText("Prover status unknown")).toBeVisible();
    await expect.element(status.getByText("checking your model…")).toBeVisible();
});

test("account credit, runtime details and the model settings action are visible", async () => {
    const manage = vi.fn();
    const status = show({ status: { ...online, checked_at: online.worker_alive_at, pool: "local",
        retrieval: true, retrieval_detail: "online", harness: "fixture", lean: "Lean 4" }, spend: 2.75, onmanage: manage });
    for (const text of ["$2.75 of $5.00 used", "search tools on", "sandboxes: on our server", "harness fixture · Lean 4"])
        await expect.element(status.getByText(text, { exact: true })).toBeVisible();
    await expect.element(status.getByText(/fewer jobs at once/)).toBeVisible();
    await status.getByRole("button", { name: "Choose your model" }).click();
    expect(manage).toHaveBeenCalledOnce();
});

test("live progress updates the allowance and switches to a newly selected personal key", async () => {
    const current = writable({ status: online, loaded: false, key: null, spend: 1 });
    const state = fromStore(current);
    panel = mount(ProverStatus, { target: document.body, props: {
        now, get status() { return state.current.status; }, get keyLoaded() { return state.current.loaded; },
        get modelKey() { return state.current.key; }, get spend() { return state.current.spend; },
    } });
    const status = page.getByRole("status", { name: "Prover status" });
    await expect.element(status.getByText("$1.00 of $5.00 used")).toBeVisible();
    await expect.element(status.getByText("checking your model…")).toBeVisible();
    const pool = { ...online, pool: "tapis", pool_detail: "TACC connected", checked_at: online.worker_alive_at };
    current.set({ status: pool, loaded: true, key, spend: 5.5 });
    await expect.element(status.getByText("$5.50 of $5.00 used")).toBeVisible();
    await expect.element(status.getByText("sandboxes: TACC pods, one per agent")).toBeVisible();
    await expect.element(status.getByText(/now run on your own model/)).toBeVisible();
    current.set({ status: pool, loaded: true, key: { ...key, use_when: "always" }, spend: 5.5 });
    await expect.element(status.getByText(/as you chose/)).toBeVisible();
    await expect.element(status.getByText("$5.50 of $5.00 used")).not.toBeInTheDocument();
    await expect.element(status.getByRole("button", { name: "Your model" })).toBeVisible();
});

test.each([
    ["remaining shared credit", { status: online, spend: 4.99 }, /you have used \$4\.99/],
    ["unknown shared spend", { status: online }, /Your jobs run on a model Eureka provides at no cost to you\./],
    ["exhausted credit with VISTA", { status: { ...online, vista_online: true }, spend: 5, modelKey: key }, /run on Eureka's VISTA deployment/],
    ["exhausted credit with a personal fallback", { status: online, spend: 5, modelKey: key }, /now run on your own model/],
    ["exhausted credit without a fallback", { status: online, spend: 5 }, /new jobs wait until then/],
    ["preferred personal key", { status: online, spend: 5, modelKey: { ...key, use_when: "always" } }, /as you chose/],
    ["VISTA", { status: { ...online, serving: "vista" } }, /run on Eureka's VISTA deployment/],
    ["loading a personal key", { status: { ...online, serving: "" }, keyLoaded: false }, /Checking which model your jobs run on/],
    ["working personal key", { status: { ...online, serving: "" }, modelKey: key }, /Your jobs run on your own model/],
    ["checking a new key", { status: { ...online, serving: "" }, modelKey: { ...key, checked_at: null } }, /being checked/],
    ["refused personal key", { status: { ...online, serving: "" }, modelKey: { ...key, check_error: "invalid key" } }, /new jobs wait in the queue\. Open it/],
    ["spent personal budget", { status: { ...online, serving: "" }, modelKey: { ...key, spent_usd: 10 } }, /Raise it to keep going/],
    ["missing personal key", { status: { ...online, serving: "" } }, /Set that up once/],
    ["unavailable sandboxes", { status: { ...online, pool_online: false } }, /sandboxes the agents work in cannot start/],
    ["lost worker heartbeat", { status: { ...online, worker_alive_at: new Date(now - 6 * 60000).toISOString() } }, /worker has not reported recently/],
    ["no status yet", {}, /Waiting for the prover to report/],
])("%s", async (_label, props, summary) => {
    const status = show(props);
    await expect.element(status.getByText(summary)).toBeVisible();
});
