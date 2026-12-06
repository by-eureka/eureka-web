import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { mount, unmount } from "svelte";
import Files from "../src/app/routes/Files.svelte";
import { auth, prefs, toast } from "../src/app/lib/stores.svelte.js";
import { copyText } from "../src/app/lib/format.js";
import { navigate } from "../src/app/lib/router.js";
import * as files from "../src/app/data/files.js";

vi.mock(import("../src/app/data/files.js"), () => ({
    listFiles: vi.fn(), saveFile: vi.fn(), createFile: vi.fn(), forkFile: vi.fn(), deleteFile: vi.fn(),
}));
vi.mock(import("../src/app/lib/stores.svelte.js"), async original => ({ ...await original(), toast: vi.fn() }));
vi.mock(import("../src/app/lib/router.js"), async original => ({ ...await original(), navigate: vi.fn() }));
vi.mock(import("../src/app/lib/format.js"), async original => ({ ...await original(), copyText: vi.fn() }));

const own = { id: "alpha", user_id: "owner", name: "Alpha.lean", content: "theorem first", is_public: false,
    updated_at: "2026-01-01T00:00:00Z", environment: "core" };
const button = name => page.getByRole("button", { name, exact: true });
const show = () => { component = mount(Files, { target: document.body }); };
let component;

beforeEach(() => {
    vi.resetAllMocks();
    auth.session = { user: { id: "owner" } };
    prefs.environment = "core";
    files.listFiles.mockResolvedValue([own, { ...own, id: "beta", user_id: "reader", name: "Shared.lean", is_public: true }]);
});
afterEach(async () => {
    if (component) await unmount(component);
    component = null;
    document.body.replaceChildren();
    vi.restoreAllMocks();
});

test("sign-in loads personal files, and search finds proof text as well as names", async () => {
    auth.session = undefined;
    show();
    expect(files.listFiles).not.toHaveBeenCalled();
    auth.session = null;
    await expect.element(page.getByText("Files belong to an account")).toBeVisible();
    auth.session = { user: { id: "owner" } };
    const file = page.getByRole("link", { name: own.name });
    await expect.element(file).toHaveAttribute("href", "/app/files/alpha");
    await expect.element(page.getByText("Shared.lean")).not.toBeInTheDocument();
    const search = page.getByRole("searchbox", { name: "Search files" });
    await search.fill("absent");
    await expect.element(page.getByText(/No file matches/)).toBeVisible();
    for (const term of ["FIRST", "alpha"]) {
        await search.fill(term);
        await expect.element(file).toBeVisible();
    }
    await page.getByRole("cell", { name: "core", exact: true }).click();
    expect(navigate).toHaveBeenCalledWith("/app/files/alpha");
});

test("sharing reflects the confirmed file visibility and offers a copyable link until revoked", async () => {
    show();
    await expect.element(button("Copy link")).not.toBeInTheDocument();
    files.saveFile.mockRejectedValueOnce(new Error("could not share")).mockResolvedValueOnce({ is_public: true }).mockResolvedValueOnce({ is_public: false });
    await button("private").click();
    expect(toast).toHaveBeenCalledWith("could not share", { tone: "rose" });
    await button("private").click();
    await expect.element(button("public")).toBeVisible();
    expect(files.saveFile).toHaveBeenCalledWith(own.id, { is_public: true }, own.content);
    expect(toast).toHaveBeenCalledWith("Signed-in TACC users can read this file", expect.anything());
    for (const copied of [false, true]) {
        copyText.mockResolvedValueOnce(copied);
        await button("Copy link").click();
        expect(copyText).toHaveBeenCalledWith(location.origin + "/app/files/alpha");
        expect(toast).toHaveBeenCalledWith(copied ? "Link copied" : "Could not copy", expect.anything());
    }
    await button("public").click();
    await expect.element(button("private")).toBeVisible();
    await expect.element(button("Copy link")).not.toBeInTheDocument();
});

test("a blank personal file can be created after a failed save", async () => {
    files.listFiles.mockResolvedValue([]);
    show();
    await expect.element(page.getByText("No saved files yet")).toBeVisible();
    await button("New file").last().click();
    await button("Cancel").click();
    await button("New file").first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    await button("New file").first().click();
    const name = page.getByRole("textbox", { name: "Name", exact: true });
    await name.fill("   ");
    await button("Create and open").click();
    expect(files.createFile).not.toHaveBeenCalled();
    await name.fill("  Beta.lean  ");
    files.createFile.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ id: "new" });
    await button("Create and open").click();
    expect(toast).toHaveBeenCalledWith("offline", { tone: "rose" });
    await button("Create and open").click();
    expect(files.createFile).toHaveBeenCalledWith({ name: "Beta.lean", content: "import Mathlib\n\n", environment: "core" });
    expect(navigate).toHaveBeenCalledWith("/app/files/new");
});

test("duplicates reload the list, and cancelling a deletion keeps the file", async () => {
    show();
    files.forkFile.mockRejectedValueOnce(new Error("copy failed")).mockResolvedValueOnce({});
    await button("Duplicate").click();
    expect(toast).toHaveBeenCalledWith("copy failed", { tone: "rose" });
    await button("Duplicate").click();
    expect(files.forkFile).toHaveBeenCalledWith(own);
    expect(files.listFiles).toHaveBeenCalledTimes(2);
    vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    await button("Delete").click();
    expect(files.deleteFile).not.toHaveBeenCalled();
    files.deleteFile.mockRejectedValueOnce(new Error("delete failed")).mockResolvedValueOnce();
    await button("Delete").click();
    expect(toast).toHaveBeenCalledWith("delete failed", { tone: "rose" });
    await button("Delete").click();
    await expect.element(page.getByText("No saved files yet")).toBeVisible();
});

test("a failed account file list shows the service error", async () => {
    files.listFiles.mockRejectedValue("temporarily offline");
    show();
    await expect.element(page.getByRole("alert")).toHaveTextContent("temporarily offline");
});
