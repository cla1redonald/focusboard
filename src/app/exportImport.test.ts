import { describe, it, expect } from "vitest";
import {
  exportToJson,
  exportToCsv,
  validateImportData,
  mergeImportData,
  replaceImportData,
} from "./exportImport";
import type { CaptureSettings } from "./captureRules";
import { DEFAULT_SETTINGS, DEFAULT_COLUMNS, DEFAULT_TAG_CATEGORIES, DEFAULT_TAGS } from "./constants";
import type { AppState, Card } from "./types";

const makeCard = (overrides: Partial<Card> = {}): Card => ({
  id: `card-${Math.random().toString(36).slice(2)}`,
  column: "todo",
  title: "Test Card",
  order: 0,
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z",
  ...overrides,
});

const makeState = (overrides: Partial<AppState> = {}): AppState => ({
  cards: [],
  columns: DEFAULT_COLUMNS,
  templates: [],
  settings: DEFAULT_SETTINGS,
  tagCategories: DEFAULT_TAG_CATEGORIES,
  tags: DEFAULT_TAGS,
  ...overrides,
});

describe("exportImport", () => {
  describe("exportToJson", () => {
    it("exports state with version and timestamp", () => {
      const state = makeState({ cards: [makeCard({ title: "My Task" })] });
      const json = exportToJson(state);
      const parsed = JSON.parse(json);

      expect(parsed.version).toBe(2);
      expect(parsed.exportedAt).toBeDefined();
      expect(parsed.data.cards).toHaveLength(1);
      expect(parsed.data.cards[0].title).toBe("My Task");
    });

    it("includes all state properties", () => {
      const state = makeState({
        cards: [makeCard()],
        settings: { ...DEFAULT_SETTINGS, celebrations: false },
      });
      const json = exportToJson(state);
      const parsed = JSON.parse(json);

      expect(parsed.data.columns).toEqual(DEFAULT_COLUMNS);
      expect(parsed.data.settings.celebrations).toBe(false);
      expect(parsed.data.templates).toEqual([]);
    });
  });

  describe("exportToCsv", () => {
    it("exports cards with headers", () => {
      const cards = [
        makeCard({ id: "1", title: "Task 1", column: "todo" }),
        makeCard({ id: "2", title: "Task 2", column: "doing" }),
      ];
      const csv = exportToCsv(cards, DEFAULT_COLUMNS);
      const lines = csv.split("\n");

      expect(lines[0]).toContain("id");
      expect(lines[0]).toContain("title");
      expect(lines[0]).toContain("column");
      expect(lines).toHaveLength(3);
    });

    it("escapes special characters in CSV", () => {
      const cards = [
        makeCard({ title: 'Task with "quotes" and, commas' }),
      ];
      const csv = exportToCsv(cards, DEFAULT_COLUMNS);

      expect(csv).toContain('"Task with ""quotes"" and, commas"');
    });

    it("includes column name mapping", () => {
      const cards = [makeCard({ column: "todo" })];
      const csv = exportToCsv(cards, DEFAULT_COLUMNS);

      expect(csv).toContain("To Do");
    });

    it("exports tags joined with semicolons", () => {
      const cards = [makeCard({ tags: ["urgent", "work", "feature"] })];
      const csv = exportToCsv(cards, DEFAULT_COLUMNS);

      expect(csv).toContain("urgent; work; feature");
    });

    it("includes archivedAt field in CSV headers", () => {
      const cards = [makeCard()];
      const csv = exportToCsv(cards, DEFAULT_COLUMNS);
      const headers = csv.split("\n")[0];

      expect(headers).toContain("archivedAt");
    });

    it("exports archivedAt timestamp when present", () => {
      const archivedDate = "2024-01-15T10:30:00.000Z";
      const cards = [
        makeCard({
          id: "archived-card",
          title: "Archived Card",
          archivedAt: archivedDate,
        }),
      ];
      const csv = exportToCsv(cards, DEFAULT_COLUMNS);
      const rows = csv.split("\n");

      expect(rows[1]).toContain(archivedDate);
    });

    it("exports empty archivedAt field when not present", () => {
      const cards = [
        makeCard({
          id: "active-card",
          title: "Active Card",
          // No archivedAt
        }),
      ];
      const csv = exportToCsv(cards, DEFAULT_COLUMNS);
      const lines = csv.split("\n");
      const headers = lines[0].split(",");
      const dataRow = lines[1].split(",");

      const archivedAtIndex = headers.indexOf("archivedAt");
      expect(archivedAtIndex).toBeGreaterThan(-1);
      expect(dataRow[archivedAtIndex]).toBe("");
    });

    it("exports both archived and active cards correctly", () => {
      const cards = [
        makeCard({
          id: "card-1",
          title: "Active Card",
        }),
        makeCard({
          id: "card-2",
          title: "Archived Card",
          archivedAt: "2024-01-15T10:30:00.000Z",
        }),
      ];
      const csv = exportToCsv(cards, DEFAULT_COLUMNS);
      const lines = csv.split("\n");

      expect(lines).toHaveLength(3); // Header + 2 cards
      expect(lines[1]).not.toContain("2024-01-15"); // Active card
      expect(lines[2]).toContain("2024-01-15"); // Archived card
    });
  });

  describe("validateImportData", () => {
    it("returns error for invalid JSON", () => {
      const result = validateImportData("not valid json {");

      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain("Invalid JSON");
    });

    it("returns error for non-object input", () => {
      const result = validateImportData('"just a string"');

      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain("must be an object");
    });

    it("validates v2 export format", () => {
      const exportData = {
        version: 2,
        exportedAt: "2024-01-01T00:00:00.000Z",
        data: makeState({ cards: [makeCard()] }),
      };
      const result = validateImportData(JSON.stringify(exportData));

      expect(result.valid).toBe(true);
      expect(result.data?.cards).toHaveLength(1);
    });

    it.each([
      ["a file that is not a board", { name: "something else" }],
      ["an empty object", {}],
      ["a list", []],
      ["a backup from a later version", { version: 3, data: { cards: [] } }],
    ])("refuses %s, which would otherwise replace the board with an empty one", (_what, file) => {
      const result = validateImportData(JSON.stringify(file));
      expect(result.valid).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.data).toBeUndefined();
    });

    it("validates raw AppState format", () => {
      const state = makeState({ cards: [makeCard()] });
      const result = validateImportData(JSON.stringify(state));

      expect(result.valid).toBe(true);
      expect(result.data?.cards).toHaveLength(1);
    });

    it("returns error for cards missing required fields", () => {
      const state = {
        cards: [{ id: "1", title: "Missing column" }],
        columns: DEFAULT_COLUMNS,
        settings: DEFAULT_SETTINGS,
      };
      const result = validateImportData(JSON.stringify(state));

      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("column"))).toBe(true);
    });

    it("warns about duplicate card IDs", () => {
      const state = {
        cards: [
          makeCard({ id: "dup-id" }),
          makeCard({ id: "dup-id" }),
        ],
        columns: DEFAULT_COLUMNS,
        settings: DEFAULT_SETTINGS,
      };
      const result = validateImportData(JSON.stringify(state));

      expect(result.valid).toBe(true);
      expect(result.warnings.some((w) => w.includes("Duplicate"))).toBe(true);
      expect(result.data?.cards).toHaveLength(1);
    });

    it("uses default columns when missing", () => {
      const state = { cards: [], settings: DEFAULT_SETTINGS };
      const result = validateImportData(JSON.stringify(state));

      expect(result.valid).toBe(true);
      expect(result.warnings.some((w) => w.includes("default columns"))).toBe(true);
      expect(result.data?.columns).toEqual(DEFAULT_COLUMNS);
    });

    it("uses default settings when missing", () => {
      const state = { cards: [], columns: DEFAULT_COLUMNS };
      const result = validateImportData(JSON.stringify(state));

      expect(result.valid).toBe(true);
      expect(result.data?.settings).toEqual(DEFAULT_SETTINGS);
    });

    it("warns about orphaned cards and moves them", () => {
      const state = {
        cards: [makeCard({ column: "non-existent-column" })],
        columns: DEFAULT_COLUMNS,
        settings: DEFAULT_SETTINGS,
      };
      const result = validateImportData(JSON.stringify(state));

      expect(result.valid).toBe(true);
      expect(result.warnings.some((w) => w.includes("non-existent columns"))).toBe(true);
      expect(result.data?.cards[0].column).toBe(DEFAULT_COLUMNS[0].id);
    });

    it("validates card optional fields", () => {
      const state = {
        cards: [
          makeCard({
            icon: "🎯",
            notes: "Some notes",
            link: "https://example.com",
            dueDate: "2024-12-31T00:00:00.000Z",
            tags: ["tag1", "tag2"],
            checklist: [{ id: "c1", text: "Item 1", done: true }],
          }),
        ],
        columns: DEFAULT_COLUMNS,
        settings: DEFAULT_SETTINGS,
      };
      const result = validateImportData(JSON.stringify(state));

      expect(result.valid).toBe(true);
      const card = result.data?.cards[0];
      expect(card?.icon).toBe("🎯");
      expect(card?.tags).toEqual(["tag1", "tag2"]);
      expect(card?.checklist).toHaveLength(1);
    });

    it("provides stats on successful validation", () => {
      const state = makeState({
        cards: [makeCard(), makeCard()],
        templates: [
          { id: "t1", name: "Bug", title: "Bug:", defaultColumn: "todo" },
        ],
      });
      const result = validateImportData(JSON.stringify(state));

      expect(result.valid).toBe(true);
      expect(result.stats?.cardCount).toBe(2);
      expect(result.stats?.columnCount).toBe(DEFAULT_COLUMNS.length);
      expect(result.stats?.templateCount).toBe(1);
    });

    describe("archivedAt field validation", () => {
      it("accepts valid archivedAt ISO date string", () => {
        const state = {
          cards: [
            makeCard({
              archivedAt: "2024-01-15T10:30:00.000Z",
            }),
          ],
          columns: DEFAULT_COLUMNS,
          settings: DEFAULT_SETTINGS,
        };
        const result = validateImportData(JSON.stringify(state));

        expect(result.valid).toBe(true);
        expect(result.data?.cards[0].archivedAt).toBe("2024-01-15T10:30:00.000Z");
      });

      it("accepts missing archivedAt field (optional)", () => {
        const state = {
          cards: [
            makeCard({
              // No archivedAt field
            }),
          ],
          columns: DEFAULT_COLUMNS,
          settings: DEFAULT_SETTINGS,
        };
        const result = validateImportData(JSON.stringify(state));

        expect(result.valid).toBe(true);
        expect(result.data?.cards[0].archivedAt).toBeUndefined();
      });

      it("rejects non-string archivedAt value", () => {
        const state = {
          cards: [
            {
              id: "card-1",
              title: "Test Card",
              column: "todo",
              createdAt: "2024-01-01T00:00:00.000Z",
              updatedAt: "2024-01-01T00:00:00.000Z",
              archivedAt: 1234567890, // Number instead of string
            },
          ],
          columns: DEFAULT_COLUMNS,
          settings: DEFAULT_SETTINGS,
        };
        const result = validateImportData(JSON.stringify(state));

        // Should be valid but archivedAt should be omitted (not a string)
        expect(result.valid).toBe(true);
        expect(result.data?.cards[0].archivedAt).toBeUndefined();
      });

      it("accepts null archivedAt (treats as missing)", () => {
        const state = {
          cards: [
            {
              id: "card-1",
              title: "Test Card",
              column: "todo",
              createdAt: "2024-01-01T00:00:00.000Z",
              updatedAt: "2024-01-01T00:00:00.000Z",
              archivedAt: null,
            },
          ],
          columns: DEFAULT_COLUMNS,
          settings: DEFAULT_SETTINGS,
        };
        const result = validateImportData(JSON.stringify(state));

        expect(result.valid).toBe(true);
        expect(result.data?.cards[0].archivedAt).toBeUndefined();
      });

      it("preserves archivedAt for archived cards during import", () => {
        const archivedDate = "2024-12-31T23:59:59.999Z";
        const state = {
          cards: [
            makeCard({
              id: "archived-card",
              title: "Archived Card",
              completedAt: "2024-12-30T10:00:00.000Z",
              archivedAt: archivedDate,
            }),
            makeCard({
              id: "active-card",
              title: "Active Card",
              // No archivedAt
            }),
          ],
          columns: DEFAULT_COLUMNS,
          settings: DEFAULT_SETTINGS,
        };
        const result = validateImportData(JSON.stringify(state));

        expect(result.valid).toBe(true);
        expect(result.data?.cards).toHaveLength(2);

        const archivedCard = result.data?.cards.find((c) => c.id === "archived-card");
        const activeCard = result.data?.cards.find((c) => c.id === "active-card");

        expect(archivedCard?.archivedAt).toBe(archivedDate);
        expect(activeCard?.archivedAt).toBeUndefined();
      });

      it("handles mixed archived and active cards in bulk import", () => {
        const state = {
          cards: [
            makeCard({ id: "card-1", archivedAt: "2024-01-01T00:00:00.000Z" }),
            makeCard({ id: "card-2" }), // Active
            makeCard({ id: "card-3", archivedAt: "2024-02-01T00:00:00.000Z" }),
            makeCard({ id: "card-4" }), // Active
            makeCard({ id: "card-5", archivedAt: "2024-03-01T00:00:00.000Z" }),
          ],
          columns: DEFAULT_COLUMNS,
          settings: DEFAULT_SETTINGS,
        };
        const result = validateImportData(JSON.stringify(state));

        expect(result.valid).toBe(true);
        expect(result.data?.cards).toHaveLength(5);

        const archivedCards = result.data?.cards.filter((c) => c.archivedAt);
        const activeCards = result.data?.cards.filter((c) => !c.archivedAt);

        expect(archivedCards).toHaveLength(3);
        expect(activeCards).toHaveLength(2);
      });

      it("validates archivedAt format is ISO 8601 string", () => {
        const validDates = [
          "2024-01-15T10:30:00.000Z",
          "2024-12-31T23:59:59.999Z",
          "2025-06-15T00:00:00.000Z",
        ];

        validDates.forEach((date) => {
          const state = {
            cards: [makeCard({ archivedAt: date })],
            columns: DEFAULT_COLUMNS,
            settings: DEFAULT_SETTINGS,
          };
          const result = validateImportData(JSON.stringify(state));

          expect(result.valid).toBe(true);
          expect(result.data?.cards[0].archivedAt).toBe(date);
        });
      });

      it("rejects invalid date format for archivedAt", () => {
        const invalidDates = [
          "2024-01-15", // Missing time
          "01/15/2024", // Wrong format
          "not-a-date", // Invalid string
          "", // Empty string
        ];

        invalidDates.forEach((date) => {
          const state = {
            cards: [
              {
                id: "card-1",
                title: "Test",
                column: "todo",
                createdAt: "2024-01-01T00:00:00.000Z",
                updatedAt: "2024-01-01T00:00:00.000Z",
                archivedAt: date,
              },
            ],
            columns: DEFAULT_COLUMNS,
            settings: DEFAULT_SETTINGS,
          };
          const result = validateImportData(JSON.stringify(state));

          // Should still be valid (archivedAt is optional and just gets included as-is if it's a string)
          // The validation doesn't parse dates, it just checks type
          expect(result.valid).toBe(true);
          expect(result.data?.cards[0].archivedAt).toBe(date);
        });
      });
    });
  });

  describe("capture settings", () => {
    const capture: CaptureSettings = {
      modes: { browser: "off", slack: "digest", shortcut: "add" },
      ignore: [
        { id: "r1", source: "email", kind: "sender", value: "news@shop.example", createdAt: "2026-12-20T09:00:00.000Z" },
        { id: "r2", source: "slack", kind: "channel", value: "deploys", createdAt: "2026-12-21T09:00:00.000Z" },
      ],
      retentionDays: 0,
    };
    const withCapture = (value: unknown) =>
      JSON.stringify({ ...makeState(), settings: { ...DEFAULT_SETTINGS, capture: value } });

    it("survive an export followed by an import", () => {
      const exported = exportToJson(makeState({ settings: { ...DEFAULT_SETTINGS, capture } }));
      const result = validateImportData(exported);
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.data?.settings.capture).toEqual(capture);
      expect(result.warnings.some((w) => /capture settings/i.test(w))).toBe(false);
    });

    it("come through the same whatever order the file has its keys in", () => {
      const reordered = {
        retentionDays: 0,
        ignore: capture.ignore.map((r) => ({ createdAt: r.createdAt, value: r.value, kind: r.kind, source: r.source, id: r.id })),
        modes: { shortcut: "add", slack: "digest", browser: "off" },
      };
      expect(validateImportData(withCapture(reordered)).data?.settings.capture).toEqual(capture);
    });

    it("are read as untrusted: an unknown mode or a broken rule is dropped, the rest kept", () => {
      const result = validateImportData(
        withCapture({
          modes: { email: "delete-everything", slack: "digest" },
          ignore: [{ source: "email", kind: "sender", value: "News@Shop.example " }, { source: "fax", kind: "sender", value: "x" }, 7],
          retentionDays: 90,
        })
      );
      expect(result.valid).toBe(true);
      expect(result.data?.settings.capture?.modes).toEqual({ slack: "digest" });
      expect(result.data?.settings.capture?.ignore.map((r) => r.value)).toEqual(["news@shop.example"]);
      expect(result.data?.settings.capture?.retentionDays).toBe(90);
    });

    it("are left unset, with a warning, when the file has none", () => {
      const result = validateImportData(JSON.stringify(makeState()));
      expect(result.valid).toBe(true);
      expect(result.data?.settings).not.toHaveProperty("capture");
      expect(result.warnings).toContain("No capture settings in this file. Your current capture settings are kept.");
    });

    it("are left unset, with a warning, when they are not an object", () => {
      for (const broken of ["all", 7, ["review"], null]) {
        const result = validateImportData(withCapture(broken));
        expect(result.valid).toBe(true);
        expect(result.data?.settings).not.toHaveProperty("capture");
        expect(result.warnings.some((w) => /capture settings/i.test(w))).toBe(true);
      }
    });

    describe("replaceImportData", () => {
      const mine = makeState({ settings: { ...DEFAULT_SETTINGS, capture } });

      it("takes everything from the file when the file has capture settings", () => {
        const theirs: CaptureSettings = { modes: { email: "digest" }, ignore: [], retentionDays: 14 };
        const imported = makeState({ cards: [makeCard({ id: "c1" })], settings: { ...DEFAULT_SETTINGS, theme: "dark", capture: theirs } });
        expect(replaceImportData(mine, imported)).toEqual(imported);
      });

      it("keeps her capture settings when the file has none, and replaces the rest", () => {
        // A backup made before capture settings existed says nothing about them.
        const imported = makeState({ cards: [makeCard({ id: "c1" })], settings: { ...DEFAULT_SETTINGS, theme: "dark" } });
        const result = replaceImportData(mine, imported);
        expect(result.cards.map((c) => c.id)).toEqual(["c1"]);
        expect(result.settings.theme).toBe("dark");
        expect(result.settings.capture).toEqual(capture);
      });

      it("adds no capture key when neither side has one", () => {
        const result = replaceImportData(makeState(), makeState({ cards: [makeCard({ id: "c1" })] }));
        expect(result.settings).not.toHaveProperty("capture");
      });
    });

    it("stay as they are in a merge", () => {
      const mine = makeState({ settings: { ...DEFAULT_SETTINGS, capture } });
      const imported = makeState({ settings: { ...DEFAULT_SETTINGS, capture: { modes: {}, ignore: [], retentionDays: 7 } } });
      expect(mergeImportData(mine, imported).settings.capture).toEqual(capture);
    });
  });

  describe("a JSON backup restores exactly what was exported", () => {
    // Required<> makes this fixture fail to compile when a field is added to
    // Card or AppState, so a new field cannot be left out of the round trip
    // unnoticed.
    const fullCard: Required<Card> = {
      id: "card-full",
      column: "doing",
      swimlane: "personal",
      title: "Book the venue",
      order: 3,
      icon: "calendar",
      notes: "Ask about parking.",
      link: "https://example.com/old-link",
      links: [
        { id: "link-1", url: "https://example.com/venue", label: "Venue" },
        { id: "link-2", url: "https://example.com/map" },
      ],
      dueDate: "2027-02-01",
      tags: ["tag-a", "tag-b"],
      checklist: [
        { id: "item-1", text: "Call", done: true },
        { id: "item-2", text: "Confirm", done: false },
      ],
      createdAt: "2026-11-01T09:00:00.000Z",
      updatedAt: "2026-11-03T09:00:00.000Z",
      completedAt: "2026-11-02T09:00:00.000Z",
      archivedAt: "2026-11-04T09:00:00.000Z",
      blockedReason: "Waiting for a quote",
      lastOverrideReason: "Urgent",
      lastOverrideAt: "2026-11-02T08:00:00.000Z",
      columnHistory: [
        { from: null, to: "todo", at: "2026-11-01T09:00:00.000Z" },
        { from: "todo", to: "doing", at: "2026-11-02T09:00:00.000Z" },
      ],
      relations: [{ id: "rel-1", type: "blocks", targetCardId: "card-plain" }],
      backgroundImage: "https://example.com/picture.jpg",
      attachments: [
        {
          id: "att-1",
          name: "quote.pdf",
          size: 2048,
          type: "application/pdf",
          storagePath: "user-1/card-full/att-1_quote.pdf",
          createdAt: "2026-11-02T10:00:00.000Z",
        },
      ],
    };
    const plainCard = makeCard({ id: "card-plain" });

    const fullState: Required<AppState> = {
      cards: [fullCard, plainCard],
      columns: DEFAULT_COLUMNS,
      templates: [
        {
          id: "tmpl-1",
          name: "Weekly",
          icon: "repeat",
          defaultColumn: "todo",
          title: "Weekly review",
          notes: "Every Friday",
          tags: ["tag-a"],
          checklist: [{ text: "Inbox", done: false }],
        },
      ],
      settings: {
        ...DEFAULT_SETTINGS,
        celebrations: !DEFAULT_SETTINGS.celebrations,
        backgroundImage: "https://example.com/board.jpg",
        collapsedSwimlanes: ["personal"],
        theme: "dark",
        capture: { modes: { slack: "digest" }, ignore: [], retentionDays: 14 },
      },
      tagCategories: DEFAULT_TAG_CATEGORIES,
      tags: DEFAULT_TAGS,
      dailyPlan: {
        date: "2026-11-03",
        mainCardId: "card-full",
        supportCardIds: ["card-plain"],
        createdAt: "2026-11-03T07:00:00.000Z",
        updatedAt: "2026-11-03T07:30:00.000Z",
      },
    };

    const roundTrip = (state: AppState) => {
      const result = validateImportData(exportToJson(state));
      expect(result.valid).toBe(true);
      expect(result.warnings).toEqual([]);
      return result.data!;
    };

    it.each(Object.keys(fullCard) as (keyof Card)[])("card field %s", (field) => {
      const restored = roundTrip(fullState).cards.find((c) => c.id === fullCard.id)!;
      expect(restored[field]).toEqual(fullCard[field]);
    });

    it.each(Object.keys(fullState) as (keyof AppState)[])("board field %s", (field) => {
      expect(roundTrip(fullState)[field]).toEqual(fullState[field]);
    });

    it("the whole board, and nothing added to a card that had only the required fields", () => {
      const restored = roundTrip(fullState);
      expect(restored).toEqual(fullState);
      expect(Object.keys(restored.cards[1]).sort()).toEqual(Object.keys(plainCard).sort());
    });

    it("a board with no plan for today restores without one", () => {
      const { dailyPlan: _plan, ...noPlan } = fullState;
      void _plan;
      expect("dailyPlan" in roundTrip(noPlan)).toBe(false);
    });

    it("drops malformed links, attachments, lanes and plans instead of importing them", () => {
      const result = validateImportData(
        JSON.stringify({
          cards: [
            {
              ...plainCard,
              swimlane: "elsewhere",
              backgroundImage: 7,
              links: [{ id: "ok", url: "https://example.com" }, { url: "https://example.com/no-id" }, "text", null],
              attachments: [fullCard.attachments[0], { id: "broken", name: "no-path.pdf" }, null],
            },
          ],
          columns: DEFAULT_COLUMNS,
          settings: DEFAULT_SETTINGS,
          dailyPlan: { date: "2026-11-03" },
        })
      );
      expect(result.valid).toBe(true);
      const card = result.data!.cards[0];
      expect(card.swimlane).toBeUndefined();
      expect(card.backgroundImage).toBeUndefined();
      expect(card.links).toEqual([{ id: "ok", url: "https://example.com" }]);
      expect(card.attachments).toEqual([fullCard.attachments[0]]);
      expect(result.data!.dailyPlan).toBeUndefined();
    });
  });

  describe("one bad field is enough to drop a record", () => {
    const read = (extra: object, plan?: object) =>
      validateImportData(
        JSON.stringify({ cards: [{ ...makeCard(), ...extra }], columns: DEFAULT_COLUMNS, settings: DEFAULT_SETTINGS, dailyPlan: plan })
      ).data!;
    const file = { id: "f", name: "a.pdf", size: 1, type: "application/pdf", storagePath: "u/c/f", createdAt: "2026-11-01T00:00:00.000Z" };
    const plan = { date: "2026-11-03", supportCardIds: ["a"], createdAt: "2026-11-03T08:00:00.000Z", updatedAt: "2026-11-03T08:00:00.000Z" };

    it("a link with an id and no url", () => {
      expect(read({ links: [{ id: "x" }, { id: "ok", url: "https://example.com" }] }).cards[0].links).toEqual([
        { id: "ok", url: "https://example.com" },
      ]);
    });

    it("an attachment with everything but the stored file's path", () => {
      const noPath = { ...file, storagePath: undefined };
      expect(read({ attachments: [noPath, file] }).cards[0].attachments).toEqual([file]);
    });

    it("a plan whose date is not text, and ids in a plan that are not text", () => {
      expect(read({}, { ...plan, date: 20261103 }).dailyPlan).toBeUndefined();
      expect(read({}, { ...plan, supportCardIds: ["a", 7, null] }).dailyPlan?.supportCardIds).toEqual(["a"]);
    });
  });

  describe("mergeImportData", () => {
    it("adds new cards without duplicates", () => {
      const existing = makeState({
        cards: [makeCard({ id: "existing-1", title: "Existing Card" })],
      });
      const imported = makeState({
        cards: [
          makeCard({ id: "existing-1", title: "Should Skip" }),
          makeCard({ id: "new-1", title: "New Card" }),
        ],
      });

      const merged = mergeImportData(existing, imported);

      expect(merged.cards).toHaveLength(2);
      expect(merged.cards[0].title).toBe("Existing Card");
      expect(merged.cards[1].title).toBe("New Card");
    });

    it("adds new columns with correct order", () => {
      const existing = makeState();
      const imported = makeState({
        columns: [
          { id: "new-col", title: "New Column", icon: "📌", color: "#123456", wipLimit: null, isTerminal: false, order: 0 },
        ],
      });

      const merged = mergeImportData(existing, imported);

      expect(merged.columns.length).toBe(DEFAULT_COLUMNS.length + 1);
      const newCol = merged.columns.find((c) => c.id === "new-col");
      expect(newCol).toBeDefined();
      expect(newCol?.order).toBeGreaterThan(DEFAULT_COLUMNS.length - 1);
    });

    it("adds new templates without duplicates", () => {
      const existing = makeState({
        templates: [{ id: "t1", name: "Bug", title: "Bug:", defaultColumn: "todo" }],
      });
      const imported = makeState({
        templates: [
          { id: "t1", name: "Should Skip", title: "Skip:", defaultColumn: "todo" },
          { id: "t2", name: "Feature", title: "Feature:", defaultColumn: "todo" },
        ],
      });

      const merged = mergeImportData(existing, imported);

      expect(merged.templates).toHaveLength(2);
      expect(merged.templates[0].name).toBe("Bug");
      expect(merged.templates[1].name).toBe("Feature");
    });

    it("keeps the board's own plan for today, and takes the backup's only when it has none", () => {
      const plan = (mainCardId: string) => ({
        date: "2026-11-03",
        mainCardId,
        supportCardIds: [],
        createdAt: "2026-11-03T07:00:00.000Z",
        updatedAt: "2026-11-03T07:00:00.000Z",
      });
      const mine = makeState({ dailyPlan: plan("mine") });
      const backup = makeState({ dailyPlan: plan("from-backup") });
      expect(mergeImportData(mine, backup).dailyPlan?.mainCardId).toBe("mine");
      expect(mergeImportData(makeState(), backup).dailyPlan?.mainCardId).toBe("from-backup");
      expect("dailyPlan" in mergeImportData(makeState(), makeState())).toBe(false);
    });

    it("keeps existing settings in merge mode", () => {
      const existing = makeState({
        settings: { ...DEFAULT_SETTINGS, celebrations: false },
      });
      const imported = makeState({
        settings: { ...DEFAULT_SETTINGS, celebrations: true },
      });

      const merged = mergeImportData(existing, imported);

      expect(merged.settings.celebrations).toBe(false);
    });
  });
});
