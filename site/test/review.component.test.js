import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mount, unmount } from "svelte";
import Review from "../src/app/components/Review.svelte";
import { resolveRequest, suggestionOf } from "../src/app/data/repo.js";

vi.mock(import("../src/app/data/repo.js"), () => ({ suggestionOf: vi.fn(), resolveRequest: vi.fn() }));
const project = { id: "project" };
const request = { id: "request", workflow: "autoprove", verified: true, result_commit: "candidate" };
const file = { path: "Main.lean", before: "theorem n : True := sorry", after: "theorem n : True := trivial" };
let review, ondone;
function open(props = {}) {
    review = mount(Review, { target: document.body, props: { project, request, ondone, ...props } });
}
beforeEach(() => {
    vi.resetAllMocks(); ondone = vi.fn();
    suggestionOf.mockResolvedValue({ head: "seen", files: [file] });
    resolveRequest.mockResolvedValue({ status: "accepted", head: "published" });
});
afterEach(async () => {
    if (review) await unmount(review);
    review = null;
    document.body.replaceChildren();
});

test("after a concurrent edit the reviewer can reload and accept exactly what is now shown", async () => {
    resolveRequest.mockRejectedValueOnce(Object.assign(new Error("Main.lean changed since you opened it"), { status: 409 }));
    open();
    await page.getByRole("button", { name: "Accept all" }).click();
    expect(resolveRequest).toHaveBeenCalledWith("project", "request", "accept",
        { base: "seen", files: { "Main.lean": file.after }, whole: true });
    await expect.element(page.getByRole("alert")).toHaveTextContent("Main.lean changed since you opened it");
    expect(ondone).not.toHaveBeenCalled();
    suggestionOf.mockResolvedValue({ head: "later", files: [{ ...file, before: "theorem n : True := by decide", moved: true }] });
    await page.getByRole("button", { name: "Reload review" }).click();
    await expect.element(page.getByText(/You have edited Main.lean/)).toBeVisible();
    await page.getByRole("button", { name: "Accept all" }).click();
    expect(resolveRequest).toHaveBeenLastCalledWith("project", "request", "accept",
        { base: "later", files: { "Main.lean": file.after }, whole: true });
    expect(ondone).toHaveBeenCalledWith("accepted", { status: "accepted", head: "published" },
        [{ ...file, before: "theorem n : True := by decide" }]);
});

test("keeping an intact deletion removes the file and preserves decisions while switching files", async () => {
    suggestionOf.mockResolvedValue({ head: "seen", files: [
        { path: "Old.lean", before: "old text", after: null }, file,
        { path: "scan.png", binary: true, before: null, after: null },
    ] });
    open();
    await expect.element(page.getByText("2 files changed")).toBeVisible();
    await expect.element(page.getByText("old text", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /Main\.lean/ }).click();
    await expect.element(page.getByText("Main.lean", { exact: true }).last()).toBeVisible();
    await page.getByRole("button", { name: /Old\.lean/ }).click();
    await page.getByRole("button", { name: "Keep what I left" }).click();
    expect(resolveRequest).toHaveBeenLastCalledWith("project", "request", "accept",
        { base: "seen", files: { "Old.lean": null, "Main.lean": file.after }, whole: true });
});

test("a read-only version displays its files, exposes statement changes only during an editable review, and closes", async () => {
    const onclose = vi.fn();
    open({ files: [file], title: "Saved version", readonly: true, onclose });
    await expect.element(page.getByText("Saved version")).toBeVisible();
    await expect.element(page.getByText("1 file changed")).toBeVisible();
    expect(page.getByRole("button", { name: "Accept all" }).elements()).toHaveLength(0);
    await page.getByRole("button", { name: "Close" }).click();
    expect(onclose).toHaveBeenCalledOnce();
    expect(suggestionOf).not.toHaveBeenCalled();
});

test("loading failures can be retried and an empty result has no review actions", async () => {
    suggestionOf.mockRejectedValueOnce(new Error("project unavailable")).mockResolvedValueOnce({ head: "seen", files: [] });
    open();
    await expect.element(page.getByRole("alert")).toHaveTextContent("project unavailable");
    await page.getByRole("button", { name: "Reload review" }).click();
    await expect.element(page.getByText(/left the project's files as they are/)).toBeVisible();
    expect(resolveRequest).not.toHaveBeenCalled();
});

test("turning down a suggestion and keeping an unchanged result both record rejection", async () => {
    suggestionOf.mockResolvedValue({ head: "seen", files: [{ ...file, after: file.before }] });
    open();
    await page.getByRole("button", { name: "Keep what I left" }).click();
    expect(resolveRequest).toHaveBeenCalledWith("project", "request", "reject");
    await page.getByRole("button", { name: "Turn down" }).click();
    expect(ondone.mock.calls).toEqual([["rejected"], ["rejected"]]);
});

test("the reviewer sees a changed theorem statement and can retry when a decision fails to save", async () => {
    suggestionOf.mockResolvedValue({ head: "seen", files: [{ ...file,
        before: "theorem claim : True := by trivial", after: "theorem claim : False := by sorry" }] });
    resolveRequest.mockRejectedValueOnce(new Error("write unavailable")).mockRejectedValueOnce(new Error("offline"));
    open();
    await expect.element(page.getByText("A statement changed:", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Accept all" }).click();
    await page.getByRole("button", { name: "Turn down" }).click();
    expect(ondone).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Turn down" }).click();
    expect(ondone).toHaveBeenCalledOnce();
});

test("rejecting the addition of a new file keeps it absent when the reviewer keeps the other change", async () => {
    suggestionOf.mockResolvedValue({ head: "seen", files: [
        { path: "New.lean", before: null, after: "theorem added : True := trivial" }, file,
    ] });
    open();
    await page.getByRole("button", { name: "Reject", exact: true }).click();
    await page.getByRole("button", { name: /Main\.lean/ }).click();
    await page.getByRole("button", { name: /New\.lean/ }).click();
    await page.getByRole("button", { name: "Keep what I left" }).click();
    expect(resolveRequest).toHaveBeenCalledWith("project", "request", "accept",
        { base: "seen", files: { "Main.lean": file.after }, whole: false });
    expect(ondone.mock.lastCall[2]).toEqual([file]);
});

test("a keyboard reviewer can accept one change, reject another and save the mixed result", async () => {
    const middle = "\n\n-- These declarations are independent.\n\n";
    const first = "def first := 1", second = "def second := 2";
    const before = first + middle + second;
    const after = "def first := 10" + middle + "def second := 20";
    suggestionOf.mockResolvedValue({ head: "seen", files: [{ path: file.path, before, after }] });
    open();
    const accept = page.getByRole("button", { name: "Accept", exact: true });
    const reject = page.getByRole("button", { name: "Reject", exact: true });
    await expect.poll(() => accept.elements().length).toBe(2);
    accept.first().element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => accept.elements().length).toBe(1);
    reject.element().focus();
    await userEvent.keyboard(" ");
    await expect.poll(() => reject.elements().length).toBe(0);
    await page.getByRole("button", { name: "Keep what I left" }).click();
    const kept = "def first := 10" + middle + second;
    expect(resolveRequest).toHaveBeenCalledWith("project", "request", "accept",
        { base: "seen", files: { [file.path]: kept }, whole: false });
});
