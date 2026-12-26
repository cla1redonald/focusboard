import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Attachment, Card } from "../app/types";

// Storage is replaced by a fake: uploads resolve one after another, as the
// real ones do, and deletions are recorded.
const deleteFile = vi.fn(async () => true);
const uploadFile = vi.fn(async (file: File): Promise<Attachment> => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  return {
    id: `att-${file.name}`,
    name: file.name,
    size: file.size,
    type: file.type,
    storagePath: `user-1/card-1/att-${file.name}`,
    createdAt: "2026-11-02T10:00:00.000Z",
  };
});

vi.mock("../app/useAttachments", () => ({
  useAttachments: () => ({
    uploadFile,
    deleteFile,
    getSignedUrl: async () => null,
    uploads: [],
    clearUploadStatus: () => {},
    isConfigured: true,
  }),
  isImageType: (type: string) => type.startsWith("image/"),
  formatFileSize: (bytes: number) => `${bytes} B`,
}));

import { CardModal } from "./CardModal";

const stored = (name: string): Attachment => ({
  id: `att-${name}`,
  name,
  size: 3,
  type: "text/plain",
  storagePath: `user-1/card-1/att-${name}`,
  createdAt: "2026-11-01T10:00:00.000Z",
});

const card = (overrides: Partial<Card> = {}): Card => ({
  id: "card-1",
  column: "todo",
  title: "Card with files",
  order: 0,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  ...overrides,
});

const props = () => ({
  open: true,
  userId: "user-1",
  onClose: vi.fn(),
  onSave: vi.fn(),
  onDelete: vi.fn(),
});

const fileInput = () => document.querySelector<HTMLInputElement>('input[type="file"]')!;

describe("CardModal attachments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps every file when several are uploaded at once, and what was typed meanwhile", async () => {
    const user = userEvent.setup();
    const p = props();
    render(<CardModal {...p} card={card({ attachments: [stored("already-there.txt")] })} />);

    fireEvent.change(fileInput(), {
      target: {
        files: [new File(["one"], "first.txt", { type: "text/plain" }), new File(["two"], "second.txt", { type: "text/plain" })],
      },
    });
    // Typed while the uploads are still running.
    await user.type(screen.getByDisplayValue("Card with files"), "!");

    await waitFor(() => expect(screen.getByText("second.txt")).toBeInTheDocument());
    expect(screen.getByText("first.txt")).toBeInTheDocument();
    expect(screen.getByText("already-there.txt")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^save$/i }));
    const saved = p.onSave.mock.calls[0][0] as Card;
    expect(saved.title).toBe("Card with files!");
    expect(saved.attachments?.map((a) => a.name)).toEqual(["already-there.txt", "first.txt", "second.txt"]);
  });

  it("removing an attachment deletes the stored file only when the card is saved", async () => {
    const user = userEvent.setup();
    const p = props();
    render(<CardModal {...p} card={card({ attachments: [stored("keep.txt"), stored("remove.txt")] })} />);

    await user.click(screen.getAllByTitle("Delete")[1]);
    expect(screen.queryByText("remove.txt")).not.toBeInTheDocument();
    // Not yet: the saved card still lists the file.
    expect(deleteFile).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect((p.onSave.mock.calls[0][0] as Card).attachments?.map((a) => a.name)).toEqual(["keep.txt"]);
    expect(deleteFile).toHaveBeenCalledTimes(1);
    expect(deleteFile).toHaveBeenCalledWith("user-1/card-1/att-remove.txt");
  });

  it("a file removed from a card that was then left unsaved is not deleted by saving another card", async () => {
    const user = userEvent.setup();
    const p = props();
    const { rerender } = render(<CardModal {...p} card={card({ attachments: [stored("remove.txt")] })} />);
    await user.click(screen.getByTitle("Delete"));
    rerender(<CardModal {...p} card={card({ id: "card-2", title: "Another card" })} />);
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect(p.onSave).toHaveBeenCalledTimes(1);
    expect(deleteFile).not.toHaveBeenCalled();
  });

  it("a file removed here that the card still lists when it is saved is kept", async () => {
    const user = userEvent.setup();
    const p = props();
    // The same stored file listed twice: one entry is removed, one stays.
    const twice = { ...stored("shared.txt"), id: "second-entry" };
    render(<CardModal {...p} card={card({ attachments: [stored("shared.txt"), twice] })} />);
    await user.click(screen.getAllByTitle("Delete")[0]);
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect((p.onSave.mock.calls[0][0] as Card).attachments).toEqual([twice]);
    expect(deleteFile).not.toHaveBeenCalled();
  });

  it("cancelling after removing an attachment leaves the stored file alone", async () => {
    const user = userEvent.setup();
    const p = props();
    render(<CardModal {...p} card={card({ attachments: [stored("keep.txt")] })} />);

    await user.click(screen.getByTitle("Delete"));
    await user.click(screen.getByRole("button", { name: /cancel/i }));
    expect(p.onClose).toHaveBeenCalled();
    expect(p.onSave).not.toHaveBeenCalled();
    expect(deleteFile).not.toHaveBeenCalled();
  });
});
