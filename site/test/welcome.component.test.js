import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import Welcome from "../src/app/components/Welcome.svelte";
import { createProject } from "../src/app/data/projects.js";
import { addSource, ask, repoCommit } from "../src/app/data/repo.js";
import { toast } from "../src/app/lib/stores.svelte.js";
import { href } from "../src/app/lib/router.js";

vi.mock(import("../src/app/data/projects.js"), () => ({ createProject: vi.fn() }));
vi.mock(import("../src/app/data/repo.js"), () => ({ addSource: vi.fn(), ask: vi.fn(), repoCommit: vi.fn() }));
vi.mock(import("../src/app/lib/stores.svelte.js"), () => ({ toast: vi.fn() }));

const first = "first-project";
const button = name => page.getByRole("button", { name });
const prompt = () => page.getByRole("textbox", { name: "What to formalize" });
const paper = () => page.getByRole("textbox", { name: /arXiv/ });
const draft = () => button("Draft my first project");
const onclose = vi.fn();
let panel, listener, destinations;
beforeEach(() => {
    vi.resetAllMocks();
    createProject.mockResolvedValue({ id: first });
    destinations = [];
    // Observe the browser's actual navigation destination without leaving the test frame.
    listener = event => {
        event.preventDefault();
        destinations.push(new URL(event.destination.url));
    };
    window.navigation.addEventListener("navigate", listener);
    panel = mount(Welcome, { target: document.body, props: { onclose } });
});
afterEach(async () => {
    window.navigation.removeEventListener("navigate", listener);
    await unmount(panel);
});
async function expectProjectOpen() {
    await expect.poll(() => destinations.map(url => url.pathname + url.search)).toEqual([
        href("workbench") + "?project=" + first + "&eureka=1",
    ]);
}

test("validate the first draft and let a reader skip to the editor", async () => {
    await draft().click();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("Say what"), { tone: "amber" });
    await paper().fill("not a paper");
    await draft().click();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("arXiv identifier"), { tone: "amber" });
    await button("Just show me the editor").click();
    expect(onclose).toHaveBeenCalledOnce();
    expect(createProject).not.toHaveBeenCalled();
    expect(destinations).toEqual([]);
});

test("a suggested topic drafts a named project before opening it", async () => {
    const idea = "State and prove that the sum of the first n odd numbers is n².";
    await button(idea).click();
    await expect.element(prompt()).toHaveValue(idea);
    let finish;
    ask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await draft().click();
    await expect.element(button("Handing it to Eureka…")).toBeDisabled();
    expect(createProject).toHaveBeenCalledWith({ name: "State and prove that the" });
    expect(ask).toHaveBeenCalledWith(first, { workflow: "draft", prompt: idea,
        scope: { kind: "project", path: "Main.lean", source: null } });
    expect(addSource).not.toHaveBeenCalled();
    expect(destinations).toEqual([]);
    finish();
    await expectProjectOpen();
});

test("a paper URL supplies the source path and default formalization request", async () => {
    addSource.mockResolvedValue({ path: "sources/paper.tex" });
    await paper().fill("https://arxiv.org/abs/2401.01234");
    await draft().click();
    await expectProjectOpen();
    expect(createProject).toHaveBeenCalledWith({ name: "arXiv 2401.01234" });
    expect(addSource).toHaveBeenCalledWith(first, { arxiv: "2401.01234" });
    expect(ask).toHaveBeenCalledWith(first, { workflow: "autoformalize",
        prompt: "Formalize the main definitions and the main results of the paper, in order.",
        scope: { kind: "project", path: "Main.lean", source: { path: "sources/paper.tex", quote: "" } } });
});

test("the starter example commits both Lean modules and the notes before opening", async () => {
    await button(/Try a small example/).click();
    await expectProjectOpen();
    expect(createProject).toHaveBeenCalledWith({ name: "Doubling (example)" });
    expect(repoCommit).toHaveBeenCalledWith(first, [
        { path: "Main.lean", delete: true },
        { path: "Demo/Basic.lean", content: expect.stringContaining("theorem double_add") },
        { path: "Demo/Main.lean", content: expect.stringContaining("import Demo.Basic") },
        { path: "sources/notes.tex", content: expect.stringContaining("Doubling") },
    ], { message: "Start the example", base: null });
    expect(ask).not.toHaveBeenCalled();
});

test("an empty project opens without drafting or committing example files", async () => {
    await button(/I already have Lean/).click();
    await expectProjectOpen();
    expect(createProject).toHaveBeenCalledWith({ name: "My project" });
    expect(ask).not.toHaveBeenCalled();
    expect(repoCommit).not.toHaveBeenCalled();
});

test.each(["paper import", "example commit", "empty project"])("%s failure unlocks the form and keeps the reader here", async step => {
    const error = new Error(step + " unavailable");
    if (step === "paper import") {
        addSource.mockRejectedValueOnce(error);
        await paper().fill("2401.01234");
        await draft().click();
        await expect.element(paper()).toHaveValue("2401.01234");
    } else if (step === "example commit") {
        repoCommit.mockRejectedValueOnce(error);
        await button(/Try a small example/).click();
    } else {
        createProject.mockRejectedValueOnce(error);
        await button(/I already have Lean/).click();
    }
    await expect.element(draft()).toBeEnabled();
    expect(toast).toHaveBeenCalledWith(error.message, { tone: "rose" });
    expect(ask).not.toHaveBeenCalled();
    expect(destinations).toEqual([]);
});
