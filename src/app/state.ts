import React from "react";
import { nanoid } from "nanoid";
import type { AppState, Card, CardRelation, CardTemplate, Column, ColumnId, ColumnTransition, DailyPlan, RelationType, Settings, SwimlaneId, Tag, TagCategory } from "./types";
import { debouncedSaveState, flushSaveState, loadState, setStorageUserId } from "./storage";
import { DEFAULT_COLUMNS, DEFAULT_SETTINGS, DEFAULT_TAG_CATEGORIES, DEFAULT_TAGS } from "./constants";
import { nowIso, suggestEmojiForTitle, suggestTagsForTitle } from "./utils";
import { calculateAutoPriority } from "./urgency";
import { mergeRemoteChange, sameValue } from "./merge";
import { cancelPendingSaveToSupabase, debouncedSaveToSupabase, endCloudSession, flushSaveToSupabase, getSyncSeq, loadCloudState, subscribeToBoardChanges, type NonCardState } from "./sync";
import { supabase } from "./supabase";
import { isDemoMode, hasSeededDemo, markDemoSeeded, getDemoCards } from "./demoMode";
import { nextStep, publishUndoableStep } from "./undoStep";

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
  | { type: "LOAD_CLOUD_STATE"; state: AppState; seq?: number }
  | { type: "APPLY_REMOTE_CARDS"; upserts: Card[]; removes: string[]; bases?: Record<string, Card>; seq?: number }
  | { type: "APPLY_REMOTE_BOARD"; board: NonCardState; base?: NonCardState | null; seq?: number }
  | { type: "LOAD_CLOUD_CARDS"; cards: Card[]; seq: number }
  | { type: "CLOUD_LOAD_DONE"; seq: number }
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
  /**
   * The number of the last server change these states include (sync.ts,
   * "Sequence"). It is passed with every save, so a save never diffs a state
   * against server changes the state has not seen. It is not part of AppState:
   * it describes this session's view of the server and is never stored.
   */
  syncSeq: number;
  /**
   * Until a cloud load has been taken: the local state as it would be without
   * anything the user has done in this session (the stored copy, plus the
   * housekeeping the app does on its own). What differs between it and
   * `present` is the user's own work, which the load carries across. Null once
   * a load has been taken, and when there is no cloud to load from.
   */
  beforeLoad: AppState | null;
  /**
   * The number (undoStep.ts) of the action that made the step Undo would take
   * back now, when that is known: null after an undo, a redo or a cloud load.
   * A change from the server is not a step and leaves it as it is.
   */
  lastStep?: number | null;
  /**
   * How many times this session has made a change of its own (an action, an
   * undo or a redo, or a load that carried the user's work across). A change
   * from the server leaves it as it is, which is how the save effect tells
   * the two apart.
   */
  localEdits: number;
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
      // An empty id is no id: two cards must never share "".
      const givenId = data.id === "" ? undefined : data.id;
      if (givenId && state.cards.some((c) => c.id === givenId)) return state;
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
        id: givenId ?? nanoid(),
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
            // Moved out of a finishing column, the card is open again: a
            // completion date left on it would hide its due date for good.
            completedAt: isTerminal ? now : undefined,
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

    // LOAD_CLOUD_STATE, LOAD_CLOUD_CARDS, CLOUD_LOAD_DONE, APPLY_REMOTE_CARDS and
    // APPLY_REMOTE_BOARD carry what the server holds. They are handled in
    // historyReducer, which applies them to every undo state, and never get
    // here.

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

function boardOf(state: AppState): NonCardState {
  const board: Partial<AppState> = { ...state };
  delete board.cards;
  return board as NonCardState;
}

// Changes from the server (another device, the API, an agent) are not steps
// the user took, so they never become undo steps. They are folded into every
// state in the undo history as well as the present. Saving is a diff against
// the server: without this, undoing a later local step would restore a state
// from before the remote change, and the save would delete the remote card or
// revert the remote edit.
//
// sync.ts recognises the echoes of this client's own writes and drops them
// before they get this far, so nothing in this file guesses whether a change
// is an echo: what arrives is treated as a change from elsewhere.
//
// Each change comes with its base, the last version this client knew the
// server to hold, and is applied as a three-way merge (mergeRemoteChange):
// only what the server actually changed is copied in. A local edit to another
// field of the same card survives, in the present and in every undo state, so
// it can still be saved and still be undone.

function applyRemoteCards(history: HistoryState, action: Extract<Action, { type: "APPLY_REMOTE_CARDS" }>): HistoryState {
  const { past, present, future } = history;
  const bases = action.bases ?? {};
  const removeSet = new Set(action.removes);
  const holds = (state: AppState, id: string) => state.cards.some((c) => c.id === id);
  // Which states get a card they do not hold. The undo history is a timeline:
  // past, present, future. The server holds the card, so:
  //   - if no state holds it, it is new to this client and goes in all;
  //   - if no state up to the present holds it (only redo states do), the
  //     user created it here and undid that, and the server has changed it
  //     since. The server's change wins over that undo and the card goes in
  //     all states. Otherwise the card would be back on screen, and undoing
  //     any older step would land on a state without it and delete it;
  //   - a state that lacks it AFTER one that holds it lacks it because of a
  //     local delete, which the server's change has just overridden, so it
  //     takes the card too, the present included. Otherwise undoing some
  //     unrelated later step would land on a state without the card and the
  //     next save would delete it;
  //   - a state that lacks it BEFORE the first state that holds it, when
  //     that state is the present or earlier, is from before the card was
  //     created here. It is left alone, so undoing the creation still
  //     removes the card.
  const timeline = [...past, present, ...future];
  const presentAt = past.length;
  const addFrom = new Map<string, number>();
  for (const card of action.upserts) {
    const first = timeline.findIndex((s) => holds(s, card.id));
    addFrom.set(card.id, first >= 0 && first <= presentAt ? first : 0);
  }

  const fold = (state: AppState, at: number): AppState => {
    let cards = state.cards.filter((c) => !removeSet.has(c.id));
    let changed = cards.length !== state.cards.length;
    const added: Card[] = [];
    for (const remote of action.upserts) {
      const index = cards.findIndex((c) => c.id === remote.id);
      if (index >= 0) {
        const local = cards[index]!;
        const base = bases[remote.id];
        const merged = base ? mergeRemoteChange(local, base, remote) : remote;
        if (merged !== local) {
          if (!changed) cards = [...cards];
          cards[index] = merged;
          changed = true;
        }
      } else if (at >= addFrom.get(remote.id)!) {
        added.push(remote);
      }
    }
    if (added.length > 0) return { ...state, cards: [...added, ...cards] };
    return changed ? { ...state, cards } : state;
  };

  const newPast = past.map((s, i) => fold(s, i));
  const newPresent = fold(present, presentAt);
  const newFuture = future.map((s, i) => fold(s, presentAt + 1 + i));
  const unchanged =
    newPresent === present && newPast.every((s, i) => s === past[i]) && newFuture.every((s, i) => s === future[i]);
  return unchanged ? history : { ...history, past: newPast, present: newPresent, future: newFuture };
}

function applyRemoteBoard(history: HistoryState, action: Extract<Action, { type: "APPLY_REMOTE_BOARD" }>): HistoryState {
  const { past, present, future } = history;
  const { board, base } = action;
  // Without a base there is nothing to merge against: the server's board
  // replaces the local one in every state.
  const fold = (state: AppState): AppState => {
    const local = boardOf(state);
    const merged = base ? mergeRemoteChange(local, base, board) : board;
    return merged === local ? state : { ...merged, cards: state.cards };
  };
  const newPresent = fold(present);
  const newPast = past.map(fold);
  const newFuture = future.map(fold);
  const unchanged =
    newPresent === present && newPast.every((s, i) => s === past[i]) && newFuture.every((s, i) => s === future[i]);
  return unchanged ? history : { ...history, past: newPast, present: newPresent, future: newFuture };
}

function seenSeq(history: HistoryState, seq: number | undefined): number {
  return Math.max(history.syncSeq, seq ?? 0);
}

function historyReducer(historyState: HistoryState, action: Action): HistoryState {
  const { past, present, future } = historyState;

  if (action.type === "UNDO") {
    if (past.length === 0) return historyState;
    const previous = past[past.length - 1];
    const newPast = past.slice(0, past.length - 1);
    return {
      ...historyState,
      past: newPast,
      present: previous,
      future: [present, ...future],
      lastStep: null,
      localEdits: historyState.localEdits + 1,
    };
  }

  if (action.type === "REDO") {
    if (future.length === 0) return historyState;
    const next = future[0];
    const newFuture = future.slice(1);
    return {
      ...historyState,
      past: [...past, present],
      present: next,
      future: newFuture,
      lastStep: null,
      localEdits: historyState.localEdits + 1,
    };
  }

  // What the server holds is not a step the user took, so it must never be
  // undoable. Saving is a diff against the server: undoing back to a state
  // from before the cloud load would send a delete for every card that state
  // lacks.
  // The load replaces the local copy, which is a cache of unknown age. What
  // the user has done since this session started (while the load was reading,
  // or after an earlier attempt failed) is carried across: see carryLocalEdits.
  // What was carried across is one undo step, back to the board exactly as
  // the server sent it (never to anything older). With nothing carried there
  // is no step.
  if (action.type === "LOAD_CLOUD_STATE") {
    const carried = carryLocalEdits(historyState.beforeLoad, present, action.state);
    const nothingCarried = carried === action.state || sameValue(carried, action.state);
    return {
      past: nothingCarried ? [] : [action.state],
      present: carried,
      future: [],
      localEdits: historyState.localEdits + (nothingCarried ? 0 : 1),
      syncSeq: seenSeq(historyState, action.seq),
      beforeLoad: null,
    };
  }
  // The server has cards but no board (the board row was removed, or this
  // client's first save wrote its cards and its board write failed). They
  // replace the local cards, as a full load would (the user's own work this
  // session carried across in the same way), and the local board settings
  // stay and are saved as the first board.
  if (action.type === "LOAD_CLOUD_CARDS") {
    const carried = { ...present, cards: carryCardEdits(historyState.beforeLoad?.cards, present.cards, action.cards) };
    // The same single undo step: the local board as it was before the user
    // touched it, with the server's cards.
    const asLoaded = { ...(historyState.beforeLoad ?? present), cards: action.cards };
    const nothingCarried = sameValue(carried, asLoaded);
    return {
      past: nothingCarried ? [] : [asLoaded],
      present: carried,
      future: [],
      localEdits: historyState.localEdits + (nothingCarried ? 0 : 1),
      syncSeq: seenSeq(historyState, action.seq),
      beforeLoad: null,
    };
  }
  // The cloud load found nothing on the server (a new account). The states
  // are unchanged; they are now up to date with what the load saw. Every load
  // takes a new number, so syncSeq changes here and the save effect runs
  // again: that is what saves edits made while the load was in progress.
  if (action.type === "CLOUD_LOAD_DONE") {
    const edited = historyState.beforeLoad !== null && historyState.beforeLoad !== present;
    return {
      ...historyState,
      syncSeq: seenSeq(historyState, action.seq),
      beforeLoad: null,
      localEdits: historyState.localEdits + (edited ? 1 : 0),
    };
  }

  // Undo and redo keep syncSeq: every state in the history has had every
  // remote change folded into it, so all of them are equally up to date.
  if (action.type === "APPLY_REMOTE_CARDS") {
    return { ...applyRemoteCards(historyState, action), syncSeq: seenSeq(historyState, action.seq) };
  }
  if (action.type === "APPLY_REMOTE_BOARD") {
    return { ...applyRemoteBoard(historyState, action), syncSeq: seenSeq(historyState, action.seq) };
  }

  // For all other actions, apply to present and add to history
  const newPresent = appReducer(present, action);

  // If state didn't change, don't add to history
  if (newPresent === present) return historyState;

  return {
    ...historyState,
    past: [...past, present].slice(-MAX_HISTORY),
    present: newPresent,
    future: [], // Clear future on new action
    lastStep: (action as { step?: number }).step ?? null,
    localEdits: historyState.localEdits + 1,
    // The app's own housekeeping is not the user's work: before a load it is
    // applied to the comparison copy as well, so the load does not carry it
    // across (it ran on a cache that may be out of date).
    beforeLoad:
      historyState.beforeLoad && HOUSEKEEPING_ACTIONS.has(action.type)
        ? withSameCardChanges(historyState.beforeLoad, present, newPresent)
        : historyState.beforeLoad,
  };
}

// Steps the app takes by itself, with no user behind them.
const HOUSEKEEPING_ACTIONS: ReadonlySet<Action["type"]> = new Set(["APPLY_AUTO_PRIORITIES", "AUTO_ARCHIVE_CARDS"]);

/**
 * `target` with the changes a housekeeping step made to existing cards
 * (`before` to `after`) applied to its copies of those cards.
 */
function withSameCardChanges(target: AppState, before: AppState, after: AppState): AppState {
  if (target === before) return after;
  const beforeById = new Map(before.cards.map((c) => [c.id, c]));
  const changes = new Map<string, [Card, Card]>();
  for (const card of after.cards) {
    const was = beforeById.get(card.id);
    if (was && was !== card) changes.set(card.id, [was, card]);
  }
  if (changes.size === 0) return target;
  return {
    ...target,
    cards: target.cards.map((card) => {
      const change = changes.get(card.id);
      return change ? mergeRemoteChange(card, change[0], change[1]) : card;
    }),
  };
}

/**
 * The cards a cloud load gives (`loaded`), with what the user did to the local
 * cards this session (`before` to `now`) carried across:
 *   - a card the user added is kept, and the next save creates it;
 *   - a card the user changed keeps those changes, field by field, on top of
 *     the server's copy (where both changed a field, the server's value wins,
 *     as for any server change);
 *   - a card the user removed stays removed if the server's copy is the one
 *     they removed. If the server's differs, it stays: a change made elsewhere
 *     beats a delete made here.
 * A local card the server does not have, and that the user did not add this
 * session, is dropped as before: it was deleted elsewhere, or comes from an
 * earlier session whose changes never reached the server.
 */
function carryCardEdits(before: Card[] | undefined, now: Card[], loaded: Card[]): Card[] {
  if (!before || now === before) return loaded;
  const beforeById = new Map(before.map((c) => [c.id, c]));
  const nowById = new Map(now.map((c) => [c.id, c]));
  const loadedIds = new Set(loaded.map((c) => c.id));
  const out: Card[] = [];
  for (const server of loaded) {
    const was = beforeById.get(server.id);
    const is = nowById.get(server.id);
    if (!was) out.push(server);
    else if (!is) {
      if (!sameValue(was, server)) out.push(server);
    } else out.push(is === was || sameValue(is, was) ? server : mergeRemoteChange(is, was, server));
  }
  for (const card of now) {
    if (!beforeById.has(card.id) && !loadedIds.has(card.id)) out.push(card);
  }
  return out;
}

/** The same for a whole state: cards as above, every other part of the board key by key. */
function carryLocalEdits(before: AppState | null, now: AppState, loaded: AppState): AppState {
  if (!before || now === before) return loaded;
  const was = before as unknown as Record<string, unknown>;
  const is = now as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...loaded };
  for (const key of Object.keys(is)) {
    if (key === "cards" || is[key] === was[key] || sameValue(is[key], was[key])) continue;
    // The user changed this part of the board. Without a server copy of it,
    // theirs stands; with one, the server's own changes since the local copy
    // are applied on top of theirs.
    out[key] = key in loaded && key in was ? mergeRemoteChange(is[key], was[key], out[key]) : is[key];
  }
  out.cards = carryCardEdits(before.cards, now.cards, loaded.cards);
  return out as unknown as AppState;
}

function initHistory(initialState: AppState): HistoryState {
  return {
    past: [],
    present: initialState,
    future: [],
    syncSeq: 0,
    localEdits: 0,
    beforeLoad: supabase ? initialState : null,
  };
}

// How long to wait before trying a failed cloud load again.
const LOAD_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];
const LOAD_RETRY_EVERY_MS = 60_000;

// Input types the user does not type text into.
const NON_TEXT_INPUT_TYPES = new Set(["checkbox", "radio", "range", "button", "submit", "reset", "color", "file", "image"]);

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

  const { present: state, past, future, syncSeq, localEdits } = historyState;
  // True once a cloud load has been taken (a full board, cards with no board
  // row, or an empty account), or when there is no cloud. From then on the
  // settings in `state` are the stored ones, or the server holds none to
  // differ from. A load that failed leaves this false until a retry answers.
  // Read from the reducer, so it turns true in the same render as the load.
  const cloudLoaded = historyState.beforeLoad === null;
  const lastSavedEdits = React.useRef(0);

  // What callers get: each action is numbered on its way in, so a toast can
  // tell whether the step it offers to undo is still the last one.
  const stepDispatch = React.useCallback((action: Action) => {
    dispatch({ ...action, step: nextStep() } as unknown as Action);
  }, []);
  const undoableStep = past.length > 0 ? historyState.lastStep ?? null : null;
  React.useLayoutEffect(() => {
    publishUndoableStep(undoableStep);
  }, [undoableStep]);
  React.useEffect(() => () => publishUndoableStep(null), []);

  // Track if we've loaded from cloud to avoid overwriting
  const hasLoadedFromCloud = React.useRef(false);
  // Cloud saves are gated on this — see the comment in the save effect.
  const cloudLoadAttempted = React.useRef(false);

  // Load from Supabase on startup (if logged in)
  React.useEffect(() => {
    if (!supabase) {
      // No cloud → mark load "complete" so saves to localStorage proceed
      // without ever being gated by a cloud load that will never happen.
      cloudLoadAttempted.current = true;
      return;
    }
    let isMounted = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failedAttempts = 0;

    const loadFromCloud = async () => {
      // The load is for the account this hook was mounted for. If another
      // account has signed in since (in another tab, say), it answers
      // "unavailable": this state, and what was typed into it, belongs to
      // the first account and must not be carried into the second one's board.
      const load = await loadCloudState(userId ?? undefined);
      // Check isMounted to prevent update after unmount (memory leak fix)
      if (!isMounted) return;
      // Read straight after the load, before any realtime event can be
      // handled: the number of the server change the loaded state reflects.
      // No realtime change can have reached the reducer ahead of this load
      // and be overwritten by it: while a load is reading, sync.ts has no
      // snapshot and delivers nothing. It keeps the events that arrive and
      // folds them into the load's result, in the same step that installs
      // the snapshot.
      const seq = getSyncSeq();
      if (load.kind === "loaded" && !hasLoadedFromCloud.current) {
        hasLoadedFromCloud.current = true;
        dispatch({ type: "LOAD_CLOUD_STATE", state: load.state, seq });
      } else if (load.kind === "cards-only" && !hasLoadedFromCloud.current) {
        hasLoadedFromCloud.current = true;
        dispatch({ type: "LOAD_CLOUD_CARDS", cards: load.cards, seq });
      } else if (load.kind === "empty") {
        dispatch({ type: "CLOUD_LOAD_DONE", seq });
      } else if (load.kind === "unavailable" && userId) {
        // The server state is unknown. The local state stays marked as never
        // having seen it, sync.ts refuses to save it, and the load is tried
        // again: quickly at first, then once a minute for as long as the
        // board is open. Whatever a later attempt answers is taken by the
        // reducer, which carries across what the user has done meanwhile.
        // (An answer must never be dropped: sync.ts already holds its
        // snapshot, and a state that had not taken it would be saved as a
        // diff against cards it has never seen.)
        const delay = LOAD_RETRY_DELAYS_MS[failedAttempts] ?? LOAD_RETRY_EVERY_MS;
        failedAttempts += 1;
        retryTimer = setTimeout(() => void loadFromCloud(), delay);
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
    return () => {
      isMounted = false;
      if (retryTimer) clearTimeout(retryTimer);
      // Sign-out, or another account taking over the tab (the board is keyed
      // by account, so that unmounts this hook). A save still queued for
      // this account must not run once it is gone, and nothing known about
      // its server state may be left for the next one.
      endCloudSession();
    };
    // Runs once: the account does not change while this hook is mounted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Subscribe to real-time changes from Supabase. Cards arrive as per-card
  // upserts/removes from the cards table; non-card board state arrives from
  // app_state. Echo filtering happens in sync.ts, so anything delivered here
  // is a genuine external change, with the last version this client knew the
  // server to hold as its base for a field-by-field merge.
  React.useEffect(() => {
    if (!supabase || !userId) return;

    const unsubscribe = subscribeToBoardChanges(userId, {
      onCards: ({ upserts, removes, bases, seq }) => {
        dispatch({ type: "APPLY_REMOTE_CARDS", upserts, removes, bases, seq });
      },
      onBoard: (board, base, seq) => {
        dispatch({ type: "APPLY_REMOTE_BOARD", board, base, seq });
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
    // cloud load, APPLY_REMOTE_*) queue a save too. That is deliberate: it
    // replaces any older pending state that the remote change superseded, and
    // it saves whatever local edits were merged with the remote change. The
    // save is a diff against the last-seen server state, and syncSeq tells it
    // which server changes this state includes, so anything newer than the
    // state is left for the next save.
    // The save carries the account this board belongs to. With nobody signed
    // in there is no account to save it under.
    if (supabase && userId) {
      // Only a change made here is something the owner has yet to save. What
      // the server sent is queued too (see above), without a word about it.
      const changedHere = localEdits !== lastSavedEdits.current;
      lastSavedEdits.current = localEdits;
      debouncedSaveToSupabase(state, syncSeq, userId, changedHere);
    }
    // syncSeq is watched as well as state: a server change that leaves this
    // state as it is can still have made a queued save skip a card, and the
    // save has to be queued again with the new number to pick it up.
    // userId does not change while this hook is mounted (the board is keyed
    // by account).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, syncSeq]);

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
      // it here would undo a board change the user is not looking at. Inputs
      // that hold no text (a checkbox, a slider, a button) have nothing for
      // the browser to undo, so the board's undo still applies there.
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        const holdsText =
          tag === "TEXTAREA" ||
          target.isContentEditable ||
          (tag === "INPUT" && !NON_TEXT_INPUT_TYPES.has((target as HTMLInputElement).type));
        if (holdsText) return;
      }

      // With Shift held (and with Caps Lock on) the browser reports "Z", so
      // the key is compared without its case.
      const key = e.key.toLowerCase();
      if (key === "z" && !e.shiftKey) {
        e.preventDefault();
        dispatch({ type: "UNDO" });
      } else if ((key === "z" && e.shiftKey) || key === "y") {
        e.preventDefault();
        dispatch({ type: "REDO" });
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  return {
    state,
    dispatch: stepDispatch,
    canUndo: past.length > 0,
    canRedo: future.length > 0,
    cloudLoaded,
  };
}
