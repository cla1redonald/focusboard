import { describe, it, expect } from "vitest";
import { formatFileSize } from "./useAttachments";

describe("formatFileSize", () => {
  it("formats values under 1 KB in bytes", () => {
    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(1023)).toBe("1023 B");
  });

  it("formats values under 1 MB in KB with one decimal", () => {
    expect(formatFileSize(1024)).toBe("1.0 KB");
    expect(formatFileSize(1536)).toBe("1.5 KB");
  });

  it("formats values of 1 MB or more in MB with one decimal", () => {
    expect(formatFileSize(1024 * 1024)).toBe("1.0 MB");
    expect(formatFileSize(5 * 1024 * 1024 + 512 * 1024)).toBe("5.5 MB");
  });
});
