import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount, tick } from "svelte";
import { writable, fromStore } from "svelte/store";
import SourcePane from "../src/app/components/SourcePane.svelte";
import { addSource, listLinks, removeLink } from "../src/app/data/repo.js";
import { toast } from "../src/app/lib/stores.svelte.js";

vi.mock(import("../src/app/data/repo.js"), () => ({ addSource: vi.fn(), listLinks: vi.fn(), removeLink: vi.fn() }));
vi.mock(import("../src/app/lib/stores.svelte.js"), async original => ({ ...await original(), toast: vi.fn() }));

const paper = { path: "sources/paper.tex", content: "\\section{Heading}\nBody only.\n\n\\begin{lem}[Bound]$x$ is small.\\end{lem}" };
const notes = { path: "sources/notes.md", content: "# Other\n\nOther text" };
const button = name => page.getByRole("button", { name, exact: true });
let component, model, onformalize, onjump, onadded;
async function show(overrides = {}) {
    model = writable({ project: { id: "p" }, sources: [paper, notes], head: "first", ...overrides });
    const props = fromStore(model);
    component = mount(SourcePane, { target: document.body, props: {
        get project() { return props.current.project; }, get sources() { return props.current.sources; },
        get head() { return props.current.head; }, canWrite: overrides.canWrite ?? true,
        files: [{ path: "A.lean", content: "theorem closed : True := by trivial\n\ntheorem unfinished : True := by sorry" }],
        onformalize, onjump, onadded,
    } });
    await tick();
}
function select(first, last = first) {
    const selection = window.getSelection();
    selection.setBaseAndExtent(first, 0, last, last.childNodes.length);
    first.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
}
const passage = () => document.querySelector(".tex [data-start]");
beforeEach(() => {
    vi.resetAllMocks(); listLinks.mockResolvedValue([]); onformalize = vi.fn(); onjump = vi.fn(); onadded = vi.fn();
});
afterEach(async () => {
    window.getSelection()?.removeAllRanges();
    if (component) await unmount(component);
    component = null; document.body.replaceChildren();
});

test("heading, backward selection and theorem button hand off the exact source ranges", async () => {
    await show();
    const [heading, body, lemma] = document.querySelectorAll(".tex [data-start]");
    select(heading);
    await button("Formalize this passage").click();
    const [first, point] = onformalize.mock.calls[0];
    expect(first).toEqual({ path: paper.path, label: "", quote: "\\section{Heading}", start: 0, end: 17 });
    expect(point.x).toEqual(expect.any(Number));
    select(lemma, body);
    await button("Formalize this passage").click();
    const [range] = onformalize.mock.calls[1];
    expect(range).toEqual({ path: paper.path, label: "Lemma (Bound)", start: paper.content.indexOf("Body"), end: paper.content.length, quote: paper.content.slice(paper.content.indexOf("Body")) });
    await button("Formalize this").click();
    const [statement, anchor] = onformalize.mock.calls[2];
    expect(statement.quote).toBe(paper.content.slice(statement.start, statement.end));
    expect(statement.quote).toBe("\\begin{lem}[Bound]$x$ is small.\\end{lem}");
    expect(anchor).toBeNull();
});

test.each(["source", "revision", "project"])("a different %s retires a pending selection", async change => {
    await show(); select(passage()); await tick();
    expect(button("Formalize this passage").query()).toBeTruthy();
    if (change === "source") await button("notes.md").click();
    else if (change === "revision") model.update(value => ({ ...value, head: "second", sources: [{ ...paper, content: paper.content + " edited" }] }));
    else model.update(value => ({ ...value, project: { id: "other" } }));
    await tick();
    expect(button("Formalize this passage").query()).toBeNull();
    expect(onformalize).not.toHaveBeenCalled();
});

test("link responses from an earlier project cannot replace the displayed project", async () => {
    const pending = Promise.withResolvers();
    const link = { id: "current", source_path: paper.path, start_offset: paper.content.indexOf("\\begin"), end_offset: paper.content.length, decl: "closed" };
    listLinks.mockReturnValueOnce(pending.promise).mockResolvedValueOnce([link]);
    await show(); model.update(value => ({ ...value, project: { id: "other" } }));
    await expect.element(button("closed")).toBeVisible();
    pending.resolve([{ ...link, id: "old", decl: "obsolete" }]);
    await tick(); await tick();
    expect(button("obsolete").query()).toBeNull();
    await button("closed").click();
    expect(onjump).toHaveBeenCalledWith(link);
    removeLink.mockRejectedValueOnce(new Error("save failed")).mockResolvedValueOnce();
    await button("unlink").click(); expect(toast).toHaveBeenCalledWith("save failed", { tone: "rose" });
    await button("unlink").click(); await tick(); expect(button("closed").query()).toBeNull();
});

test("readers can see linked declaration states and gain no editing controls", async () => {
    const declarations = ["closed", "unfinished", "absent"];
    listLinks.mockResolvedValue(declarations.map(decl => ({ id: decl, source_path: paper.path, start_offset: paper.content.indexOf("\\begin"), end_offset: paper.content.length, decl })));
    await show({ canWrite: false });
    for (const status of ["proved", "stated, sorry", "not in the project"]) await expect.element(page.getByText(status, { exact: true })).toBeVisible();
    expect(button("unlink").query()).toBeNull();
    select(passage()); await tick(); expect(button("Formalize this passage").query()).toBeNull();
});

test("a reader can correct an arXiv identifier and retry a failed source upload", async () => {
    await show({ sources: [] });
    await button("+ arXiv paper").click();
    const id = page.getByRole("textbox", { name: "arXiv identifier" });
    await id.fill("invalid"); await button("Add to the project").click(); expect(addSource).not.toHaveBeenCalled();
    addSource.mockRejectedValueOnce(new Error("paper unavailable")).mockResolvedValueOnce({ path: paper.path });
    await id.fill("https://arxiv.org/abs/2401.01234"); await button("Add to the project").click();
    await expect.element(id).toHaveValue("https://arxiv.org/abs/2401.01234"); await button("Add to the project").click();
    expect(addSource).toHaveBeenCalledWith("p", { arxiv: "2401.01234" });
    expect(onadded).toHaveBeenCalledWith({ path: paper.path });
    await button("+ notes").click(); await page.getByRole("textbox", { name: "Name" }).fill("");
    await page.getByRole("textbox", { name: "Text" }).fill("new theorem");
    await button("Add to the project").click();
    expect(addSource).toHaveBeenCalledWith("p", { name: "notes.md", text: "new theorem" });
});

test("an uploaded source can be reviewed, cancelled and submitted again", async () => {
    await show({ sources: [] });
    const input = document.querySelector('input[type="file"]');
    const upload = (file) => {
        const transfer = new DataTransfer();
        if (file) transfer.items.add(file);
        input.files = transfer.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    upload();
    upload(new File(["not a text file"], "paper.PDF"));
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("arXiv"), expect.objectContaining({ tone: "amber" }));
    const file = new File(["A proposed lemma."], "draft.tex", { type: "text/plain" });
    upload(file);
    await expect.element(page.getByRole("textbox", { name: "Text" })).toHaveValue("A proposed lemma.");
    await button("Cancel").click(); expect(addSource).not.toHaveBeenCalled();
    addSource.mockResolvedValue({ path: "sources/draft.tex" });
    upload(file);
    await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveValue("draft.tex");
    await button("Add to the project").click();
    expect(addSource).toHaveBeenCalledWith("p", { name: "draft.tex", text: "A proposed lemma." });
});
