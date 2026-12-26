import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CardModal } from "./CardModal";
import { DEFAULT_TAGS, DEFAULT_TAG_CATEGORIES } from "../app/constants";
import type { Card } from "../app/types";

describe("CardModal", () => {
  const createCard = (overrides: Partial<Card> = {}): Card => ({
    id: "test-card-1",
    column: "todo",
    title: "Test Card Title",
    order: 0,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
    tags: [],
    checklist: [],
    ...overrides,
  });

  const defaultProps = {
    open: true,
    card: createCard(),
    tags: DEFAULT_TAGS,
    tagCategories: DEFAULT_TAG_CATEGORIES,
    onClose: vi.fn(),
    onSave: vi.fn(),
    onDelete: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("rendering", () => {
    it("does not render when open is false", () => {
      render(<CardModal {...defaultProps} open={false} />);

      expect(screen.queryByText("Edit card")).not.toBeInTheDocument();
    });

    it("does not render when card is null", () => {
      render(<CardModal {...defaultProps} card={null} />);

      expect(screen.queryByText("Edit card")).not.toBeInTheDocument();
    });

    it("renders modal with card data when open", () => {
      render(<CardModal {...defaultProps} />);

      expect(screen.getByText("Edit card")).toBeInTheDocument();
      expect(screen.getByDisplayValue("Test Card Title")).toBeInTheDocument();
    });

    it("renders all form fields", () => {
      render(<CardModal {...defaultProps} />);

      expect(screen.getByText(/title/i)).toBeInTheDocument();
      expect(screen.getByText(/icon/i)).toBeInTheDocument();
      expect(screen.getByText(/notes/i)).toBeInTheDocument();
      expect(screen.getByText("Links")).toBeInTheDocument();
      expect(screen.getByText(/due date/i)).toBeInTheDocument();
      expect(screen.getByText(/tags/i)).toBeInTheDocument();
    });

    it("renders emoji picker buttons", () => {
      render(<CardModal {...defaultProps} />);

      expect(screen.getByRole("button", { name: "✨" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "✅" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "🧠" })).toBeInTheDocument();
    });

    it("renders save, cancel, and delete buttons", () => {
      render(<CardModal {...defaultProps} />);

      expect(screen.getByRole("button", { name: /save/i })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /cancel/i })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /delete/i })).toBeInTheDocument();
    });
  });

  describe("card data display", () => {
    it("displays card icon when present", () => {
      const card = createCard({ icon: "🎯" });

      render(<CardModal {...defaultProps} card={card} />);

      expect(screen.getByDisplayValue("🎯")).toBeInTheDocument();
    });

    it("displays card notes when present", () => {
      const card = createCard({ notes: "Some important notes" });

      render(<CardModal {...defaultProps} card={card} />);

      expect(screen.getByDisplayValue("Some important notes")).toBeInTheDocument();
    });

    it("displays card links when present", () => {
      const card = createCard({ links: [{ id: "link-1", url: "https://example.com", label: "Example" }] });

      render(<CardModal {...defaultProps} card={card} />);

      expect(screen.getByDisplayValue("https://example.com")).toBeInTheDocument();
      expect(screen.getByDisplayValue("Example")).toBeInTheDocument();
    });

    it("displays selected tags with visual indication", () => {
      // Use tag IDs that exist in DEFAULT_TAGS
      const card = createCard({ tags: ["high", "bug"] });

      render(<CardModal {...defaultProps} card={card} />);

      // The tag buttons for "High" and "Bug" should be rendered
      // They should have the ring class indicating selection
      // Use exact match to avoid confusion with "Bug Report" tag
      const highTagButton = screen.getByRole("button", { name: /^High$/i });
      const bugTagButton = screen.getByRole("button", { name: /^Bug$/i });

      expect(highTagButton).toBeInTheDocument();
      expect(bugTagButton).toBeInTheDocument();
      // Selected tags have ring-2 class
      expect(highTagButton).toHaveClass("ring-2");
      expect(bugTagButton).toHaveClass("ring-2");
    });

    it("displays blocked reason when present", () => {
      const card = createCard({ blockedReason: "Waiting for API access" });

      render(<CardModal {...defaultProps} card={card} />);

      expect(screen.getByText(/blocked: waiting for api access/i)).toBeInTheDocument();
    });

    it("displays override reason when present", () => {
      const card = createCard({ lastOverrideReason: "Emergency deployment" });

      render(<CardModal {...defaultProps} card={card} />);

      expect(screen.getByText(/override: emergency deployment/i)).toBeInTheDocument();
    });

    it("displays both blocked and override reasons when both present", () => {
      const card = createCard({
        blockedReason: "API down",
        lastOverrideReason: "Critical fix needed",
      });

      render(<CardModal {...defaultProps} card={card} />);

      expect(screen.getByText(/blocked: api down/i)).toBeInTheDocument();
      expect(screen.getByText(/override: critical fix needed/i)).toBeInTheDocument();
    });
  });

  describe("checklist", () => {
    it("renders checklist items", () => {
      const card = createCard({
        checklist: [
          { id: "c1", text: "First item", done: false },
          { id: "c2", text: "Second item", done: true },
        ],
      });

      render(<CardModal {...defaultProps} card={card} />);

      expect(screen.getByDisplayValue("First item")).toBeInTheDocument();
      expect(screen.getByDisplayValue("Second item")).toBeInTheDocument();
    });

    it("shows correct checkbox state for checklist items", () => {
      const card = createCard({
        checklist: [
          { id: "c1", text: "Unchecked", done: false },
          { id: "c2", text: "Checked", done: true },
        ],
      });

      render(<CardModal {...defaultProps} card={card} />);

      const checkboxes = screen.getAllByRole("checkbox");
      expect(checkboxes[0]).not.toBeChecked();
      expect(checkboxes[1]).toBeChecked();
    });

    it("renders add item input with placeholder", () => {
      render(<CardModal {...defaultProps} />);

      expect(screen.getByPlaceholderText(/add item/i)).toBeInTheDocument();
    });
  });

  describe("editing", () => {
    it("updates title on input change", async () => {
      const user = userEvent.setup();

      render(<CardModal {...defaultProps} />);

      const titleInput = screen.getByDisplayValue("Test Card Title");
      await user.clear(titleInput);
      await user.type(titleInput, "New Title");

      expect(screen.getByDisplayValue("New Title")).toBeInTheDocument();
    });

    it("updates notes on textarea change", async () => {
      const user = userEvent.setup();

      render(<CardModal {...defaultProps} />);

      // Find the textarea (not an input)
      const notesTextarea = document.querySelector("textarea") as HTMLTextAreaElement;
      await user.type(notesTextarea, "Added notes");

      expect(screen.getByDisplayValue("Added notes")).toBeInTheDocument();
    });

    it("sets icon when emoji button is clicked", async () => {
      const user = userEvent.setup();

      render(<CardModal {...defaultProps} />);

      await user.click(screen.getByRole("button", { name: "🎯" }));

      expect(screen.getByDisplayValue("🎯")).toBeInTheDocument();
    });

    it("clears icon when clear button is clicked", async () => {
      const user = userEvent.setup();
      const card = createCard({ icon: "🎯" });

      render(<CardModal {...defaultProps} card={card} />);

      await user.click(screen.getByRole("button", { name: /clear/i }));

      expect(screen.queryByDisplayValue("🎯")).not.toBeInTheDocument();
    });

    it("adds new checklist item when Enter is pressed on existing item", async () => {
      const user = userEvent.setup();
      const card = createCard({
        checklist: [{ id: "c1", text: "First task", done: false }],
      });

      render(<CardModal {...defaultProps} card={card} />);

      const input = screen.getByDisplayValue("First task");
      await user.click(input);
      await user.keyboard("{Enter}");

      // Should now have two checklist inputs (original + new empty one)
      const allInputs = screen.getAllByRole("textbox");
      const checklistInputs = allInputs.filter((i) =>
        i.hasAttribute("data-checklist-input")
      );
      expect(checklistInputs.length).toBe(2);
    });

    it("toggles checklist item done state", async () => {
      const user = userEvent.setup();
      const card = createCard({
        checklist: [{ id: "c1", text: "Task", done: false }],
      });

      render(<CardModal {...defaultProps} card={card} />);

      const checkbox = screen.getByRole("checkbox");
      expect(checkbox).not.toBeChecked();

      await user.click(checkbox);

      expect(checkbox).toBeChecked();
    });

    it("removes checklist item when delete button is clicked", async () => {
      const user = userEvent.setup();
      const card = createCard({
        checklist: [{ id: "c1", text: "Task to delete", done: false }],
      });

      render(<CardModal {...defaultProps} card={card} />);

      expect(screen.getByDisplayValue("Task to delete")).toBeInTheDocument();

      // Find the remove button (✕) for the checklist item
      const removeButtons = screen.getAllByRole("button", { name: "✕" });
      // The last ✕ is for the checklist item (first is modal close)
      await user.click(removeButtons[removeButtons.length - 1]);

      expect(screen.queryByDisplayValue("Task to delete")).not.toBeInTheDocument();
    });

    it("toggles tags when clicking tag buttons", async () => {
      const user = userEvent.setup();
      const onSave = vi.fn();
      const card = createCard({ tags: [] });

      render(<CardModal {...defaultProps} card={card} onSave={onSave} />);

      // Click on some tag buttons to select them
      // Use exact match to avoid confusion with "Bug Report" tag
      const highTagButton = screen.getByRole("button", { name: /^High$/i });
      const bugTagButton = screen.getByRole("button", { name: /^Bug$/i });

      await user.click(highTagButton);
      await user.click(bugTagButton);

      // Save the card
      await user.click(screen.getByRole("button", { name: /save/i }));

      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          tags: ["high", "bug"],
        })
      );
    });
  });

  describe("actions", () => {
    it("calls onClose when close button is clicked", async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();

      render(<CardModal {...defaultProps} onClose={onClose} />);

      // Find the close button in header
      await user.click(screen.getByRole("button", { name: "Close" }));

      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("calls onClose when cancel button is clicked", async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();

      render(<CardModal {...defaultProps} onClose={onClose} />);

      await user.click(screen.getByRole("button", { name: /cancel/i }));

      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("calls onClose when backdrop is clicked", () => {
      const onClose = vi.fn();

      render(<CardModal {...defaultProps} onClose={onClose} />);

      // Click the backdrop (first element with backdrop-blur class)
      const backdrop = document.querySelector(".backdrop-blur-sm");
      if (backdrop) {
        fireEvent.click(backdrop);
      }

      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("calls onSave with updated card data when save is clicked", async () => {
      const user = userEvent.setup();
      const onSave = vi.fn();

      render(<CardModal {...defaultProps} onSave={onSave} />);

      const titleInput = screen.getByDisplayValue("Test Card Title");
      await user.clear(titleInput);
      await user.type(titleInput, "Updated Title");

      await user.click(screen.getByRole("button", { name: /save/i }));

      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "test-card-1",
          title: "Updated Title",
        })
      );
    });

    it("calls onDelete with card id when delete is clicked", async () => {
      const user = userEvent.setup();
      const onDelete = vi.fn();

      render(<CardModal {...defaultProps} onDelete={onDelete} />);

      await user.click(screen.getByRole("button", { name: /delete/i }));

      expect(onDelete).toHaveBeenCalledWith("test-card-1");
    });
  });

  describe("due date handling", () => {
    it("displays due date in correct format", () => {
      const card = createCard({ dueDate: "2024-12-31T00:00:00.000Z" });

      render(<CardModal {...defaultProps} card={card} />);

      const dateInput = document.querySelector('input[type="date"]') as HTMLInputElement;
      expect(dateInput.value).toBe("2024-12-31");
    });

    it("updates due date when changed", async () => {
      const onSave = vi.fn();

      render(<CardModal {...defaultProps} onSave={onSave} />);

      const dateInput = document.querySelector('input[type="date"]') as HTMLInputElement;
      fireEvent.change(dateInput, { target: { value: "2025-01-15" } });

      fireEvent.click(screen.getByRole("button", { name: /save/i }));

      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          dueDate: expect.stringContaining("2025-01-15"),
        })
      );
    });
  });

  describe("what was typed is not thrown away", () => {
    const item = (id: string, text: string, done = false) => ({ id, text, done });

    it("keeps typing when the card changes underneath, and takes the change to fields not edited here", async () => {
      const user = userEvent.setup();
      const original = createCard({ notes: "old notes", column: "todo" });
      const { rerender } = render(<CardModal {...defaultProps} card={original} />);

      const title = screen.getByDisplayValue("Test Card Title");
      await user.clear(title);
      await user.type(title, "Typed here");

      // Another device edits the notes and moves the card.
      rerender(<CardModal {...defaultProps} card={{ ...original, notes: "notes from elsewhere", column: "doing" }} />);

      expect(screen.getByDisplayValue("Typed here")).toBeInTheDocument();
      expect(screen.getByDisplayValue("notes from elsewhere")).toBeInTheDocument();
      // Nothing was edited in both places, so there is nothing to warn about.
      expect(screen.queryByText(/changed somewhere else/i)).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: /^save$/i }));
      expect(defaultProps.onSave).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Typed here", notes: "notes from elsewhere", column: "doing" })
      );
    });

    it("keeps the typed value and says so when the same field was changed elsewhere", async () => {
      const user = userEvent.setup();
      const original = createCard();
      const { rerender } = render(<CardModal {...defaultProps} card={original} />);

      const title = screen.getByDisplayValue("Test Card Title");
      await user.clear(title);
      await user.type(title, "Typed here");
      rerender(<CardModal {...defaultProps} card={{ ...original, title: "Renamed elsewhere" }} />);

      expect(screen.getByDisplayValue("Typed here")).toBeInTheDocument();
      expect(screen.getByTestId("card-modal-notice")).toHaveTextContent(/changed somewhere else.*title/i);
    });

    it("keeps a checklist item ticked here and one added elsewhere", async () => {
      const user = userEvent.setup();
      const original = createCard({ checklist: [item("1", "First")] });
      const { rerender } = render(<CardModal {...defaultProps} card={original} />);

      await user.click(screen.getByRole("checkbox"));
      rerender(<CardModal {...defaultProps} card={{ ...original, checklist: [item("1", "First"), item("2", "Second")] }} />);

      expect(screen.queryByText(/changed somewhere else/i)).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /^save$/i }));
      expect(defaultProps.onSave).toHaveBeenCalledWith(
        expect.objectContaining({ checklist: [item("1", "First", true), item("2", "Second")] })
      );
    });

    it("does not close on a backdrop click or the X while there are unsaved changes", async () => {
      const user = userEvent.setup();
      render(<CardModal {...defaultProps} />);
      await user.type(screen.getByDisplayValue("Test Card Title"), " plus more");

      fireEvent.click(document.querySelector(".backdrop-blur-sm")!);
      expect(defaultProps.onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId("card-modal-notice")).toHaveTextContent(/unsaved changes/i);
      expect(screen.getByDisplayValue("Test Card Title plus more")).toBeInTheDocument();

      await user.click(screen.getByLabelText(/close/i));
      expect(defaultProps.onClose).not.toHaveBeenCalled();

      // Cancel is the explicit way to discard.
      await user.click(screen.getByRole("button", { name: /cancel/i }));
      expect(defaultProps.onClose).toHaveBeenCalledTimes(1);
    });

    it("the notice offers to discard the changes, and goes once there is nothing to lose", async () => {
      const user = userEvent.setup();
      render(<CardModal {...defaultProps} />);
      const title = screen.getByDisplayValue("Test Card Title");
      await user.type(title, "!");
      await user.click(screen.getByLabelText(/close/i));
      expect(screen.getByTestId("card-modal-notice")).toHaveFocus();
      await user.type(title, "{Backspace}");
      expect(screen.queryByTestId("card-modal-notice")).not.toBeInTheDocument();
      await user.type(title, "?");
      await user.click(screen.getByRole("button", { name: "Discard changes" }));
      expect(defaultProps.onClose).toHaveBeenCalledTimes(1);
      expect(defaultProps.onSave).not.toHaveBeenCalled();
    });

    it("the notice raised for one card is not shown for the next", async () => {
      const user = userEvent.setup();
      const { rerender } = render(<CardModal {...defaultProps} />);
      await user.type(screen.getByDisplayValue("Test Card Title"), "!");
      await user.click(screen.getByLabelText(/close/i));
      rerender(<CardModal {...defaultProps} card={createCard({ id: "other", title: "Other card" })} />);
      await user.type(screen.getByDisplayValue("Other card"), "!");
      expect(screen.queryByTestId("card-modal-notice")).not.toBeInTheDocument();
    });

    it("the list of fields changed elsewhere is not carried to the next card", async () => {
      const user = userEvent.setup();
      const original = createCard();
      const { rerender } = render(<CardModal {...defaultProps} card={original} />);
      await user.type(screen.getByDisplayValue("Test Card Title"), "!");
      rerender(<CardModal {...defaultProps} card={{ ...original, title: "Renamed elsewhere" }} />);
      expect(screen.getByTestId("card-modal-notice")).toBeInTheDocument();
      rerender(<CardModal {...defaultProps} card={createCard({ id: "other", title: "Other card" })} />);
      expect(screen.queryByTestId("card-modal-notice")).not.toBeInTheDocument();
    });

    describe("Escape", () => {
      it("closes the card when nothing was changed", async () => {
        const user = userEvent.setup();
        render(<CardModal {...defaultProps} />);
        await user.keyboard("{Escape}");
        expect(defaultProps.onClose).toHaveBeenCalledTimes(1);
      });

      it("with unsaved changes keeps it open and says so", async () => {
        const user = userEvent.setup();
        render(<CardModal {...defaultProps} />);
        await user.type(screen.getByDisplayValue("Test Card Title"), "!");
        await user.keyboard("{Escape}");
        expect(defaultProps.onClose).not.toHaveBeenCalled();
        expect(screen.getByTestId("card-modal-notice")).toHaveTextContent(/unsaved changes/i);
      });

      it("is left alone when something inside used it, or another layer is on top", async () => {
        const user = userEvent.setup();
        render(<CardModal {...defaultProps} />);
        const used = (e: KeyboardEvent) => e.preventDefault();
        document.addEventListener("keydown", used);
        await user.keyboard("{Escape}");
        document.removeEventListener("keydown", used);
        const above = document.createElement("div");
        above.className = "fixed inset-0";
        document.body.appendChild(above);
        await user.keyboard("{Escape}");
        above.remove();
        expect(defaultProps.onClose).not.toHaveBeenCalled();
      });

      it("does nothing once the dialog is closed", async () => {
        const user = userEvent.setup();
        const { rerender } = render(<CardModal {...defaultProps} />);
        rerender(<CardModal {...defaultProps} open={false} />);
        await user.keyboard("{Escape}");
        expect(defaultProps.onClose).not.toHaveBeenCalled();
      });
    });

    it("takes the focus when it opens and gives it back when it closes", () => {
      const opener = document.createElement("button");
      document.body.appendChild(opener);
      opener.focus();
      const { rerender } = render(<CardModal {...defaultProps} />);
      expect(screen.getByRole("dialog", { name: "Edit card" })).toHaveFocus();
      rerender(<CardModal {...defaultProps} open={false} card={null} />);
      expect(opener).toHaveFocus();
      opener.remove();
    });

    it("Archive and Complete wait for a Save or a Cancel when there are unsaved changes", async () => {
      const user = userEvent.setup();
      const onArchive = vi.fn();
      const onMarkComplete = vi.fn();
      render(<CardModal {...defaultProps} onArchive={onArchive} onMarkComplete={onMarkComplete} />);
      await user.type(screen.getByDisplayValue("Test Card Title"), "!");

      await user.click(screen.getByRole("button", { name: /archive/i }));
      await user.click(screen.getByRole("button", { name: /complete/i }));
      expect(onArchive).not.toHaveBeenCalled();
      expect(onMarkComplete).not.toHaveBeenCalled();
      expect(screen.getByTestId("card-modal-notice")).toHaveTextContent(/unsaved changes/i);
    });

    it("with nothing changed, Archive and Complete act at once", async () => {
      const user = userEvent.setup();
      const onArchive = vi.fn();
      const onMarkComplete = vi.fn();
      render(<CardModal {...defaultProps} onArchive={onArchive} onMarkComplete={onMarkComplete} />);
      await user.click(screen.getByRole("button", { name: /archive/i }));
      await user.click(screen.getByRole("button", { name: /complete/i }));
      expect(onArchive).toHaveBeenCalledWith("test-card-1");
      expect(onMarkComplete).toHaveBeenCalledWith("test-card-1");
    });

    it("says so when the card is deleted or archived elsewhere while open", () => {
      const card = createCard();
      const { rerender } = render(<CardModal {...defaultProps} card={card} allCards={[card]} />);
      expect(screen.queryByTestId("card-modal-notice")).not.toBeInTheDocument();
      rerender(<CardModal {...defaultProps} card={card} allCards={[]} />);
      expect(screen.getByTestId("card-modal-notice")).toHaveTextContent(/deleted or archived somewhere else/i);
    });

    it("is marked as a dialog, so the board's keys stay out of it", () => {
      render(<CardModal {...defaultProps} />);
      expect(screen.getByRole("dialog", { name: /edit card/i })).toHaveAttribute("aria-modal", "true");
    });
  });

  describe("state synchronization", () => {
    it("starts afresh when a different card is shown", async () => {
      const user = userEvent.setup();
      const { rerender } = render(<CardModal {...defaultProps} />);
      await user.type(screen.getByDisplayValue("Test Card Title"), " edited");

      rerender(<CardModal {...defaultProps} card={createCard({ id: "another-card", title: "Another card" })} />);
      expect(screen.getByDisplayValue("Another card")).toBeInTheDocument();
      expect(screen.queryByDisplayValue(/edited/)).not.toBeInTheDocument();
    });

    it("updates draft when card prop changes", () => {
      const { rerender } = render(<CardModal {...defaultProps} />);

      expect(screen.getByDisplayValue("Test Card Title")).toBeInTheDocument();

      const newCard = createCard({ title: "Different Title" });
      rerender(<CardModal {...defaultProps} card={newCard} />);

      expect(screen.getByDisplayValue("Different Title")).toBeInTheDocument();
    });
  });
});
