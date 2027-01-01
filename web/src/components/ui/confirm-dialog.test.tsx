import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "./confirm-dialog";

function renderDialog(busy = false) {
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  render(
    <ConfirmDialog
      open
      title="Delete Studio?"
      confirmLabel="Delete machine"
      busy={busy}
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      This removes the machine.
    </ConfirmDialog>
  );
  return { onCancel, onConfirm };
}

describe("ConfirmDialog", () => {
  it("starts on Cancel and closes with Escape without confirming", () => {
    const { onCancel, onConfirm } = renderDialog();
    expect(
      screen.getByRole("dialog", { name: "Delete Studio?" })
    ).toHaveAccessibleDescription("This removes the machine.");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("confirms with the named button", () => {
    const { onConfirm } = renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Delete machine" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("cannot be confirmed again while busy", () => {
    renderDialog(true);
    expect(
      screen.getByRole("button", { name: "Delete machine" })
    ).toBeDisabled();
  });

  it("renders block children inside a div container rather than a p tag", () => {
    render(
      <ConfirmDialog
        open
        title="Delete server?"
        confirmLabel="Delete server"
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      >
        <p>First paragraph.</p>
        <ul>
          <li>Detail item</li>
        </ul>
      </ConfirmDialog>
    );
    const dialog = screen.getByRole("dialog", { name: "Delete server?" });
    const descId = dialog.getAttribute("aria-describedby");
    expect(descId).toBeTruthy();
    const container = document.getElementById(descId!);
    expect(container?.tagName).toBe("DIV");
    expect(container?.querySelector("p")?.textContent).toBe("First paragraph.");
    expect(container?.querySelector("ul li")?.textContent).toBe("Detail item");
  });
});
