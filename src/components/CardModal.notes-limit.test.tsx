import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CardModal } from "./CardModal";
import { DEFAULT_TAGS, DEFAULT_TAG_CATEGORIES, NOTES_MAX_LENGTH } from "../app/constants";
import { NOTES_MAX_LENGTH as API_NOTES_MAX_LENGTH } from "../../api/_lib/constants";
import type { Card } from "../app/types";

const MESSAGE = "Notes are limited to 5,000 characters";

const a = (n: number) => "a".repeat(n);
const b = (n: number) => "b".repeat(n);
const p = (n: number) => "p".repeat(n);
const x = (n: number) => "x".repeat(n);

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

const onSave = vi.fn();

function renderModal(notes: string) {
  render(
    <CardModal
      open
      card={createCard({ notes })}
      tags={DEFAULT_TAGS}
      tagCategories={DEFAULT_TAG_CATEGORIES}
      onClose={vi.fn()}
      onSave={onSave}
      onDelete={vi.fn()}
    />
  );
}

const notesBox = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Notes" });

/** Puts the cursor (or a selection) in the Notes box, as a user would before editing. */
function select(start: number, end = start) {
  const box = notesBox();
  box.focus();
  box.setSelectionRange(start, end);
}

async function pasteAt(text: string, start: number, end = start) {
  const user = userEvent.setup();
  select(start, end);
  await user.paste(text);
}

async function typeAt(keys: string, start: number, end = start) {
  const user = userEvent.setup();
  select(start, end);
  await user.keyboard(keys);
}

const change = (value: string) => fireEvent.change(notesBox(), { target: { value } });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("CardModal notes limit: typing and pasting", () => {
  it("AC1: typing at the end of a note stops at 5,000 characters", async () => {
    renderModal(a(4999));
    await typeAt("xyz", 4999);
    expect(notesBox().value).toBe(a(4999) + "x");
  });

  it("AC1: typing in the middle of a full note changes nothing", async () => {
    renderModal(a(2000) + b(3000));
    await typeAt("xyz", 2000);
    expect(notesBox().value).toBe(a(2000) + b(3000));
  });

  it("AC1: pasting at the end drops the end of the pasted text", async () => {
    renderModal(a(4000));
    await pasteAt(p(900) + x(600), 4000);
    expect(notesBox().value).toBe(a(4000) + p(900) + x(100));
  });

  it("AC1: pasting in the middle keeps the text before and after the cursor", async () => {
    renderModal(a(2000) + b(2000));
    await pasteAt(p(900) + x(600), 2000);
    expect(notesBox().value).toBe(a(2000) + p(900) + x(100) + b(2000));
  });

  it("AC1: a change that inserts too much in the middle keeps the text on both sides", () => {
    renderModal(a(2000) + b(2000));
    change(a(2000) + p(900) + x(600) + b(2000));
    expect(notesBox().value).toBe(a(2000) + p(900) + x(100) + b(2000));
  });

  it("AC1: pasting lines before an existing line break keeps that line break", async () => {
    renderModal(a(2000) + "\n" + b(2000));
    await pasteAt("\n" + p(1500), 2000);
    expect(notesBox().value).toBe(a(2000) + "\n" + p(998) + "\n" + b(2000));
  });

  it("AC1: pasting text that starts like the text after the cursor keeps the existing text", async () => {
    renderModal(a(2000) + b(2000));
    await pasteAt(b(10) + p(1500), 2000);
    expect(notesBox().value).toBe(a(2000) + b(10) + p(990) + b(2000));
  });

  it("AC1: pasting over a selection replaces it and drops only the end of the pasted text", async () => {
    renderModal(a(2000) + x(1000) + b(2000));
    await pasteAt(b(10) + p(1500), 2000, 3000);
    expect(notesBox().value).toBe(a(2000) + b(10) + p(990) + b(2000));
  });

  it("AC1: an emoji that does not fit is dropped whole", async () => {
    renderModal(a(4999));
    await pasteAt("🔔", 4999);
    expect(notesBox().value).toBe(a(4999));
  });

  it("AC1: text before an emoji that does not fit is kept", () => {
    renderModal(a(4997));
    change(a(4997) + "pp🔔");
    expect(notesBox().value).toBe(a(4997) + "pp");
  });

  it("AC1: an emoji that fits exactly is kept", async () => {
    renderModal(a(4998));
    await pasteAt("🔔x", 4998);
    expect(notesBox().value).toBe(a(4998) + "🔔");
  });

  it("AC1: replacing an emoji with text and another that shares its second half leaves no half emoji", () => {
    renderModal(a(4998) + "🔔");
    change(a(4998) + "p🤔");
    expect(notesBox().value).toBe(a(4998) + "p");
  });

  it("AC1: pasting over an emoji with one that shares its second half leaves no half emoji", async () => {
    renderModal(a(4998) + "🔔");
    await pasteAt("p🤔", 4998, 5000);
    expect(notesBox().value).toBe(a(4998) + "p");
  });

  it("AC1: replacing an emoji with one that shares its first half keeps the new emoji whole", () => {
    renderModal(a(4998) + "🔔");
    change(a(4998) + "🔕p");
    expect(notesBox().value).toBe(a(4998) + "🔕");
  });

  it("AC1: a shortened paste is what gets saved", async () => {
    renderModal(a(4000));
    await pasteAt(p(1500), 4000);
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].notes).toBe(a(4000) + p(1000));
  });
});

describe("CardModal notes limit: message", () => {
  it("AC2: a 5,000 character note shows the message in a status region under the Notes box", () => {
    renderModal(a(5000));
    const message = screen.getByText(MESSAGE);
    expect(message.closest('[role="status"]')).not.toBeNull();
    expect(
      notesBox().compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      message.compareDocumentPosition(screen.getByText("Links")) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("AC2: a note longer than 5,000 characters shows the message", () => {
    renderModal(a(6000));
    expect(notesBox().value).toBe(a(6000));
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
  });

  it("AC2: the message appears on reaching 5,000 characters and goes when the note gets shorter", async () => {
    renderModal(a(4999));
    expect(notesBox().value).toBe(a(4999));
    expect(screen.queryByText(MESSAGE)).not.toBeInTheDocument();

    await typeAt("x", 4999);
    expect(screen.getByText(MESSAGE).closest('[role="status"]')).not.toBeNull();

    await typeAt("{Backspace}", 5000);
    expect(notesBox().value).toBe(a(4999));
    expect(screen.queryByText(MESSAGE)).not.toBeInTheDocument();
  });
});

describe("CardModal notes limit: notes already over the limit", () => {
  const long = a(3000) + b(2990) + "THE VERY END";

  it("AC3: an over-long note opens whole and survives saving a title change", () => {
    renderModal(long);
    expect(notesBox().value).toBe(long);
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();

    fireEvent.change(screen.getByDisplayValue("Test Card Title"), {
      target: { value: "New title" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].title).toBe("New title");
    expect(onSave.mock.calls[0][0].notes).toBe(long);
  });

  it("AC4: deleting from an over-long note is kept exactly, though still over 5,000", async () => {
    renderModal(a(3000) + b(3000));
    await typeAt("{Backspace}", 3000);
    expect(notesBox().value).toBe(a(2999) + b(3000));
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
  });

  it("AC4: replacing a selection with shorter text is kept exactly", async () => {
    renderModal(a(3000) + x(100) + b(3000));
    await pasteAt(p(50), 3000, 3100);
    expect(notesBox().value).toBe(a(3000) + p(50) + b(3000));
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
  });

  it("AC4: an over-long note cannot be typed into", async () => {
    renderModal(a(3000) + b(3000));
    await typeAt("xyz", 3000);
    expect(notesBox().value).toBe(a(3000) + b(3000));
  });

  it("AC4: a longer replacement in an over-long note keeps as much as fits the previous length", async () => {
    renderModal(a(3000) + x(100) + b(3000));
    await pasteAt(p(300), 3000, 3100);
    expect(notesBox().value).toBe(a(3000) + p(100) + b(3000));
  });

  it("AC4: a replacement of the same length in an over-long note is kept", async () => {
    renderModal(a(3000) + x(100) + b(3000));
    await pasteAt(p(100), 3000, 3100);
    expect(notesBox().value).toBe(a(3000) + p(100) + b(3000));
  });

  it("AC4: after an over-long note is shortened it cannot grow back", () => {
    renderModal(a(6000));
    change(a(5500));
    change(a(5500) + p(500));
    expect(notesBox().value).toBe(a(5500));
  });

  it("AC4: once edited below 5,000 a note can only grow to 5,000", () => {
    renderModal(a(6000));
    change(a(4000));
    change(a(4000) + p(2000));
    expect(notesBox().value).toBe(a(4000) + p(1000));
  });
});

describe("CardModal notes limit: shared number", () => {
  it("AC5: the web limit is the same number as the API limit", () => {
    expect(NOTES_MAX_LENGTH).toBe(API_NOTES_MAX_LENGTH);
  });
});

describe("CardModal notes: existing behaviour", () => {
  const box = (value: string) => screen.getByDisplayValue<HTMLTextAreaElement>(value);

  it("pin: a short note can be edited and is saved as typed", () => {
    renderModal("first line");
    fireEvent.change(box("first line"), { target: { value: "first line\nsecond 🔔" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave.mock.calls[0][0].notes).toBe("first line\nsecond 🔔");
  });

  it("pin: pasting in the middle of a short note inserts the whole text", async () => {
    renderModal("one three");
    const user = userEvent.setup();
    const textarea = box("one three");
    textarea.focus();
    textarea.setSelectionRange(4, 4);
    await user.paste("two ");
    expect(textarea.value).toBe("one two three");
  });

  it("pin: an over-long note is shown and saved whole", () => {
    renderModal(a(6000));
    expect(box(a(6000)).value).toBe(a(6000));
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave.mock.calls[0][0].notes).toBe(a(6000));
  });

  it("pin: shortening an over-long note keeps the edit as made", () => {
    renderModal(a(6000));
    const textarea = box(a(6000));
    fireEvent.change(textarea, { target: { value: a(5500) } });
    expect(textarea.value).toBe(a(5500));
  });
});
