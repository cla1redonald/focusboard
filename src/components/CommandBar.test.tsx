import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  catchUp: vi.fn(),
}));

vi.mock("../app/useAI", () => ({
  useAI: () => ({ runBoardCommand: mocks.run, isLoading: false, error: null }),
}));
vi.mock("../app/sync", () => ({ requestCloudCatchUp: mocks.catchUp }));

import { CommandBar } from "./CommandBar";

describe("CommandBar", () => {
  beforeEach(() => {
    mocks.run.mockReset();
    mocks.catchUp.mockReset();
  });

  const submit = (text: string) => {
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: text } });
    fireEvent.submit(input.closest("form")!);
  };

  it("asks the board to catch up with the server once a run has finished, not before", async () => {
    let finish: (value: unknown) => void = () => {};
    mocks.run.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<CommandBar columns={[]} />);

    submit("Move the invented card to done");
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(1));
    expect(mocks.catchUp).not.toHaveBeenCalled();

    finish({ summary: "Done", steps: [] });
    await waitFor(() => expect(mocks.catchUp).toHaveBeenCalledTimes(1));
  });

  it("also after a run that failed part way: some of it may have been applied", async () => {
    mocks.run.mockResolvedValue(null);
    render(<CommandBar columns={[]} />);
    submit("Archive the invented card");
    await waitFor(() => expect(mocks.catchUp).toHaveBeenCalledTimes(1));
  });
});
