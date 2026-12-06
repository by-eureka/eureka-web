import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { createRawSnippet, mount, unmount } from "svelte";
import Modal from "../src/app/components/Modal.svelte";

let component;
afterEach(async () => {
    if (component) await unmount(component);
    component = null;
    document.body.replaceChildren();
});

function open(body, footer) {
    const opener = document.createElement("button");
    opener.textContent = "Open proof";
    document.body.append(opener);
    opener.focus();
    const onclose = vi.fn();
    const snippet = html => createRawSnippet(() => ({ render: () => "<div>" + html + "</div>" }));
    component = mount(Modal, { target: document.body, props: {
        title: "Proof details", children: snippet(body), footer: footer && snippet(footer), onclose,
    } });
    return { opener, onclose };
}

test("Tab and Shift+Tab stay inside the proof dialog as its actions become available", async () => {
    const { opener, onclose } = open('<input type="hidden"><button disabled>Verify</button><a href="#history">Run details</a>',
        '<button>Save</button><button hidden>More</button>');
    const link = page.getByRole("link", { name: "Run details" });
    const close = page.getByRole("button", { name: "Close" });
    const save = page.getByRole("button", { name: "Save" });
    await expect.element(link).toHaveFocus();
    await userEvent.keyboard("{Tab}");
    await expect.element(save).toHaveFocus();
    await userEvent.keyboard("{Tab}");
    await expect.element(close).toHaveFocus();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await expect.element(save).toHaveFocus();
    save.element().disabled = true;
    link.element().focus();
    await userEvent.keyboard("{Tab}");
    await expect.element(close).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(onclose).toHaveBeenCalledTimes(1);
    await unmount(component);
    component = null;
    expect(document.activeElement).toBe(opener);
});

test("a read-only dialog focuses Close and only backdrop clicks request dismissal", async () => {
    const { onclose } = open("<p>Recorded proof</p>");
    const close = page.getByRole("button", { name: "Close" });
    await expect.element(close).toHaveFocus();
    await page.getByText("Recorded proof").click();
    expect(onclose).not.toHaveBeenCalled();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await expect.element(close).toHaveFocus();
    page.getByRole("dialog").element().parentElement.click();
    expect(onclose).toHaveBeenCalledTimes(1);
});
