import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TokenOneTimeModal } from "@/features/clients/TokenOneTimeModal";
import { AuditDetailDrawer } from "@/features/logs/AuditDetailDrawer";
import { useDialogFocus } from "./useDialogFocus";

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open modal
      </button>
      {open && <InnerDialog onClose={() => setOpen(false)} />}
    </div>
  );
}

function InnerDialog({ onClose }: { onClose: () => void }) {
  const ref = useDialogFocus({ open: true, onClose });
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label="Sample dialog">
      <button type="button">First</button>
      <button type="button">Last</button>
    </div>
  );
}

function NestedHarness() {
  const [outerOpen, setOuterOpen] = useState(true);
  const [innerOpen, setInnerOpen] = useState(true);
  return (
    <div>
      {outerOpen && (
        <NamedDialog label="Outer dialog" onClose={() => setOuterOpen(false)}>
          {innerOpen && (
            <NamedDialog label="Inner dialog" onClose={() => setInnerOpen(false)}>
              <button type="button">Inner action</button>
            </NamedDialog>
          )}
        </NamedDialog>
      )}
    </div>
  );
}

function NamedDialog({
  label,
  onClose,
  children,
}: {
  label: string;
  onClose: () => void;
  children?: React.ReactNode;
}) {
  const ref = useDialogFocus({ open: true, onClose });
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label={label}>
      <button type="button">{label} close</button>
      {children}
    </div>
  );
}

describe("useDialogFocus & accessible modals/drawers", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("moves initial focus inside dialog, traps Tab both ways, closes on Escape, and restores focus", () => {
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Open modal" });
    trigger.focus();
    fireEvent.click(trigger);

    const first = screen.getByRole("button", { name: "First" });
    const last = screen.getByRole("button", { name: "Last" });
    expect(document.activeElement).toBe(first);

    // Shift+Tab from first wraps to last
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    // Tab from last wraps back to first
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    // Escape closes and restores focus to trigger
    fireEvent.keyDown(first, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it("only dismisses the topmost nested dialog on Escape", () => {
    render(<NestedHarness />);
    expect(screen.getByRole("dialog", { name: "Outer dialog" })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Inner dialog" })).toBeInTheDocument();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Inner dialog" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Outer dialog" })).toBeInTheDocument();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Outer dialog" })).not.toBeInTheDocument();
  });

  it("supports initial focus, Tab containment, Escape dismissal, and focus restore on TokenOneTimeModal", () => {
    function Wrapper() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Trigger token
          </button>
          <TokenOneTimeModal
            payload={
              open
                ? {
                    mode: "create",
                    token: "mfm_test1234_secretvalue",
                    tokenPrefix: "mfm_test1234",
                    label: "Laptop",
                    warning: "Save this now.",
                  }
                : null
            }
            onClose={() => setOpen(false)}
          />
        </div>
      );
    }

    render(<Wrapper />);
    const trigger = screen.getByRole("button", { name: "Trigger token" });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog");
    expect(dialog.contains(document.activeElement)).toBe(true);

    const closeIcon = screen.getByRole("button", { name: "Close token modal" });
    const doneBtn = screen.getByRole("button", { name: /Done, I saved this token/i });
    expect(document.activeElement).toBe(closeIcon);

    fireEvent.keyDown(closeIcon, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(doneBtn);

    fireEvent.keyDown(doneBtn, { key: "Tab" });
    expect(document.activeElement).toBe(closeIcon);

    fireEvent.keyDown(closeIcon, { key: "Escape" });
    // Uncopied one-time tokens require explicit confirmation before closing
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(
      screen.getByText(/haven't copied this token yet/i)
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Close without copying" })
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it("supports initial focus, Escape dismissal, and focus restore on AuditDetailDrawer", () => {
    function Wrapper() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Inspect row
          </button>
          <AuditDetailDrawer
            entry={
              open
                ? {
                    id: 7,
                    ts: "2026-12-28T00:00:00Z",
                    actor_type: "agent",
                    machine_id: "m-1",
                    machine_display_name: "Laptop",
                    agent_id: "a-1",
                    agent_display_name: "Cursor",
                    token_prefix: "mfm_abcd",
                    client_ip: "127.0.0.1",
                    server_slug: "github",
                    mcp_method: "tools/call",
                    tool_name: "github__echo",
                    redacted_args: '{"ok":true}',
                    status: "ok",
                    error_code: null,
                    duration_ms: 12.3,
                  }
                : null
            }
            onClose={() => setOpen(false)}
          />
        </div>
      );
    }

    render(<Wrapper />);
    const trigger = screen.getByRole("button", { name: "Inspect row" });
    trigger.focus();
    fireEvent.click(trigger);

    const closeBtn = screen.getByRole("button", {
      name: "Close audit detail drawer",
    });
    expect(document.activeElement).toBe(closeBtn);

    fireEvent.keyDown(closeBtn, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });
});
