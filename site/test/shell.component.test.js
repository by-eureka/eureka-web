import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mount, unmount } from "svelte";
import App from "../src/app/App.svelte";
import { auth, catalog, handoff, prefs, signOut, toast, toasts } from "../src/app/lib/stores.svelte.js";
import { claimMemberships } from "../src/app/data/collab.js";

// Route bodies have their own suites. The shell decides when to mount them and which route they receive.
vi.mock(import("../src/app/routes/Prove.svelte"), () => import("./ShellRoute.svelte"));
vi.mock(import("../src/app/routes/Workbench.svelte"), () => import("./ShellRoute.svelte"));
vi.mock(import("../src/app/routes/Docs.svelte"), () => import("./ShellRoute.svelte"));
vi.mock(import("../src/app/routes/Environments.svelte"), () => import("./ShellRoute.svelte"));
vi.mock(import("../src/app/routes/Status.svelte"), () => { throw new Error("Status bundle unavailable"); });
vi.mock(import("../src/lib/supabase.js"), () => ({ db: {} }));
vi.mock(import("../src/app/lib/stores.svelte.js"), async original => ({
    ...await original(), startAuth: vi.fn(), loadCatalog: vi.fn(), signOut: vi.fn(),
}));
vi.mock(import("../src/app/data/collab.js"), async original => ({ ...await original(), claimMemberships: vi.fn() }));

const originalUrl = location.href;
const box = () => page.getByRole("combobox");
const dialog = name => page.getByRole("dialog", { name, exact: true });
const button = name => page.getByRole("button", { name, exact: true });
let view;

function show(path = "/app/prove") {
    history.replaceState(null, "", path);
    view = mount(App, { target: document.body });
}

async function search(query) {
    await userEvent.keyboard("{Control>}k{/Control}");
    await expect.element(dialog("Command palette")).toBeVisible();
    await box().fill(query);
}

beforeEach(() => {
    vi.clearAllMocks();
    claimMemberships.mockResolvedValue(undefined);
    auth.session = null;
    catalog.tools = { verify_proof: { title: "Verify a proof", description: "Compare the theorem" } };
    catalog.environments = [{ name: "lean-test", description: "Test environment" }];
    prefs.environment = "core";
    prefs.palette = false;
    toasts.list = [];
    handoff.request = null;
});

afterEach(async () => {
    if (view) await unmount(view);
    document.body.replaceChildren();
    history.replaceState(null, "", originalUrl);
    sessionStorage.removeItem("wb.returnTo");
    localStorage.removeItem("wb.prefs");
    localStorage.removeItem("theme");
    vi.restoreAllMocks();
});

test("the palette changes the theme once and the toolbar immediately offers the reverse action", async () => {
    show();
    const start = document.documentElement.dataset.theme || "dark";
    const other = start === "dark" ? "light" : "dark";
    await search("toggle theme");
    await userEvent.keyboard("{Enter}");
    expect(document.documentElement.dataset.theme).toBe(other);
    expect(localStorage.getItem("theme")).toBe(other);
    await button("Switch to " + start + " mode").click();
    expect(document.documentElement.dataset.theme).toBe(start);
});

test("switching from keyboard help to the palette opens one dialog and Escape returns to the launcher", async () => {
    show();
    const launcher = button("Keyboard shortcuts");
    await launcher.click();
    await expect.element(dialog("Keyboard shortcuts")).toBeVisible();
    await userEvent.keyboard("{Control>}k{/Control}");
    await expect.element(dialog("Command palette")).toBeVisible();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog("Command palette")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(launcher.element());
});

test("a filtered Engine tool opens in the workbench with the selected environment", async () => {
    show();
    await search("Use lean-test");
    await userEvent.keyboard("{Enter}");
    expect(prefs.environment).toBe("lean-test");
    expect(JSON.parse(localStorage.getItem("wb.prefs")).environment).toBe("lean-test");
    await search("vrfyprf");
    await expect.element(page.getByRole("option", { name: /Open verify_proof in the workbench/ })).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{ArrowUp}{Enter}");
    await expect.poll(() => location.pathname).toBe("/app/");
    expect(handoff.request).toEqual({ tool: "verify_proof", body: { environment: "lean-test" } });
});

test("navigation resets the active result when the filter changes and leaves empty searches alone", async () => {
    show();
    await search("");
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(box()).toHaveAttribute("aria-activedescendant", "palette-1");
    await box().fill("no matching item qqq");
    await expect.element(page.getByText("Nothing matches.")).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await expect.element(dialog("Command palette")).toBeVisible();
    await box().fill("Runs");
    await expect.element(box()).toHaveAttribute("aria-activedescendant", "palette-0");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => location.pathname).toBe("/app/runs");
});

test("an account can open tool documentation, turn on symbols and sign out from the palette", async () => {
    auth.session = { user: { id: "reader", email: "reader@example.test" } };
    show("/app/no-such-page");
    await expect.element(button("reader@example.test")).toBeVisible();
    await search("show symbol palette");
    await userEvent.keyboard("{Enter}");
    expect(JSON.parse(localStorage.getItem("wb.prefs")).palette).toBe(true);
    await search("Sign out");
    await userEvent.keyboard("{Enter}");
    expect(signOut).toHaveBeenCalledOnce();
    expect(claimMemberships).toHaveBeenCalledOnce();
    // Look up the link through the same catalog that supplies the workbench.
    await search("Docs: verify_proof");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByTestId("current-route")).toHaveTextContent("doc tools/verify_proof");
    expect(location.pathname).toBe("/app/docs/tools/verify_proof");
});

test("a signed-out reader can resume the page they opened through the palette", async () => {
    show("/app/prove?file=notes#L8");
    await search("Sign in");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => location.pathname).toBe("/app/signin");
    expect(sessionStorage.getItem("wb.returnTo")).toBe("/app/prove?file=notes#L8");
});

test("toast actions run once, and dismiss only removes the selected notice", async () => {
    show();
    const retry = vi.fn();
    toast("Could not load the project", { timeout: 0, action: { label: "Retry", run: retry } });
    toast("Draft saved", { tone: "emerald", timeout: 0 });
    await button("Retry").click();
    expect(retry).toHaveBeenCalledOnce();
    await expect.element(page.getByText("Could not load the project")).not.toBeInTheDocument();
    await expect.element(page.getByText("Draft saved")).toBeVisible();
    await button("Dismiss").click();
    expect(toasts.list).toHaveLength(0);
});

test("source routes wait for a session, and membership claims follow the account", async () => {
    auth.session = undefined;
    show("/app/files/fixture");
    await expect.element(page.getByRole("heading", { name: "Sign in to use Eureka" })).not.toBeInTheDocument();
    expect(page.getByTestId("current-route").query()).toBeNull();
    auth.session = null;
    await expect.element(page.getByRole("heading", { name: "Sign in to use Eureka" })).toBeVisible();
    auth.session = { user: { id: "one", email: "one@example.test" } };
    await expect.element(page.getByTestId("current-route")).toHaveTextContent("file fixture");
    auth.session = { user: { id: "one", email: "updated@example.test" } };
    await expect.element(button("updated@example.test")).toBeVisible();
    expect(claimMemberships).toHaveBeenCalledTimes(1);
    auth.session = { user: { id: "two", email: "two@example.test" } };
    await expect.poll(() => claimMemberships.mock.calls.length).toBe(2);
});

test("page menus open shortcuts and the palette; typing a question mark in a field keeps editing", async () => {
    show();
    const field = document.createElement("textarea");
    document.body.append(field);
    field.focus();
    await userEvent.keyboard("?");
    expect(field.value).toBe("?");
    expect(dialog("Keyboard shortcuts").query()).toBeNull();
    await button("Pages").click();
    await page.getByRole("menuitem", { name: /Keyboard shortcuts/ }).click();
    await expect.element(dialog("Keyboard shortcuts")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await button("Pages").click();
    await page.getByRole("menuitem", { name: /Jump to/ }).click();
    await expect.element(box()).toBeVisible();
    await box().fill("Prove with Eureka");
    await page.getByRole("option").getByRole("button").click();
    expect(location.pathname).toBe("/app/prove");
});

test("an account menu shows its settings links and exposes sign out", async () => {
    auth.session = { user: { id: "owner", email: "owner@example.test" } };
    show("/app/no-such-route");
    await button("owner@example.test").click();
    const menu = page.getByRole("menu", { name: "Account" });
    await expect.element(menu.getByRole("menuitem", { name: "API keys" })).toHaveAttribute("href", "/app/api");
    await expect.element(menu.getByRole("menuitem", { name: "Your theorems" })).toHaveAttribute("href", "/app/prove");
    await menu.getByRole("menuitem", { name: "Sign out" }).click();
    expect(signOut).toHaveBeenCalledOnce();
});

test("the shell loads public catalog routes and gates each signed-out project and run route", async () => {
    show("/app/docs");
    await expect.element(page.getByTestId("current-route")).toHaveTextContent("docs");
    for (const [path, title] of [
        ["/app/environments", "Environments"], ["/app/prove/fixture", "Job"], ["/app/runs/fixture", "Run"],
        ["/app/proofs", "Proofs"], ["/app/files", "Files"], ["/app/api", "API"], ["/app/projects", "Projects"],
        ["/app/projects/private-id", "Project"], ["/app/p/public-id", "Project"],
    ]) {
        history.pushState(null, "", path);
        window.dispatchEvent(new PopStateEvent("popstate"));
        await expect.poll(() => document.title).toBe(title + " · by eureka");
        if (title === "Environments") {
            await expect.element(page.getByTestId("current-route")).toHaveTextContent("environments");
        } else {
            await expect.element(page.getByRole("heading", { name: "Sign in to use Eureka" })).toBeVisible();
        }
    }
});

test("a route chunk failure can be left through the page menu", async () => {
    show("/app/status");
    await expect.element(page.getByRole("alert").getByRole("heading", { name: "This page could not load" })).toBeVisible();
    await expect.element(button("Reload")).toBeVisible();
    await button("Pages").click();
    await page.getByRole("menuitem", { name: "Docs", exact: true }).click();
    await expect.element(page.getByTestId("current-route")).toHaveTextContent("docs");
    expect(page.getByRole("alert").query()).toBeNull();
});

test("arrows wrap across page menu items and Escape restores the trigger", async () => {
    show("/app/docs");
    const pages = button("Pages");
    await pages.click();
    const items = page.getByRole("menu", { name: "Pages" }).getByRole("menuitem");
    await expect.poll(() => document.activeElement).toBe(items.first().element());
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(items.last().element());
    await userEvent.keyboard("{ArrowDown}{Escape}");
    expect(document.activeElement).toBe(pages.element());
    expect(page.getByRole("menu").query()).toBeNull();
});

test("an expired sign-in callback displays the provider's message and clears the fragment", async () => {
    show("/app/signin#tapis_error=Expired%20link");
    await expect.element(page.getByRole("alert")).toHaveTextContent("Expired link");
    expect(location.hash).toBe("");
    await expect.element(page.getByRole("link", { name: "Sign in with TACC" })).toHaveAttribute("href", "/auth/tapis/login");
});
