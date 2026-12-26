import { describe, expect, it } from "vitest";
import { mergeRemoteChange, sameValue, stableJson } from "./merge";

describe("stableJson", () => {
  it("ignores key order at every level and keeps array order", () => {
    const a = { title: "A", meta: { x: 1, y: [1, 2] } };
    const b = { meta: { y: [1, 2], x: 1 }, title: "A" };
    expect(stableJson(a)).toBe(stableJson(b));
    expect(sameValue(a, b)).toBe(true);
    expect(sameValue({ list: [1, 2] }, { list: [2, 1] })).toBe(false);
    // Objects inside arrays too: jsonb hands those back in its own key order.
    expect(sameValue({ list: [{ id: 1, done: true }] }, { list: [{ done: true, id: 1 }] })).toBe(true);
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
    expect(merged).toEqual({ title: "T" });
  });

  it("returns the local copy itself when the server's change is already what it holds", () => {
    // The server removed a key the local copy no longer has.
    const empty = {} as Record<string, unknown>;
    expect(mergeRemoteChange(empty, { x: 1 }, {})).toBe(empty);
    // The server set a value the local copy already has, at any depth.
    const local = { title: "Same", settings: { sound: true } } as Record<string, unknown>;
    const before = { title: "Old", settings: { sound: false } };
    expect(mergeRemoteChange(local, before, { title: "Same", settings: { sound: true } })).toBe(local);
  });

  it("keeps a server field named __proto__ as data", () => {
    const remote = JSON.parse('{"__proto__":{"x":1},"title":"T"}') as Record<string, unknown>;
    const merged = mergeRemoteChange({ title: "T" } as Record<string, unknown>, { title: "T" }, remote);
    expect(Object.keys(merged).sort()).toEqual(["__proto__", "title"]);
    expect(Object.getOwnPropertyDescriptor(merged, "__proto__")?.value).toEqual({ x: 1 });
    expect(merged.title).toBe("T");
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);

    // And merges into one the local copy already has, keeping the local addition.
    const local = JSON.parse('{"__proto__":{"x":1,"mine":true}}') as Record<string, unknown>;
    const base = JSON.parse('{"__proto__":{"x":1}}') as Record<string, unknown>;
    const next = JSON.parse('{"__proto__":{"x":2}}') as Record<string, unknown>;
    const both = mergeRemoteChange(local, base, next);
    expect(Object.getOwnPropertyDescriptor(both, "__proto__")?.value).toEqual({ x: 2, mine: true });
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

  it("takes the server's array as it is, not element by element", () => {
    // The local copy changed the array too. The server's change wins whole.
    const local = { ...base, tags: ["mine"] };
    expect(mergeRemoteChange(local, base, { ...base, tags: ["a", "b"] }).tags).toEqual(["a", "b"]);
    expect(mergeRemoteChange({ ...base, tags: ["a", "mine", "more"] }, base, { ...base, tags: ["b"] }).tags).toEqual(["b"]);

    // The same for an array of objects: the local copy ticked an item, the
    // server appended one. The server's list is taken exactly.
    const list = { items: [{ id: "1", text: "one", done: false }] };
    const ticked = { items: [{ id: "1", text: "one", done: true }] };
    const appended = { items: [{ id: "1", text: "one", done: false }, { id: "2", text: "two", done: false }] };
    expect(mergeRemoteChange(ticked, list, appended)).toEqual(appended);
  });

  it("returns the local value itself when it already holds the server's change", () => {
    const local = { ...base, tags: ["a", "b"] };
    expect(mergeRemoteChange(local, base, { ...base, tags: ["a", "b"] })).toBe(local);
    // The same when the value merged is itself an array or a scalar.
    const list = [2];
    expect(mergeRemoteChange(list, [1], [2])).toBe(list);
    expect(mergeRemoteChange(list, [1], [3])).toEqual([3]);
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

  it("is not fooled by key order inside the items of an array", () => {
    // Where jsonb reordering bites: the keys of objects held in arrays.
    const withList = { ...base, checklist: [{ id: "1", text: "one", done: false }] };
    const local = { ...withList, title: "Mine" };
    const fromServer = { ...withList, checklist: [{ done: false, text: "one", id: "1" }] };
    expect(mergeRemoteChange(local, withList, fromServer)).toBe(local);
  });
});
