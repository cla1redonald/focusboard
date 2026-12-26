import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";

type Status = { state: string; unsaved: boolean };
const store = vi.hoisted(() => ({
  status: { state: "off", unsaved: false } as { state: string; unsaved: boolean },
  listeners: new Set<() => void>(),
  retry: vi.fn(),
}));

vi.mock("../app/sync", () => ({
  getSyncStatus: () => store.status,
  subscribeSyncStatus: (listener: () => void) => {
    store.listeners.add(listener);
    return () => store.listeners.delete(listener);
  },
  retrySaveNow: store.retry,
}));

import { SyncStatus } from "./SyncStatus";

const set = (status: Status) =>
  act(() => {
    store.status = status;
    for (const listener of store.listeners) listener();
  });

describe("SyncStatus", () => {
  beforeEach(() => {
    store.status = { state: "off", unsaved: false };
    store.retry.mockClear();
  });

  it("shows nothing when there is nothing to sync", () => {
    render(<SyncStatus />);
    expect(screen.queryByTestId("sync-status")).toBeNull();
  });

  it("follows the status as it changes: saving, then saved", () => {
    render(<SyncStatus />);
    set({ state: "saving", unsaved: true });
    expect(screen.getByTestId("sync-status").textContent).toBe("Saving…");
    set({ state: "saved", unsaved: false });
    expect(screen.getByTestId("sync-status").textContent).toBe("Saved");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says in words that changes are not being saved, and stops saying it when they are", () => {
    render(<SyncStatus />);
    set({ state: "connecting", unsaved: false });
    expect(screen.getByRole("status").textContent).toMatch(/not saved until it has loaded/);
    set({ state: "unavailable", unsaved: true });
    expect(screen.getByRole("status").textContent).toMatch(/changes are not being saved/);
    set({ state: "offline", unsaved: true });
    expect(screen.getByRole("status").textContent).toMatch(/will be saved when you are back online/);
    set({ state: "saved", unsaved: false });
    expect(screen.getByRole("status").textContent).toBe("Saved");
  });

  it("a screen reader hears the notices, and Saved once when one is over, but not every save", () => {
    render(<SyncStatus />);
    const heard = screen.getByRole("status");
    expect(heard).toHaveAttribute("aria-live", "polite");
    set({ state: "saving", unsaved: true });
    set({ state: "saved", unsaved: false });
    expect(heard.textContent).toBe("");
    set({ state: "failed", unsaved: true });
    expect(heard.textContent).toBe("Could not save. Trying again.");
    set({ state: "saving", unsaved: true });
    expect(heard.textContent).toBe("Could not save. Trying again.");
    set({ state: "saved", unsaved: false });
    expect(heard.textContent).toBe("Saved");
    set({ state: "saving", unsaved: true });
    expect(heard.textContent).toBe("Saved");
  });

  it("offline with unsaved changes, asks for the tab to be kept open", () => {
    render(<SyncStatus />);
    set({ state: "offline", unsaved: true });
    expect(screen.getByTestId("sync-status").textContent).toMatch(/keep this tab open/i);
  });

  it("offers a retry when saving keeps failing, and only then", () => {
    render(<SyncStatus />);
    set({ state: "failed", unsaved: true });
    expect(screen.getByRole("status").textContent).toMatch(/Could not save/);
    fireEvent.click(screen.getByRole("button", { name: "Retry now" }));
    expect(store.retry).toHaveBeenCalledTimes(1);
    set({ state: "offline", unsaved: false });
    expect(screen.queryByRole("button")).toBeNull();
  });
});
