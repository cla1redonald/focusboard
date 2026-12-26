import React from "react";
import { nanoid } from "nanoid";
import type { AppState, Card, CardRelation, CardTemplate, Column, ColumnId, ColumnTransition, DailyPlan, RelationType, Settings, SwimlaneId, Tag, TagCategory } from "./types";
import { debouncedSaveState, flushSaveState, loadState, setStorageUserId } from "./storage";
import { DEFAULT_COLUMNS, DEFAULT_SETTINGS, DEFAULT_TAG_CATEGORIES, DEFAULT_TAGS } from "./constants";
import { nowIso, suggestEmojiForTitle, suggestTagsForTitle } from "./utils";
import { calculateAutoPriority } from "./urgency";
import { cancelPendingSaveToSupabase, debouncedSaveToSupabase, flushSaveToSupabase, loadStateFromSupabase, subscribeToBoardChanges, type NonCardState } from "./sync";
import { supabase } from "./supabase";
import { isDemoMode, hasSeededDemo, markDemoSeeded, getDemoCards } from "./demoMode";

const MAX_HISTORY = 50;

function getReciprocalType(type: RelationType): RelationType {
  switch (type) {
    case "blocks":
      return "blocked-by";
    case "blocked-by":
      return "blocks";
    case "parent":
      return "child";
    case "child":
      return "parent";
    case "related":
      return "related";
  }
}

type Action =
  | { type: "ADD_CARD"; column: ColumnId; title: string; swimlane?: SwimlaneId }
  | { type: "ADD_CARD_WITH_DATA"; column: ColumnId; title: string; swimlane: SwimlaneId; data: { tags?: string[]; dueDate?: string; notes?: string; id?: string } }
  | { type: "ADD_CARD_FROM_TEMPLATE"; templateId: string; swimlane?: SwimlaneId }
  | { type: "UPDATE_CARD"; card: Card }
  | { type: "DELETE_CARD"; id: string }
  | { type: "MOVE_CARD"; id: string; to: ColumnId; toSwimlane?: SwimlaneId; patch?: Partial<Card> }
  | { type: "REORDER_CARDS"; columnId: ColumnId; cardIds: string[]; swimlane?: SwimlaneId }
  | { type: "SET_SETTINGS"; settings: Settings }
  | { type: "SET_DAILY_PLAN"; plan: DailyPlan | undefined }
  | { type: "TOGGLE_SWIMLANE_COLLAPSE"; swimlaneId: SwimlaneId }
  | { type: "ADD_COLUMN"; column: Omit<Column, "id" | "order"> }
  | { type: "UPDATE_COLUMN"; column: Column }
  | { type: "DELETE_COLUMN"; id: ColumnId; migrateCardsTo?: ColumnId }
  | { type: "REORDER_COLUMNS"; columns: Column[] }
  | { type: "ADD_TEMPLATE"; template: Omit<CardTemplate, "id"> }
  | { type: "UPDATE_TEMPLATE"; template: CardTemplate }
  | { type: "DELETE_TEMPLATE"; id: string }
  | { type: "ADD_RELATION"; cardId: string; targetCardId: string; relationType: RelationType }
  | { type: "REMOVE_RELATION"; cardId: string; relationId: string }
  | { type: "ADD_TAG"; tag: Omit<Tag, "id"> }
  | { type: "UPDATE_TAG"; tag: Tag }
  | { type: "DELETE_TAG"; id: string }
  | { type: "ADD_TAG_CATEGORY"; category: Omit<TagCategory, "id" | "order"> }
  | { type: "UPDATE_TAG_CATEGORY"; category: TagCategory }
  | { type: "DELETE_TAG_CATEGORY"; id: string }
  | { type: "REORDER_TAG_CATEGORIES"; categories: TagCategory[] }
  | { type: "IMPORT_STATE"; state: AppState }
  | { type: "LOAD_CLOUD_STATE"; state: AppState }
  | { type: "APPLY_REMOTE_CARDS"; upserts: Card[]; removes: string[] }
  | { type: "APPLY_REMOTE_BOARD"; board: NonCardState }
  | { type: "APPLY_AUTO_PRIORITIES" }
  | { type: "ARCHIVE_CARD"; id: string }
  | { type: "UNARCHIVE_CARD"; id: string; toColumn: ColumnId }
  | { type: "AUTO_ARCHIVE_CARDS" }
  | { type: "UNDO" }
  | { type: "REDO" };

type HistoryState = {
  past: AppState[];
  present: AppState;
  future: AppState[];
};

function appReducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "ADD_CARD": {
      const now = nowIso();
      const swimlane = action.swimlane ?? "work";
      const initialTransition: ColumnTransition = {
        from: null,
        to: action.column,
        at: now,
      };
      // New cards go to top (order 0), shift existing cards in same column AND swimlane
      const shiftedCards = state.cards.map((c) =>
        c.column === action.column && (c.swimlane ?? "work") === swimlane
          ? { ...c, order: (c.order ?? 0) + 1 }
          : c
      );

      // Smart suggestions based on title keywords
      const suggestedEmoji = suggestEmojiForTitle(action.title);
      const availableTagIds = state.tags.map((t) => t.id);
      const suggestedTags = suggestTagsForTitle(action.title, availableTagIds);

      const card: Card = {
        id: nanoid(),
        column: action.column,
        swimlane,
        title: action.title.trim(),
        order: 0,
        createdAt: now,
        updatedAt: now,
        icon: suggestedEmoji,
        tags: suggestedTags,
        checklist: [],
        columnHistory: [initialTransition],
      };
      return { ...state, cards: [card, ...shiftedCards] };
    }

    case "ADD_CARD_WITH_DATA": {
      const now = nowIso();
      const { column, title, swimlane, data } = action;
      // A capture passes the id its card must have, so accepting the same suggestion twice adds one card.
      if (data.id && state.cards.some((c) => c.id === data.id)) return state;
      const initialTransition: ColumnTransition = {
        from: null,
        to: column,
        at: now,
      };

      // New cards go to top (order 0), shift existing cards in same column AND swimlane
      const shiftedCards = state.cards.map((c) =>
        c.column === column && (c.swimlane ?? "work") === swimlane
          ? { ...c, order: (c.order ?? 0) + 1 }
          : c
      );

      // Use provided tags, or fall back to smart suggestions
      const suggestedEmoji = suggestEmojiForTitle(title);
      const availableTagIds = state.tags.map((t) => t.id);
      const finalTags = data.tags?.length
        ? data.tags.filter((t) => availableTagIds.includes(t))
        : suggestTagsForTitle(title, availableTagIds);

      const newCard: Card = {
        id: data.id ?? nanoid(),
        column,
        swimlane,
        title: title.trim(),
        order: 0,
        createdAt: now,
        updatedAt: now,
        icon: suggestedEmoji,
        tags: finalTags,
        checklist: [],
        columnHistory: [initialTransition],
        dueDate: data.dueDate,
        notes: data.notes,
      };
      return { ...state, cards: [newCard, ...shiftedCards] };
    }

    case "UPDATE_CARD": {
      return {
        ...state,
        cards: state.cards.map((c) =>
          c.id === action.card.id ? { ...action.card, updatedAt: nowIso() } : c
        ),
      };
    }
    case "DELETE_CARD": {
      const deletedId = action.id;
      const now = nowIso();
      return {
        ...state,
        cards: state.cards
          .filter((c) => c.id !== deletedId)
          .map((c) => {
            // Remove any relations pointing to deleted card
            if (c.relations?.some((r) => r.targetCardId === deletedId)) {
              return {
                ...c,
                relations: c.relations.filter((r) => r.targetCardId !== deletedId),
                updatedAt: now,
              };
            }
            return c;
          }),
      };
    }
    case "MOVE_CARD": {
      const now = nowIso();
      const toColumn = state.columns.find((col) => col.id === action.to);
      const isTerminal = toColumn?.isTerminal ?? false;
      const movingCard = state.cards.find((c) => c.id === action.id);
      const fromColumn = movingCard?.column;
      const fromSwimlane = movingCard?.swimlane ?? "work";
      const toSwimlane = action.toSwimlane ?? fromSwimlane;

      // Find minimum order in destination so moved card sorts first without
      // touching existing cards (preserves references for React.memo).
      let minOrder = 0;
      for (const c of state.cards) {
        if (c.id !== action.id && c.column === action.to && (c.swimlane ?? "work") === toSwimlane) {
          const o = c.order ?? 0;
          if (o < minOrder) minOrder = o;
        }
      }

      // Single pass: only the moved card gets a new object; all others returned by reference
      const newCards = state.cards.map((c) => {
        if (c.id === action.id) {
          const transition: ColumnTransition = {
            from: fromColumn ?? null,
            to: action.to,
            at: now,
          };
          return {
            ...c,
            column: action.to,
            swimlane: toSwimlane,
            order: minOrder - 1,
            ...action.patch,
            updatedAt: now,
            columnHistory: [...(c.columnHistory ?? []), transition],
            completedAt: isTerminal ? now : c.completedAt,
          };
        }
        return c; // Unchanged — preserves reference for React.memo
      });

      return { ...state, cards: newCards };
    }
    case "REORDER_CARDS": {
      const { columnId, cardIds, swimlane } = action;
      const targetSwimlane = swimlane ?? "work";
      const now = nowIso();
      return {
        ...state,
        cards: state.cards.map((c) => {
          // Only reorder cards in the same column AND swimlane
          if (c.column !== columnId || (c.swimlane ?? "work") !== targetSwimlane) return c;
          const newOrder = cardIds.indexOf(c.id);
          if (newOrder === -1) return c;
          return { ...c, order: newOrder, updatedAt: now };
        }),
      };
    }
    case "SET_SETTINGS":
      return { ...state, settings: action.settings };

    case "SET_DAILY_PLAN":
      return { ...state, dailyPlan: action.plan };

    case "TOGGLE_SWIMLANE_COLLAPSE": {
      const { swimlaneId } = action;
      const collapsed = state.settings.collapsedSwimlanes ?? [];
      const isCollapsed = collapsed.includes(swimlaneId);
      return {
        ...state,
        settings: {
          ...state.settings,
          collapsedSwimlanes: isCollapsed
            ? collapsed.filter((id) => id !== swimlaneId)
            : [...collapsed, swimlaneId],
        },
      };
    }

    case "ADD_COLUMN": {
      const newColumn: Column = {
        ...action.column,
        id: nanoid(),
        order: state.columns.length,
      };
      return { ...state, columns: [...state.columns, newColumn] };
    }

    case "UPDATE_COLUMN": {
      return {
        ...state,
        columns: state.columns.map((c) =>
          c.id === action.column.id ? action.column : c
        ),
      };
    }

    case "DELETE_COLUMN": {
      const targetColumn = action.migrateCardsTo;
      const updatedCards = targetColumn
        ? state.cards.map((c) =>
            c.column === action.id
              ? { ...c, column: targetColumn, updatedAt: nowIso() }
              : c
          )
        : state.cards.filter((c) => c.column !== action.id);

      const remainingColumns = state.columns
        .filter((c) => c.id !== action.id)
        .map((c, idx) => ({ ...c, order: idx }));

      return { ...state, cards: updatedCards, columns: remainingColumns };
    }

    case "REORDER_COLUMNS": {
      return {
        ...state,
        columns: action.columns.map((c, idx) => ({ ...c, order: idx })),
      };
    }

    case "ADD_TEMPLATE": {
      const newTemplate: CardTemplate = {
        ...action.template,
        id: nanoid(),
      };
      return { ...state, templates: [...state.templates, newTemplate] };
    }

    case "UPDATE_TEMPLATE": {
      return {
        ...state,
        templates: state.templates.map((t) =>
          t.id === action.template.id ? action.template : t
        ),
      };
    }

    case "DELETE_TEMPLATE": {
      return {
        ...state,
        templates: state.templates.filter((t) => t.id !== action.id),
      };
    }

    case "ADD_CARD_FROM_TEMPLATE": {
      const template = state.templates.find((t) => t.id === action.templateId);
      if (!template) return state;

      const now = nowIso();
      const swimlane = action.swimlane ?? "work";
      const initialTransition: ColumnTransition = {
        from: null,
        to: template.defaultColumn,
        at: now,
      };

      // Shift existing cards in same column AND swimlane
      const shiftedCards = state.cards.map((c) =>
        c.column === template.defaultColumn && (c.swimlane ?? "work") === swimlane
          ? { ...c, order: (c.order ?? 0) + 1 }
          : c
      );

      const card: Card = {
        id: nanoid(),
        column: template.defaultColumn,
        swimlane,
        title: template.title,
        order: 0,
        icon: template.icon,
        notes: template.notes,
        tags: template.tags ? [...template.tags] : [],
        checklist: template.checklist
          ? template.checklist.map((item) => ({
              id: nanoid(),
              text: item.text,
              done: item.done,
            }))
          : [],
        createdAt: now,
        updatedAt: now,
        columnHistory: [initialTransition],
      };
      return { ...state, cards: [card, ...shiftedCards] };
    }

    case "ADD_RELATION": {
      const { cardId, targetCardId, relationType } = action;
      if (cardId === targetCardId) return state; // Can't relate to self

      // Check if target exists
      if (!state.cards.some((c) => c.id === targetCardId)) return state;

      const now = nowIso();
      const relationId = nanoid();
      const reciprocalId = nanoid();
      const reciprocalType = getReciprocalType(relationType);

      const newRelation: CardRelation = {
        id: relationId,
        type: relationType,
        targetCardId,
      };

      const reciprocalRelation: CardRelation = {
        id: reciprocalId,
        type: reciprocalType,
        targetCardId: cardId,
      };

      return {
        ...state,
        cards: state.cards.map((c) => {
          if (c.id === cardId) {
            // Check if relation already exists
            const existing = c.relations?.some(
              (r) => r.targetCardId === targetCardId && r.type === relationType
            );
            if (existing) return c;
            return {
              ...c,
              relations: [...(c.relations ?? []), newRelation],
              updatedAt: now,
            };
          }
          if (c.id === targetCardId) {
            // Check if reciprocal already exists
            const existing = c.relations?.some(
              (r) => r.targetCardId === cardId && r.type === reciprocalType
            );
            if (existing) return c;
            return {
              ...c,
              relations: [...(c.relations ?? []), reciprocalRelation],
              updatedAt: now,
            };
          }
          return c;
        }),
      };
    }

    case "REMOVE_RELATION": {
      const { cardId, relationId } = action;
      const now = nowIso();

      // Find the relation to remove
      const sourceCard = state.cards.find((c) => c.id === cardId);
      const relation = sourceCard?.relations?.find((r) => r.id === relationId);
      if (!relation) return state;

      const reciprocalType = getReciprocalType(relation.type);

      return {
        ...state,
        cards: state.cards.map((c) => {
          if (c.id === cardId) {
            return {
              ...c,
              relations: c.relations?.filter((r) => r.id !== relationId) ?? [],
              updatedAt: now,
            };
          }
          if (c.id === relation.targetCardId) {
            // Remove reciprocal relation
            return {
              ...c,
              relations:
                c.relations?.filter(
                  (r) => !(r.targetCardId === cardId && r.type === reciprocalType)
                ) ?? [],
              updatedAt: now,
            };
          }
          return c;
        }),
      };
    }

    case "ADD_TAG": {
      const newTag: Tag = {
        ...action.tag,
        id: nanoid(),
      };
      return { ...state, tags: [...state.tags, newTag] };
    }

    case "UPDATE_TAG": {
      return {
        ...state,
        tags: state.tags.map((t) =>
          t.id === action.tag.id ? action.tag : t
        ),
      };
    }

    case "DELETE_TAG": {
      // Remove tag from all cards that have it
      const updatedCards = state.cards.map((c) => {
        if (c.tags?.includes(action.id)) {
          return {
            ...c,
            tags: c.tags.filter((t) => t !== action.id),
            updatedAt: nowIso(),
          };
        }
        return c;
      });
      return {
        ...state,
        tags: state.tags.filter((t) => t.id !== action.id),
        cards: updatedCards,
      };
    }

    case "ADD_TAG_CATEGORY": {
      const newCategory: TagCategory = {
        ...action.category,
        id: nanoid(),
        order: state.tagCategories.length,
      };
      return { ...state, tagCategories: [...state.tagCategories, newCategory] };
    }

    case "UPDATE_TAG_CATEGORY": {
      return {
        ...state,
        tagCategories: state.tagCategories.map((c) =>
          c.id === action.category.id ? action.category : c
        ),
      };
    }

    case "DELETE_TAG_CATEGORY": {
      // Delete all tags in this category and remove from cards
      const tagsToDelete = state.tags.filter((t) => t.categoryId === action.id).map((t) => t.id);
      const updatedCards = state.cards.map((c) => {
        if (c.tags?.some((t) => tagsToDelete.includes(t))) {
          return {
            ...c,
            tags: c.tags.filter((t) => !tagsToDelete.includes(t)),
            updatedAt: nowIso(),
          };
        }
        return c;
      });
      const remainingCategories = state.tagCategories
        .filter((c) => c.id !== action.id)
        .map((c, idx) => ({ ...c, order: idx }));
      return {
        ...state,
        tagCategories: remainingCategories,
        tags: state.tags.filter((t) => t.categoryId !== action.id),
        cards: updatedCards,
      };
    }

    case "REORDER_TAG_CATEGORIES": {
      return {
        ...state,
        tagCategories: action.categories.map((c, idx) => ({ ...c, order: idx })),
      };
    }

    case "IMPORT_STATE": {
      return action.state;
    }

    // The board as the server has it, loaded at startup. Same result as
    // IMPORT_STATE; historyReducer treats it differently (never undoable).
    case "LOAD_CLOUD_STATE": {
      return action.state;
    }

    // External per-card changes (realtime from the cards table, or
    // accept-theirs conflict resolution after a CAS miss). Replaces matching
    // local cards wholesale and appends cards we've never seen — board
    // position is governed by each card's column/order fields, not array
    // position.
    case "APPLY_REMOTE_CARDS": {
      const removeSet = new Set(action.removes);
      const upsertById = new Map(action.upserts.map((c) => [c.id, c]));
      const kept = state.cards
        .filter((c) => !removeSet.has(c.id))
        .map((c) => upsertById.get(c.id) ?? c);
      const existingIds = new Set(state.cards.map((c) => c.id));
      const added = action.upserts.filter((c) => !existingIds.has(c.id));
      return { ...state, cards: [...added, ...kept] };
    }

    // External non-card board state (settings, columns, tags, templates,
    // daily plan) from app_state realtime — local cards are untouched.
    case "APPLY_REMOTE_BOARD": {
      return { ...action.board, cards: state.cards };
    }

    case "APPLY_AUTO_PRIORITIES": {
      // Only apply if the setting is enabled
      if (!state.settings.autoPriorityFromDueDate) return state;

      const now = nowIso();
      let hasChanges = false;

      const updatedCards = state.cards.map((card) => {
        const priorityTagId = calculateAutoPriority(card, card.tags ?? []);
        if (!priorityTagId) return card;

        hasChanges = true;
        return {
          ...card,
          tags: [...(card.tags ?? []), priorityTagId],
          updatedAt: now,
        };
      });

      if (!hasChanges) return state;
      return { ...state, cards: updatedCards };
    }

    case "ARCHIVE_CARD": {
      const card = state.cards.find((c) => c.id === action.id);
      if (!card) return state;

      // Idempotency: if already archived, return unchanged state
      if (card.archivedAt) return state;

      const archiveNow = nowIso();
      return {
        ...state,
        cards: state.cards.map((c) =>
          c.id === action.id
            ? { ...c, archivedAt: archiveNow, updatedAt: archiveNow }
            : c
        ),
      };
    }

    case "UNARCHIVE_CARD": {
      const unarchiveNow = nowIso();
      const targetColumn = state.columns.find((col) => col.id === action.toColumn);
      if (!targetColumn) return state;

      // Shift existing cards in target column to make room at top
      const shiftedCards = state.cards.map((c) =>
        c.column === action.toColumn && !c.archivedAt
          ? { ...c, order: (c.order ?? 0) + 1 }
          : c
      );

      const transition: ColumnTransition = {
        from: null, // "from archive" - null signals non-column origin
        to: action.toColumn,
        at: unarchiveNow,
      };

      return {
        ...state,
        cards: shiftedCards.map((c) =>
          c.id === action.id
            ? {
                ...c,
                archivedAt: undefined,
                column: action.toColumn,
                order: 0,
                updatedAt: unarchiveNow,
                completedAt: targetColumn.isTerminal ? c.completedAt : undefined,
                columnHistory: [...(c.columnHistory ?? []), transition],
              }
            : c
        ),
      };
    }

    case "AUTO_ARCHIVE_CARDS": {
      if (!state.settings.autoArchive) return state;

      const autoNow = new Date();
      const currentMonth = autoNow.getMonth();
      const currentYear = autoNow.getFullYear();

      const terminalColumnIds = new Set(
        state.columns.filter((c) => c.isTerminal).map((c) => c.id)
      );

      let autoHasChanges = false;
      const archiveTimestamp = nowIso();

      const autoUpdatedCards = state.cards.map((card) => {
        // Skip already archived cards
        if (card.archivedAt) return card;

        // Only archive cards in terminal columns
        if (!terminalColumnIds.has(card.column)) return card;

        // Only archive cards completed in a PREVIOUS month
        if (!card.completedAt) return card;

        const completedDate = new Date(card.completedAt);
        const completedMonth = completedDate.getMonth();
        const completedYear = completedDate.getFullYear();

        // Is the completion date in a previous calendar month?
        if (
          completedYear < currentYear ||
          (completedYear === currentYear && completedMonth < currentMonth)
        ) {
          autoHasChanges = true;
          return {
            ...card,
            archivedAt: archiveTimestamp,
            updatedAt: archiveTimestamp,
          };
        }

        return card;
      });

      if (!autoHasChanges) return state;
      return { ...state, cards: autoUpdatedCards };
    }

    default:
      return state;
  }
}

/**
 * JSON with object keys sorted, for comparing values. The server stores cards
 * as jsonb, which does not keep key order, so a card that comes back from our
 * own save has the same values in a different order.
 */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v
  );
}

const sameValue = (a: unknown, b: unknown): boolean => stableJson(a) === stableJson(b);

/** Copies onto `target` only the top-level fields in which `after` differs from `before`. */
function applyFieldChanges<T extends object>(target: T, before: T, after: T): T {
  const out = { ...target } as Record<string, unknown>;
  const from = before as Record<string, unknown>;
  const to = after as Record<string, unknown>;
  for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
    if (sameValue(from[key], to[key])) continue;
    if (key in to) out[key] = to[key];
    else delete out[key];
  }
  return out as T;
}

function boardOf(state: AppState): NonCardState {
  const board: Partial<AppState> = { ...state };
  delete board.cards;
  return board as NonCardState;
}

// Changes from the server (another device, the API, an agent) are not steps
// the user took, so they never become undo steps. They are folded into every
// state in the undo history instead. Saving is a diff against the server:
// without this, undoing a later local step would restore a state from before
// the remote change, and the save would delete the remote card or revert the
// remote edit.
//
// Three rules keep the user's own undo steps intact while doing so:
//   1. An echo of our own save (the same values as the board shows now) is not
//      folded in, or the step that was just saved could not be undone.
//   2. A late echo (the same values as an earlier state in the history) is
//      dropped altogether: the board has moved on since that save.
//   3. A real remote edit is folded in field by field. Only the fields the
//      remote edit changed are copied into earlier states, so an unrelated
//      local edit to the same card can still be undone.

function applyRemoteCards(history: HistoryState, action: Extract<Action, { type: "APPLY_REMOTE_CARDS" }>): HistoryState {
  const { past, present, future } = history;
  const snapshots = [...past, ...future];
  const presentById = new Map(present.cards.map((c) => [c.id, c]));
  const inSnapshots = (id: string) => snapshots.some((s) => s.cards.some((c) => c.id === id));

  const forPresent: Card[] = [];
  const edits: { before: Card | undefined; after: Card; isNew: boolean }[] = [];
  for (const card of action.upserts) {
    const current = presentById.get(card.id);
    if (current && sameValue(current, card)) {
      forPresent.push(card); // rule 1
      continue;
    }
    const lateEcho = snapshots.some((s) => {
      const earlier = s.cards.find((c) => c.id === card.id);
      return earlier !== undefined && sameValue(earlier, card);
    });
    if (lateEcho) continue; // rule 2
    forPresent.push(card);
    edits.push({ before: current, after: card, isNew: !current && !inSnapshots(card.id) });
  }

  const removeSet = new Set(action.removes);
  const fold = (state: AppState): AppState => {
    let cards = state.cards.filter((c) => !removeSet.has(c.id));
    let changed = cards.length !== state.cards.length;
    for (const edit of edits) {
      const index = cards.findIndex((c) => c.id === edit.after.id);
      if (index >= 0) {
        const existing = cards[index]!;
        cards = [...cards];
        cards[index] = edit.before ? applyFieldChanges(existing, edit.before, edit.after) : edit.after; // rule 3
        changed = true;
      } else if (edit.isNew) {
        // A card this client has never held: it belongs in every state. A card
        // that is missing here because the user created or deleted it locally
        // stays missing, so that step can still be undone.
        cards = [edit.after, ...cards];
        changed = true;
      }
    }
    return changed ? { ...state, cards } : state;
  };

  const touchesPresent = forPresent.length > 0 || action.removes.some((id) => presentById.has(id));
  const newPresent = touchesPresent
    ? appReducer(present, { type: "APPLY_REMOTE_CARDS", upserts: forPresent, removes: action.removes })
    : present;
  const newPast = past.map(fold);
  const newFuture = future.map(fold);
  const historyChanged = newPast.some((s, i) => s !== past[i]) || newFuture.some((s, i) => s !== future[i]);
  if (!touchesPresent && !historyChanged) return history;
  return { past: newPast, present: newPresent, future: newFuture };
}

function applyRemoteBoard(history: HistoryState, action: Extract<Action, { type: "APPLY_REMOTE_BOARD" }>): HistoryState {
  const { past, present, future } = history;
  const current = boardOf(present);
  if (sameValue(current, action.board)) {
    return { past, present: appReducer(present, action), future }; // rule 1
  }
  if ([...past, ...future].some((s) => sameValue(boardOf(s), action.board))) return history; // rule 2
  const fold = (state: AppState): AppState => ({
    ...applyFieldChanges(boardOf(state), current, action.board), // rule 3
    cards: state.cards,
  });
  return { past: past.map(fold), present: appReducer(present, action), future: future.map(fold) };
}

function historyReducer(historyState: HistoryState, action: Action): HistoryState {
  const { past, present, future } = historyState;

  if (action.type === "UNDO") {
    if (past.length === 0) return historyState;
    const previous = past[past.length - 1];
    const newPast = past.slice(0, past.length - 1);
    return {
      past: newPast,
      present: previous,
      future: [present, ...future],
    };
  }

  if (action.type === "REDO") {
    if (future.length === 0) return historyState;
    const next = future[0];
    const newFuture = future.slice(1);
    return {
      past: [...past, present],
      present: next,
      future: newFuture,
    };
  }

  // What the server holds is not a step the user took, so it must never be
  // undoable. Saving is a diff against the server: undoing back to a state
  // from before the cloud load would send a delete for every card that state
  // lacks.
  if (action.type === "LOAD_CLOUD_STATE") {
    return { past: [], present: action.state, future: [] };
  }

  if (action.type === "APPLY_REMOTE_CARDS") return applyRemoteCards(historyState, action);
  if (action.type === "APPLY_REMOTE_BOARD") return applyRemoteBoard(historyState, action);

  // For all other actions, apply to present and add to history
  const newPresent = appReducer(present, action);

  // If state didn't change, don't add to history
  if (newPresent === present) return historyState;

  return {
    past: [...past, present].slice(-MAX_HISTORY),
    present: newPresent,
    future: [], // Clear future on new action
  };
}

function initHistory(initialState: AppState): HistoryState {
  return {
    past: [],
    present: initialState,
    future: [],
  };
}

export function useAppState(userId?: string | null) {
  // Set storage userId BEFORE loading state to ensure user-scoped keys
  // This fixes the race condition where loadState ran before userId was set
  if (userId !== undefined) {
    setStorageUserId(userId);
  }

  const [historyState, dispatch] = React.useReducer(
    historyReducer,
    undefined,
    () => {
      // If userId is null (logged in but no ID yet), return empty state
      // This prevents loading global localStorage data for wrong user
      if (userId === null) {
        return initHistory({
          cards: [],
          columns: DEFAULT_COLUMNS,
          templates: [],
          settings: DEFAULT_SETTINGS,
          tagCategories: DEFAULT_TAG_CATEGORIES,
          tags: DEFAULT_TAGS,
        });
      }
      const loaded = loadState();
      // Demo mode seeds example cards once so first-time visitors land on
      // a populated board instead of an empty one. Skipped after the seed
      // flag is set, so a user playing with the demo doesn't have their
      // edits reverted on reload.
      if (isDemoMode() && loaded.cards.length === 0 && !hasSeededDemo()) {
        markDemoSeeded();
        return initHistory({ ...loaded, cards: getDemoCards() });
      }
      return initHistory(loaded);
    }
  );

  const { present: state, past, future } = historyState;

  // Track if we've loaded from cloud to avoid overwriting
  const hasLoadedFromCloud = React.useRef(false);
  // Cloud saves are gated on this — see the comment in the save effect.
  const cloudLoadAttempted = React.useRef(false);
  // True once `state` is the board as stored (read from the cloud, or there is
  // no cloud). Until then settings may be this device's older copy or defaults.
  const [cloudLoaded, setCloudLoaded] = React.useState(() => !supabase);

  // Load from Supabase on startup (if logged in)
  React.useEffect(() => {
    if (!supabase) {
      // No cloud → mark load "complete" so saves to localStorage proceed
      // without ever being gated by a cloud load that will never happen.
      cloudLoadAttempted.current = true;
      return;
    }
    let isMounted = true;

    const loadFromCloud = async () => {
      const cloudState = await loadStateFromSupabase();
      // Check isMounted to prevent update after unmount (memory leak fix)
      if (!isMounted) return;
      if (cloudState && !hasLoadedFromCloud.current) {
        hasLoadedFromCloud.current = true;
        dispatch({ type: "LOAD_CLOUD_STATE", state: cloudState });
        setCloudLoaded(true);
      }
      // Mark the load attempted regardless of outcome. From this point on
      // the save effect is free to queue cloud writes. Anything that was
      // queued before (e.g. the initial empty default state from mount)
      // is discarded, otherwise it would race ahead of LOAD_CLOUD_STATE and
      // overwrite real cloud data with an empty board on every fresh
      // device sign-in.
      cancelPendingSaveToSupabase();
      cloudLoadAttempted.current = true;
    };

    void loadFromCloud();
    return () => { isMounted = false; };
  }, []);

  // Subscribe to real-time changes from Supabase. Cards arrive as per-card
  // upserts/removes from the cards table; non-card board state arrives from
  // app_state. Echo filtering happens in sync.ts (by card version / blob JSON
  // comparison), so anything delivered here is a genuine external change.
  React.useEffect(() => {
    if (!supabase || !userId) return;

    const unsubscribe = subscribeToBoardChanges(userId, {
      onCards: ({ upserts, removes }) => {
        dispatch({ type: "APPLY_REMOTE_CARDS", upserts, removes });
      },
      onBoard: (board) => {
        dispatch({ type: "APPLY_REMOTE_BOARD", board });
      },
    });

    return () => {
      if (unsubscribe) unsubscribe();
    };
  }, [userId]);

  // Save to localStorage and Supabase when state changes
  React.useEffect(() => {
    debouncedSaveState(state);

    // Hold cloud writes until the initial cloud-load attempt finishes.
    // If we don't, the default empty state at mount gets queued and the
    // debounce timer eventually flushes it, wiping the cloud row. See
    // cancelPendingSaveToSupabase() in loadFromCloud.
    if (!cloudLoadAttempted.current) {
      return;
    }

    // Save to Supabase (debounced). External updates (LOAD_CLOUD_STATE from the
    // cloud load, APPLY_REMOTE_*) queue a save too — that's deliberate: the
    // save is a DIFF against the last-seen server state, so an externally
    // sourced state diffs to nothing, while re-queueing replaces any stale
    // pending state that a remote change just superseded.
    if (supabase) {
      debouncedSaveToSupabase(state);
    }
  }, [state]);

  // Flush pending saves on tab close or backgrounding
  React.useEffect(() => {
    const handlePageHide = () => {
      flushSaveState();
      flushSaveToSupabase();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushSaveState();
        flushSaveToSupabase();
      }
    };

    window.addEventListener("pagehide", handlePageHide);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  // Keyboard shortcuts for undo/redo
  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isMod = e.metaKey || e.ctrlKey;
      if (!isMod) return;

      // In a text box, Cmd+Z belongs to the browser: it undoes typing. Taking
      // it here would undo a board change the user is not looking at.
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }

      if (e.key === "z" && !e.shiftKey) {
        e.preventDefault();
        dispatch({ type: "UNDO" });
      } else if ((e.key === "z" && e.shiftKey) || e.key === "y") {
        e.preventDefault();
        dispatch({ type: "REDO" });
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  return {
    state,
    dispatch,
    canUndo: past.length > 0,
    canRedo: future.length > 0,
    cloudLoaded,
  };
}
