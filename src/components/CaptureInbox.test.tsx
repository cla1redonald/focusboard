import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CaptureInbox } from "./CaptureInbox";
import { DEFAULT_COLUMNS } from "../app/constants";
import type { CaptureQueueItem, ParsedCaptureCard } from "../app/captureTypes";
import type { Tag } from "../app/types";
import { buildEntries, countWaiting, normalizeCaptureSettings } from "../app/captureRules";

const NOW = Date.parse("2026-12-25T10:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

const tags: Tag[] = [
  { id: "high", name: "High", color: "#EF4444", categoryId: "priority" },
  { id: "bug", name: "Bug", color: "#F59E0B", categoryId: "type" },
];

const makeItem = (overrides: Partial<CaptureQueueItem> = {}): CaptureQueueItem => ({
  id: "cap-1",
  user_id: "user-1",
  status: "ready",
  confidence: 0.9,
  source: "email",
  raw_content: "Could you send the agenda and book the room for Thursday?",
  raw_metadata: { from: "Dana Whitlock <dana@northfield.example>", subject: "Thursday" },
  parsed_cards: [{ id: "s1", title: "Send the agenda", confidence: 0.9, parsed: true, swimlane: "work" }],
  snoozed_until: null,
  created_at: iso(NOW - 2 * 3_600_000),
  processed_at: iso(NOW - 2 * 3_600_000),
  first_shown_at: null,
  expired_at: null,
  rev: 0,
  ...overrides,
});

const twoSuggestions: ParsedCaptureCard[] = [
  { id: "s1", title: "Send the agenda", confidence: 0.9, parsed: true },
  { id: "s2", title: "Book the room", confidence: 0.5, parsed: true },
];

function setup(items: CaptureQueueItem[], extra: Partial<React.ComponentProps<typeof CaptureInbox>> = {}) {
  const open = items.filter((i) => ["pending", "processing", "ready"].includes(i.status));
  const handlers = {
    onClose: vi.fn(),
    onAccept: vi.fn(),
    onDismissSuggestion: vi.fn(),
    onDismissCapture: vi.fn(),
    onSnooze: vi.fn(),
    onShown: vi.fn(),
    onRestore: vi.fn(),
    onIgnore: vi.fn(),
    onLoadMore: vi.fn(),
    onLoadOlder: vi.fn(),
    onOpenCard: vi.fn(),
    onOpenSettings: vi.fn(),
  };
  const view = render(
    <CaptureInbox
      open
      entries={buildEntries(open)}
      addedForYou={[]}
      expiredItems={items.filter((i) => i.status === "expired")}
      waitingCount={countWaiting(open, NOW)}
      notLoaded={0}
      olderNotLoaded={0}
      nowMs={NOW}
      columns={DEFAULT_COLUMNS}
      tags={tags}
      settings={normalizeCaptureSettings({ retentionDays: 30 })}
      {...handlers}
      {...extra}
    />
  );
  return { ...handlers, ...view, user: userEvent.setup() };
}

describe("CaptureInbox", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders nothing when closed", () => {
    const { container } = setup([makeItem()], { open: false });
    expect(container.firstChild).toBeNull();
  });

  it("shows an empty state when there is nothing at all", () => {
    setup([]);
    expect(screen.getAllByText("Nothing to review").length).toBeGreaterThan(0);
  });

  it("closes on Escape and from the Close button", async () => {
    const { onClose, user } = setup([makeItem()]);
    await user.keyboard("{Escape}");
    for (const button of screen.getAllByRole("button", { name: "Close" })) await user.click(button);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  describe("the total", () => {
    it("counts every open suggestion, not one per capture", () => {
      setup([makeItem({ parsed_cards: twoSuggestions }), makeItem({ id: "cap-2" })]);
      expect(screen.getByTestId("capture-total")).toHaveTextContent("3 to review");
    });

    it("shows the number it is given, including captures that are not loaded", async () => {
      const { onLoadMore, user } = setup([makeItem()], { waitingCount: 41, notLoaded: 40 });
      expect(screen.getByTestId("capture-total")).toHaveTextContent("41 to review");
      expect(screen.getByText("40 older captures not loaded")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Load more" }));
      expect(onLoadMore).toHaveBeenCalledTimes(1);
    });
  });

  describe("one suggestion at a time", () => {
    it("shows each suggestion of a capture with its own buttons", () => {
      setup([makeItem({ parsed_cards: twoSuggestions })]);
      expect(screen.getByRole("button", { name: 'Add "Send the agenda" to the board' })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: 'Add "Book the room" to the board' })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: 'Dismiss "Send the agenda"' })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: 'Dismiss "Book the room"' })).toBeInTheDocument();
    });

    it("accepts only the suggestion that was tapped", async () => {
      const item = makeItem({ parsed_cards: twoSuggestions });
      const { onAccept, onDismissSuggestion, onDismissCapture, user } = setup([item]);
      await user.click(screen.getByRole("button", { name: 'Add "Book the room" to the board' }));
      expect(onAccept).toHaveBeenCalledTimes(1);
      expect(onAccept).toHaveBeenCalledWith(item, expect.objectContaining({ id: "s2", title: "Book the room" }));
      expect(onDismissSuggestion).not.toHaveBeenCalled();
      expect(onDismissCapture).not.toHaveBeenCalled();
    });

    it("dismisses only the suggestion that was tapped", async () => {
      const item = makeItem({ parsed_cards: twoSuggestions });
      const { onAccept, onDismissSuggestion, user } = setup([item]);
      await user.click(screen.getByRole("button", { name: 'Dismiss "Send the agenda"' }));
      expect(onDismissSuggestion).toHaveBeenCalledWith(item, "s1");
      expect(onAccept).not.toHaveBeenCalled();
    });

    it("shows a decided sibling as decided, with no buttons", () => {
      setup([
        makeItem({
          parsed_cards: [
            { id: "s1", title: "Send the agenda", confidence: 0.9, parsed: true, decision: "accepted", cardId: "cap_cap-1_s1" },
            { id: "s2", title: "Book the room", confidence: 0.5, parsed: true },
          ],
        }),
      ]);
      expect(screen.getByText("Added: Send the agenda")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: 'Add "Send the agenda" to the board' })).toBeNull();
      expect(screen.getByRole("button", { name: 'Add "Book the room" to the board' })).toBeInTheDocument();
      expect(screen.getByTestId("capture-total")).toHaveTextContent("1 to review");
    });

    it("gives rows written before suggestion ids existed an id by position", async () => {
      const item = makeItem({ parsed_cards: [{ title: "Old one", confidence: 0.9 }, { title: "Old two", confidence: 0.9 }] });
      const { onDismissSuggestion, user } = setup([item]);
      await user.click(screen.getByRole("button", { name: 'Dismiss "Old two"' }));
      expect(onDismissSuggestion).toHaveBeenCalledWith(item, "s2");
    });

    it("dismisses the whole capture from its header", async () => {
      const item = makeItem({ parsed_cards: twoSuggestions });
      const { onDismissCapture, user } = setup([item]);
      await user.click(screen.getByRole("button", { name: "Dismiss capture" }));
      expect(onDismissCapture).toHaveBeenCalledWith(item);
    });

    it("snoozes for an hour", async () => {
      const { onSnooze, user } = setup([makeItem()]);
      await user.click(screen.getByRole("button", { name: "Snooze capture for 1 hour" }));
      expect(onSnooze).toHaveBeenCalledWith("cap-1", 60);
    });

    it("passes her edits when she edits before adding", async () => {
      const item = makeItem();
      const { onAccept, user } = setup([item]);
      await user.click(screen.getByRole("button", { name: 'Edit "Send the agenda"' }));
      const title = screen.getByLabelText("Card title");
      await user.clear(title);
      await user.type(title, "Send the final agenda");
      await user.selectOptions(screen.getByLabelText("Swimlane"), "personal");
      await user.click(screen.getByRole("button", { name: "High" }));
      await user.click(screen.getByRole("button", { name: "Add card" }));
      expect(onAccept).toHaveBeenCalledWith(
        item,
        expect.objectContaining({ id: "s1" }),
        expect.objectContaining({ title: "Send the final agenda", swimlane: "personal", tags: ["high"], suggestedColumn: "backlog" })
      );
    });

    it("will not add a card with an empty title, and Cancel adds nothing", async () => {
      const { onAccept, user } = setup([makeItem()]);
      await user.click(screen.getByRole("button", { name: 'Edit "Send the agenda"' }));
      await user.clear(screen.getByLabelText("Card title"));
      expect(screen.getByRole("button", { name: "Add card" })).toBeDisabled();
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(onAccept).not.toHaveBeenCalled();
    });
  });

  describe("where it came from", () => {
    it("shows the source, the sender and when", () => {
      setup([makeItem()]);
      const card = document.querySelector('[data-capture="cap-1"]') as HTMLElement;
      expect(within(card).getByText("Email")).toBeInTheDocument();
      expect(within(card).getByText("Dana Whitlock <dana@northfield.example>")).toBeInTheDocument();
      expect(within(card).getByText("2h ago")).toBeInTheDocument();
    });

    it("shows a Slack channel and links back to the message", () => {
      setup([makeItem({ source: "slack", raw_metadata: { channel: "ops", from: "me", permalink: "https://chat.example/p/1" } })]);
      expect(screen.getByText("#ops")).toBeInTheDocument();
      const link = screen.getByRole("link", { name: /Open original/ });
      expect(link).toHaveAttribute("href", "https://chat.example/p/1");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    });

    it("never renders a link that is not http or https", () => {
      setup([makeItem({ raw_metadata: { url: "javascript:alert(1)" } })]);
      expect(screen.queryByRole("link")).toBeNull();
    });

    it("lets her read the original text", async () => {
      const { user } = setup([makeItem()]);
      expect(screen.queryByText("Could you send the agenda and book the room for Thursday?")).toBeNull();
      await user.click(screen.getByRole("button", { name: "Show original" }));
      expect(screen.getByText("Could you send the agenda and book the room for Thursday?")).toBeInTheDocument();
    });
  });

  describe("labels", () => {
    it("marks a possible repeat, names what it repeats, and still offers both choices", () => {
      setup(
        [makeItem({ parsed_cards: [{ id: "s1", title: "Send the agenda", confidence: 0.9, parsed: true, possibleRepeat: { kind: "card", id: "c9" } }] })],
        { repeatTitle: (r) => (r.id === "c9" ? "Send agenda to venue" : undefined) }
      );
      expect(screen.getByText("Possible repeat of a card: Send agenda to venue")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: 'Add "Send the agenda" to the board' })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: 'Dismiss "Send the agenda"' })).toBeInTheDocument();
    });

    it("names the card on a warning stored before this version", () => {
      setup([makeItem({ parsed_cards: [{ id: "s1", title: "Send the agenda", confidence: 0.9, duplicateOf: "Send agenda to venue" }] })]);
      expect(screen.getByText("Possible repeat of a card: Send agenda to venue")).toBeInTheDocument();
    });

    it("marks a repeat of another capture", () => {
      setup([makeItem({ parsed_cards: [{ id: "s1", title: "Send the agenda", confidence: 0.9, possibleRepeat: { kind: "capture", id: "x" } }] })]);
      expect(screen.getByText("Possible repeat of another capture")).toBeInTheDocument();
    });

    it("says when the text was not read by the model, and when it may not be a task", () => {
      setup([
        makeItem({ parsed_cards: [{ id: "s1", title: "A page I saved", confidence: 0, parsed: false, notTask: true }] }),
      ]);
      expect(screen.getByText("Original text")).toBeInTheDocument();
      expect(screen.getByText("May not be a task")).toBeInTheDocument();
    });

    it("shows a capture still being read as one row, then its raw text once it is late", () => {
      const pending = makeItem({ status: "pending", parsed_cards: null, processed_at: null, created_at: iso(NOW - 5_000) });
      const first = setup([pending]);
      expect(screen.queryByRole("button", { name: /to the board/ })).toBeNull();
      expect(screen.getByTestId("capture-total")).toHaveTextContent("1 to review");
      first.unmount();

      setup([{ ...pending, created_at: iso(NOW - 10 * 60_000) }]);
      expect(screen.getByText("Original text")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Add ".*" to the board/ })).toBeInTheDocument();
    });

    it("labels an item that looks like money and one that is close to expiring", () => {
      setup([
        makeItem({ raw_content: "Invoice 2041 for £180 is due", first_shown_at: iso(NOW - 28 * DAY) }),
        makeItem({ id: "cap-2", first_shown_at: iso(NOW - 2 * DAY) }),
      ]);
      const money = document.querySelector('[data-capture="cap-1"]') as HTMLElement;
      expect(within(money).getByText("Mentions money")).toBeInTheDocument();
      expect(within(money).getByText("Expires in 2 days")).toBeInTheDocument();
      const plain = document.querySelector('[data-capture="cap-2"]') as HTMLElement;
      expect(within(plain).queryByText(/Expires/)).toBeNull();
    });
  });

  describe("ignore things like this", () => {
    it("offers it in one tap when there is a sender to match on", async () => {
      const item = makeItem();
      const { onIgnore, user } = setup([item]);
      await user.click(screen.getByRole("button", { name: /Ignore things like this/ }));
      expect(onIgnore).toHaveBeenCalledWith(item);
    });

    it("does not offer it when there is nothing to match on", () => {
      setup([makeItem({ raw_metadata: {} })]);
      expect(screen.queryByRole("button", { name: /Ignore things like this/ })).toBeNull();
    });
  });

  describe("digest", () => {
    const digest = (id: string, text: string, ageMs: number): CaptureQueueItem =>
      makeItem({
        id,
        source: "slack",
        raw_content: text,
        raw_metadata: { fb_mode: "digest", channel: "alerts" },
        parsed_cards: [{ id: "s1", title: text, confidence: 0, parsed: false }],
        created_at: iso(NOW - ageMs),
      });
    const items = [
      digest("d1", "Build 512 finished", 60_000),
      digest("d2", "Build 513 finished", 120_000),
      digest("d3", "Your invoice for £40 is ready", 180_000),
    ];

    it("rolls a source's notices into one entry for the day", () => {
      setup(items);
      expect(document.querySelectorAll("[data-digest]")).toHaveLength(1);
      expect(screen.getByText("3 items")).toBeInTheDocument();
      expect(screen.getByTestId("capture-total")).toHaveTextContent("1 to review");
      expect(screen.queryByText("Build 512 finished")).toBeNull();
      expect(screen.queryByRole("button", { name: /to the board/ })).toBeNull();
    });

    it("opens to its items, and each is added or dismissed by itself", async () => {
      const { onAccept, onDismissSuggestion, user } = setup(items);
      await user.click(screen.getByRole("button", { name: /Slack digest/ }));
      expect(screen.getByText("Build 512 finished")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: 'Add "Build 513 finished" to the board' }));
      expect(onAccept).toHaveBeenCalledTimes(1);
      expect(onAccept.mock.calls[0][0].id).toBe("d2");
      await user.click(screen.getByRole("button", { name: 'Dismiss "Build 512 finished"' }));
      expect(onDismissSuggestion).toHaveBeenCalledWith(expect.objectContaining({ id: "d1" }), "s1");
    });

    it("can dismiss everything in an open digest, and adds nothing when it does", async () => {
      const { onAccept, onDismissCapture, user } = setup(items);
      await user.click(screen.getByRole("button", { name: /Slack digest/ }));
      await user.click(screen.getByRole("button", { name: "Dismiss all (3)" }));
      expect(onDismissCapture.mock.calls.map((c) => c[0].id).sort()).toEqual(["d1", "d2", "d3"]);
      expect(onAccept).not.toHaveBeenCalled();
    });

    it("counts a closed digest's routine items as shown, but holds back the money one until it is opened", async () => {
      const { onShown, user } = setup(items);
      const before = onShown.mock.calls.flatMap((c) => c[0] as string[]);
      expect(before.sort()).toEqual(["d1", "d2"]);
      await user.click(screen.getByRole("button", { name: /Slack digest/ }));
      const after = onShown.mock.calls.flatMap((c) => c[0] as string[]);
      expect(after).toContain("d3");
    });
  });

  // From the review of pull request 98: opening a digest marked every item in
  // it as shown at once, including ones far below the fold, so their expiry
  // clocks started before she had seen them.
  describe("an open digest", () => {
    it("counts each item as shown only when that item is on screen", async () => {
      const observers: { node: Element | null; fire: () => void }[] = [];
      class FakeObserver {
        private callback: IntersectionObserverCallback;
        private entry: { node: Element | null; fire: () => void };
        constructor(callback: IntersectionObserverCallback) {
          this.callback = callback;
          this.entry = {
            node: null,
            fire: () => this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver),
          };
          observers.push(this.entry);
        }
        observe(node: Element) {
          this.entry.node = node;
        }
        disconnect() {}
      }
      vi.stubGlobal("IntersectionObserver", FakeObserver);
      const invoice = (id: string, ageMs: number) =>
        makeItem({
          id,
          source: "slack",
          raw_content: `Your invoice ${id} for £40 is ready`,
          raw_metadata: { fb_mode: "digest", channel: "alerts" },
          parsed_cards: [{ id: "s1", title: `Your invoice ${id} for £40 is ready`, confidence: 0, parsed: false }],
          created_at: iso(NOW - ageMs),
        });
      const { onShown, user } = setup([invoice("d1", 60_000), invoice("d2", 120_000), invoice("d3", 180_000)]);
      await user.click(screen.getByRole("button", { name: /Slack digest/ }));
      // The digest's own box coming into view says nothing about the items in it.
      observers.filter((o) => o.node?.hasAttribute("data-digest")).forEach((o) => o.fire());
      expect(onShown).not.toHaveBeenCalled();
      observers.find((o) => o.node?.getAttribute("data-capture") === "d2")?.fire();
      expect(onShown.mock.calls.flatMap((c) => c[0] as string[])).toEqual(["d2"]);
    });
  });

  describe("the edit form", () => {
    it("lists columns by their names, without the name of the icon", async () => {
      const { user } = setup([makeItem()]);
      await user.click(screen.getByRole("button", { name: /^Edit/ }));
      const options = Array.from(screen.getByLabelText("Column").querySelectorAll("option")).map((o) => o.textContent?.trim());
      expect(options).toEqual(DEFAULT_COLUMNS.map((c) => c.title));
    });
  });

  describe("what counts as shown", () => {
    it("reports rendered captures as shown where the browser cannot observe visibility", () => {
      const { onShown } = setup([makeItem(), makeItem({ id: "cap-2" })]);
      expect(onShown.mock.calls.flatMap((c) => c[0] as string[]).sort()).toEqual(["cap-1", "cap-2"]);
    });

    it("does not report a capture that already has a first-shown time, or one from before the migration", () => {
      const legacy = makeItem({ id: "cap-old" });
      delete legacy.first_shown_at;
      const { onShown } = setup([makeItem({ first_shown_at: iso(NOW - DAY) }), legacy]);
      expect(onShown).not.toHaveBeenCalled();
    });

    it("waits until a capture is really on screen when the browser can tell", () => {
      const observers: { fire: (visible: boolean) => void }[] = [];
      class FakeObserver {
        private callback: IntersectionObserverCallback;
        constructor(callback: IntersectionObserverCallback) {
          this.callback = callback;
          observers.push({
            fire: (visible) =>
              this.callback([{ isIntersecting: visible } as IntersectionObserverEntry], this as unknown as IntersectionObserver),
          });
        }
        observe() {}
        disconnect() {}
      }
      vi.stubGlobal("IntersectionObserver", FakeObserver);
      const { onShown } = setup([makeItem(), makeItem({ id: "cap-2" })]);
      expect(onShown).not.toHaveBeenCalled();
      observers[1].fire(false);
      expect(onShown).not.toHaveBeenCalled();
      observers[1].fire(true);
      expect(onShown).toHaveBeenCalledTimes(1);
      expect(onShown).toHaveBeenCalledWith(["cap-2"]);
    });
  });

  describe("added for you and expired", () => {
    it("lists what a source set to Add when clear added, and opens the card", async () => {
      const item = makeItem({ status: "auto_added" });
      const suggestion: ParsedCaptureCard = { id: "s1", title: "Send the agenda", confidence: 0.9, decision: "accepted", auto: true, cardId: "cap_cap-1_s1" };
      const { onOpenCard, user } = setup([], { addedForYou: [{ item, suggestion }] });
      await user.click(screen.getByRole("button", { name: /Added for you \(1\)/ }));
      await user.click(screen.getByRole("button", { name: "Open card" }));
      expect(onOpenCard).toHaveBeenCalledWith("cap_cap-1_s1");
    });

    it("keeps expired items in their own list and restores one on request", async () => {
      const { onRestore, user } = setup([makeItem({ status: "expired", expired_at: iso(NOW - DAY) })]);
      expect(screen.getByTestId("capture-total")).toHaveTextContent("Nothing to review");
      expect(screen.queryByRole("button", { name: /to the board/ })).toBeNull();
      await user.click(screen.getByRole("button", { name: /Expired \(1\)/ }));
      await user.click(screen.getByRole("button", { name: 'Restore "Send the agenda"' }));
      expect(onRestore).toHaveBeenCalledWith("cap-1");
    });

    it("offers the older added and expired captures that are not loaded", async () => {
      const { onLoadOlder, user } = setup([makeItem()], { olderNotLoaded: 3 });
      expect(screen.getByText("3 older added or expired captures not loaded")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Load older" }));
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
    });

    it("has no way to delete a capture", () => {
      setup([makeItem(), makeItem({ id: "cap-2", status: "expired" })]);
      expect(screen.queryByRole("button", { name: /delete|remove|undo/i })).toBeNull();
    });
  });

  it("warns when the inbox could not be loaded, and links to its settings", async () => {
    const { onOpenSettings, user } = setup([makeItem()], { loadError: true });
    expect(screen.getByText(/could not be loaded/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Capture settings" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});
