import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import SignIn from "../src/app/routes/SignIn.svelte";
import { rememberReturn } from "../src/app/lib/auth.js";
import { auth } from "../src/app/lib/stores.svelte.js";
import { db } from "../src/lib/supabase.js";

vi.mock(import("../src/lib/supabase.js"), () => ({ db: { auth: { verifyOtp: vi.fn() } } }));

const originalUrl = location.href;
let view;

function show(url) {
    history.replaceState(null, "", url);
    view = mount(SignIn, { target: document.body });
}

beforeEach(() => {
    db.auth.verifyOtp.mockReset();
    auth.session = null;
});

afterEach(async () => {
    await unmount(view);
    history.replaceState(null, "", originalUrl);
    sessionStorage.removeItem("wb.returnTo");
});

test("failed token redemption releases the busy state and keeps the way back to the project", async () => {
    const projectUrl = "/app/projects/demo?file=Main.lean#L12";
    history.replaceState(null, "", projectUrl);
    rememberReturn();
    const redemption = Promise.withResolvers();
    db.auth.verifyOtp.mockReturnValueOnce(redemption.promise);
    show("/app/signin?from=project#tapis=fixture-token");

    const pending = page.getByRole("link", { name: "Signing you in…" });
    await expect.element(pending).toHaveAttribute("aria-busy", "true");
    expect(db.auth.verifyOtp).toHaveBeenCalledExactlyOnceWith({ token_hash: "fixture-token", type: "magiclink" });
    expect(location.hash).toBe("");
    expect(location.search).toBe("?from=project");

    redemption.reject(new TypeError("Failed to fetch"));
    await expect.element(page.getByRole("alert")).toHaveTextContent("Could not finish signing in. Use the TACC sign-in link to try again.");
    const retry = page.getByRole("link", { name: "Sign in with TACC" });
    await expect.element(retry).toHaveAttribute("href", "/auth/tapis/login");
    await expect.element(retry).toHaveAttribute("aria-busy", "false");
    expect(sessionStorage.getItem("wb.returnTo")).toBe(projectUrl);
});

test("a session shows the signed-in account and the workbench link", async () => {
    show("/app/signin");
    await expect.element(page.getByRole("link", { name: "Sign in with TACC" })).toBeVisible();
    expect(db.auth.verifyOtp).not.toHaveBeenCalled();
    auth.session = { user: { id: "demo", email: "reader@example.test" } };
    const status = page.getByRole("status");
    await expect.element(status).toBeVisible();
    expect(status.element().textContent).toContain("reader@example.test");
    await expect.element(status.getByRole("link", { name: "Go to the workbench" })).toHaveAttribute("href", "/app/");
    await expect.element(page.getByRole("link", { name: "Sign in with TACC" })).not.toBeInTheDocument();
});
