import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { flushSync, mount, unmount } from "svelte";
import Landing from "../src/App.svelte";
import { match } from "../src/app/lib/router.js";

let landing;
function open(reducedMotion) {
    vi.stubGlobal("matchMedia", query => ({ matches: reducedMotion && query === "(prefers-reduced-motion: reduce)" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    landing = mount(Landing, { target: document.body });
    flushSync();
}

afterEach(async () => {
    if (landing) await unmount(landing);
    landing = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});

test("the public page gives each available product a working app route and each in-page link a destination", () => {
    open(true);
    const nav = page.getByRole("navigation", { name: "Main" });
    const destinations = {
        Workbench: "workbench", Prove: "prove", Projects: "projects", Docs: "docs", Status: "status", "Sign in": "signin",
    };
    for (const [label, route] of Object.entries(destinations)) {
        expect(match(nav.getByRole("link", { name: label, exact: true }).element().pathname).name).toBe(route);
    }
    const cards = page.getByRole("region", { name: /Proofs have always been open/ }).getByRole("listitem");
    expect(cards.filter({ hasText: "In progress" }).getByRole("link").elements()).toHaveLength(0);
    expect(cards.filter({ hasText: "Available now" }).getByRole("link").elements().map(link => match(link.pathname).name))
        .toEqual(["prove", "workbench", "projects"]);
    for (const label of ["Skip to content", "What we're building"]) {
        const fragment = page.getByRole("link", { name: label }).element().hash;
        expect(document.getElementById(fragment.slice(1))).toBeInstanceOf(HTMLElement);
    }
});

test("reduced motion leaves the visible theorem and accessible heading unchanged", () => {
    open(true);
    const heading = page.getByRole("heading", { level: 1, name: "Open discovery for mathematics, science and code." });
    const initial = document.querySelector("figure code").textContent;
    expect(initial).toContain("what_you_discover_next");
    vi.advanceTimersByTime(30000);
    flushSync();
    expect(document.querySelector("figure code").textContent).toBe(initial);
    expect(heading.element().querySelector(".opacity-100").textContent).toBe("mathematics.");
    expect(vi.getTimerCount()).toBe(0);
});

test("animated examples rotate while the accessible heading stays stable and stop on unmount", async () => {
    open(false);
    const code = document.querySelector("figure code");
    const heading = page.getByRole("heading", { level: 1, name: "Open discovery for mathematics, science and code." });
    for (let step = 0; step < 100 && !code.textContent.includes("your_next_idea"); step++) {
        vi.advanceTimersToNextTimer();
        flushSync();
    }
    expect(code.textContent).toContain("your_next_idea");
    expect(heading.element().querySelector(".opacity-100").textContent).toBe("science.");
    await unmount(landing);
    landing = null;
    expect(vi.getTimerCount()).toBe(0);
});
