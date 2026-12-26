import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ExportImportPanel } from "./ExportImportPanel";
import { exportToJson } from "../app/exportImport";
import { DEFAULT_COLUMNS, DEFAULT_SETTINGS, DEFAULT_TAGS, DEFAULT_TAG_CATEGORIES } from "../app/constants";
import type { AppState } from "../app/types";
import type { CaptureSettings } from "../app/captureRules";

const capture: CaptureSettings = {
  modes: { browser: "off" },
  ignore: [{ id: "r1", source: "email", kind: "sender", value: "news@shop.example", createdAt: "2026-12-20T09:00:00.000Z" }],
  retentionDays: 0,
};

const board = (settings: AppState["settings"]): AppState => ({
  cards: [],
  columns: DEFAULT_COLUMNS,
  templates: [],
  settings,
  tagCategories: DEFAULT_TAG_CATEGORIES,
  tags: DEFAULT_TAGS,
});

async function importFile(current: AppState, fileContent: string, mode: "replace" | "merge") {
  const onImport = vi.fn();
  const { container } = render(<ExportImportPanel state={current} onImport={onImport} />);
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File([fileContent], "backup.json", { type: "application/json" });
  fireEvent.change(input, { target: { files: [file] } });
  if (mode === "merge") await userEvent.click(await screen.findByRole("button", { name: "Merge (Add New)" }));
  await userEvent.click(await screen.findByRole("button", { name: mode === "replace" ? "Replace All Data" : "Merge Data" }));
  await waitFor(() => expect(onImport).toHaveBeenCalledTimes(1));
  return onImport.mock.calls[0] as [AppState, string];
}

describe("ExportImportPanel: capture settings on import", () => {
  const mine = board({ ...DEFAULT_SETTINGS, capture });

  it("restores her capture settings from a backup of the same board", async () => {
    const [state, mode] = await importFile(board(DEFAULT_SETTINGS), exportToJson(mine), "replace");
    expect(mode).toBe("replace");
    expect(state.settings.capture).toEqual(capture);
  });

  it("keeps her capture settings when a replace import has none, and says so first", async () => {
    const older = exportToJson(board({ ...DEFAULT_SETTINGS, theme: "dark" }));
    const onImport = vi.fn();
    const { container } = render(<ExportImportPanel state={mine} onImport={onImport} />);
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File([older], "backup.json", { type: "application/json" })] },
    });
    expect(await screen.findByText(/Your current capture settings are kept/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Replace All Data" }));
    const [state] = onImport.mock.calls[0] as [AppState];
    expect(state.settings.theme).toBe("dark");
    expect(state.settings.capture).toEqual(capture);
  });

  it("takes the file's capture settings in a replace when it has them", async () => {
    const theirs: CaptureSettings = { modes: { email: "digest" }, ignore: [], retentionDays: 14 };
    const [state] = await importFile(mine, exportToJson(board({ ...DEFAULT_SETTINGS, capture: theirs })), "replace");
    expect(state.settings.capture).toEqual(theirs);
  });

  it("leaves her capture settings alone in a merge", async () => {
    const theirs: CaptureSettings = { modes: { email: "digest" }, ignore: [], retentionDays: 14 };
    const [state, mode] = await importFile(mine, exportToJson(board({ ...DEFAULT_SETTINGS, capture: theirs })), "merge");
    expect(mode).toBe("merge");
    expect(state.settings.capture).toEqual(capture);
  });
});
