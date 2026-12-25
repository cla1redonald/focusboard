import { describe, expect, it } from "vitest";
import { mergeRemoteChange, sameValue, stableJson } from "./merge";

describe("stableJson", () => {
  it("ignores key order at every level and keeps array order", () => {
    const a = { title: "A", meta: { x: 1, y: [1, 2] } };
    const b = { meta: { y: [1, 2], x: 1 }, title: "A" };
    expect(stableJson(a)).toBe(stableJson(b));
    expect(sameValue(a, b)).toBe(true);
    expect(sameValue({ list: [1, 2] }, { list: [2, 1] })).toBe(false);
  });

  it("treats an undefined field like a missing one, as JSON does", () => {
    expect(sameValue({ a: 1, b: undefined }, { a: 1 })).toBe(true);
  });
});

describe("mergeRemoteChange", () => {
  const base = { id: "c", title: "Old", notes: "n", tags: ["a"], settings: { sound: true, theme: "light" } };

  it("returns the local value itself when the server changed nothing", () => {
    const local = { ...base, title: "Mine" };
    expect(mergeRemoteChange(local, base, { ...base })).toBe(local);
  });

  it("applies only the fields the server changed and keeps local edits to the others", () => {
    const local = { ...base, title: "Mine" };
    const remote = { ...base, notes: "theirs" };
    expect(mergeRemoteChange(local, base, remote)).toEqual({ ...base, title: "Mine", notes: "theirs" });
  });

  it("lets the server win a field both sides changed", () => {
    const local = { ...base, title: "Mine" };
    const remote = { ...base, title: "Theirs" };
    expect(mergeRemoteChange(local, base, remote).title).toBe("Theirs");
  });

  it("applies a server change that restores a value the local copy has since moved away from", () => {
    // Server went Old -> New earlier (base is New); now it goes back to Old.
    const newBase = { ...base, title: "New" };
    expect(mergeRemoteChange({ ...newBase }, newBase, { ...base }).title).toBe("Old");
    // The same when the local copy has an edit of its own to that field.
    expect(mergeRemoteChange({ ...newBase, title: "Mine" }, newBase, { ...base }).title).toBe("Old");
  });

  it("counts only an object's own keys, so a key named like an inherited method can be removed", () => {
    const withKey = { toString: "old", title: "T" } as Record<string, unknown>;
    const merged = mergeRemoteChange({ ...withKey }, withKey, { title: "T" });
    expect(Object.prototype.hasOwnProperty.call(merged, "toString")).toBe(false);
    expect(JSON.stringify(merged)).toBe('{"title":"T"}');
  });

  it("keeps a server field named __proto__ as data", () => {
    const remote = JSON.parse('{"__proto__":{"x":1},"title":"T"}') as Record<string, unknown>;
    const merged = mergeRemoteChange({ title: "T" } as Record<string, unknown>, { title: "T" }, remote);
    expect(JSON.stringify(merged)).toBe('{"title":"T","__proto__":{"x":1}}');
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);

    // And merges into one the local copy already has, keeping the local addition.
    const local = JSON.parse('{"__proto__":{"x":1,"mine":true}}') as Record<string, unknown>;
    const base = JSON.parse('{"__proto__":{"x":1}}') as Record<string, unknown>;
    const next = JSON.parse('{"__proto__":{"x":2}}') as Record<string, unknown>;
    expect(JSON.stringify(mergeRemoteChange(local, base, next))).toBe('{"__proto__":{"x":2,"mine":true}}');
  });

  it("merges nested objects key by key and replaces arrays whole", () => {
    const local = { ...base, settings: { sound: false, theme: "light" } };
    const remote = { ...base, tags: ["a", "b"], settings: { sound: true, theme: "dark" } };
    expect(mergeRemoteChange(local, base, remote)).toEqual({
      ...base,
      tags: ["a", "b"],
      settings: { sound: false, theme: "dark" },
    });
  });

  it("removes a key the server removed and adds one it added", () => {
    const remote: Record<string, unknown> = { ...base, dueDate: "2027-01-01" };
    delete remote.notes;
    const merged = mergeRemoteChange({ ...base, title: "Mine" } as Record<string, unknown>, base, remote);
    expect(merged).toEqual({ id: "c", title: "Mine", tags: ["a"], settings: base.settings, dueDate: "2027-01-01" });
    expect("notes" in merged).toBe(false);
  });

  it("is not fooled by key order", () => {
    const local = { ...base, title: "Mine" };
    const reordered = Object.fromEntries(Object.entries(base).reverse()) as typeof base;
    expect(mergeRemoteChange(local, base, reordered)).toBe(local);
  });
});
