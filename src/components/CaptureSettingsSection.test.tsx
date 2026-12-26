import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CaptureSettingsSection } from "./CaptureSettingsSection";
import { DEFAULT_SETTINGS } from "../app/constants";
import type { Settings } from "../app/types";

const withCapture = (capture: unknown): Settings => ({ ...DEFAULT_SETTINGS, capture } as Settings);

describe("CaptureSettingsSection", () => {
  it("has exactly three settings: mode per source, the ignore list, and retention", () => {
    render(<CaptureSettingsSection settings={DEFAULT_SETTINGS} onChange={vi.fn()} />);
    // Six sources and one retention picker, and nothing else to set.
    expect(screen.getAllByRole("combobox")).toHaveLength(7);
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    expect(screen.getByText("What each source does")).toBeInTheDocument();
    expect(screen.getByText("Ignore list")).toBeInTheDocument();
    expect(screen.getByText("Keep unreviewed items for")).toBeInTheDocument();
  });

  it("starts every source on Review and retention on 30 days", () => {
    render(<CaptureSettingsSection settings={DEFAULT_SETTINGS} onChange={vi.fn()} />);
    for (const name of ["Email", "Slack", "Shortcut", "Browser", "WhatsApp", "In-App"]) {
      expect(screen.getByRole("combobox", { name: new RegExp(name) })).toHaveValue("review");
    }
    expect(screen.getByRole("combobox", { name: /Keep unreviewed items for/ })).toHaveValue("30");
  });

  it("offers Off, Review, Digest and Add when clear for a source", () => {
    render(<CaptureSettingsSection settings={DEFAULT_SETTINGS} onChange={vi.fn()} />);
    const options = within(screen.getByRole("combobox", { name: /Slack/ })).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Off", "Review", "Digest", "Add when clear"]);
  });

  it("saves one source's mode and leaves the other settings as they were", async () => {
    const onChange = vi.fn();
    const settings = withCapture({
      modes: { email: "off" },
      ignore: [{ id: "r1", source: "email", kind: "sender", value: "news@shop.example", createdAt: "" }],
      retentionDays: 14,
    });
    render(<CaptureSettingsSection settings={settings} onChange={onChange} />);
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /Slack/ }), "digest");
    expect(onChange).toHaveBeenCalledTimes(1);
    const saved = onChange.mock.calls[0][0] as Settings;
    expect(saved.capture).toEqual({
      modes: { email: "off", slack: "digest" },
      ignore: [{ id: "r1", source: "email", kind: "sender", value: "news@shop.example", createdAt: "" }],
      retentionDays: 14,
    });
    expect({ ...saved, capture: undefined }).toEqual({ ...DEFAULT_SETTINGS, capture: undefined });
  });

  it("saves the retention period, including keeping items until she decides", async () => {
    const onChange = vi.fn();
    render(<CaptureSettingsSection settings={DEFAULT_SETTINGS} onChange={onChange} />);
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /Keep unreviewed items for/ }), "0");
    expect((onChange.mock.calls[0][0] as Settings).capture?.retentionDays).toBe(0);
  });

  it("lists her ignore rules and removes one", async () => {
    const onChange = vi.fn();
    const settings = withCapture({
      ignore: [
        { id: "r1", source: "email", kind: "sender", value: "news@shop.example", createdAt: "" },
        { id: "r2", source: "slack", kind: "channel", value: "alerts", createdAt: "" },
      ],
    });
    render(<CaptureSettingsSection settings={settings} onChange={onChange} />);
    expect(screen.getByText("news@shop.example")).toBeInTheDocument();
    expect(screen.getByText("alerts")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Stop ignoring news@shop.example" }));
    expect((onChange.mock.calls[0][0] as Settings).capture?.ignore.map((r) => r.id)).toEqual(["r2"]);
  });

  it("reads malformed stored settings as the safe choice instead of failing", () => {
    render(<CaptureSettingsSection settings={withCapture({ modes: "all", ignore: [null, 5], retentionDays: "soon" })} onChange={vi.fn()} />);
    expect(screen.getByRole("combobox", { name: /Email/ })).toHaveValue("review");
    // A period that is stored but unreadable means keep, never the 30 day default.
    expect(screen.getByRole("combobox", { name: /Keep unreviewed items for/ })).toHaveValue("0");
    expect(screen.getByText(/Nobody is ignored/)).toBeInTheDocument();
  });

  it("shows 30 days when no period has been stored", () => {
    render(<CaptureSettingsSection settings={withCapture({ modes: {} })} onChange={vi.fn()} />);
    expect(screen.getByRole("combobox", { name: /Keep unreviewed items for/ })).toHaveValue("30");
  });

  it("says plainly where Add when clear does nothing today", () => {
    render(<CaptureSettingsSection settings={DEFAULT_SETTINGS} onChange={vi.fn()} />);
    const note = screen.getByText(/arrives with an API token is never added for you/);
    expect(note).toHaveTextContent("email, the Share Sheet shortcut, browser clips and WhatsApp forwards all come through");
    expect(note).toHaveTextContent("Add when clear only adds cards from the Slack message shortcut when you use it yourself, and from the add-card webhook.");
    // Found in live testing: the note left out the third way in.
    expect(note).toHaveTextContent("A request sent straight to the capture address with the webhook secret, or from this app while you are signed in, can also add cards.");
  });

  it("says when expiry is not active yet, and only then", () => {
    const { rerender } = render(<CaptureSettingsSection settings={DEFAULT_SETTINGS} onChange={vi.fn()} expiryAvailable={false} />);
    expect(screen.getByText(/Not active yet/)).toBeInTheDocument();
    rerender(<CaptureSettingsSection settings={DEFAULT_SETTINGS} onChange={vi.fn()} expiryAvailable={true} />);
    expect(screen.queryByText(/Not active yet/)).toBeNull();
    rerender(<CaptureSettingsSection settings={DEFAULT_SETTINGS} onChange={vi.fn()} expiryAvailable={null} />);
    expect(screen.queryByText(/Not active yet/)).toBeNull();
  });

  it("says what choosing a shorter period does to items already past it", () => {
    render(<CaptureSettingsSection settings={DEFAULT_SETTINGS} onChange={vi.fn()} />);
    expect(screen.getByText(/Choosing a shorter period expires anything already past it/)).toBeInTheDocument();
  });
});
