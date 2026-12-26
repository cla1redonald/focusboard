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

  it("merges nested objects key by key", () => {
    const local = { ...base, settings: { sound: false, theme: "light" } };
    const remote = { ...base, tags: ["a", "b"], settings: { sound: true, theme: "dark" } };
    expect(mergeRemoteChange(local, base, remote)).toEqual({
      ...base,
      tags: ["a", "b"],
      settings: { sound: false, theme: "dark" },
    });
  });

  describe("lists whose items can be told apart", () => {
    const item = (id: string, text: string, done = false) => ({ id, text, done });

    it("keeps a tick made here and an item added elsewhere", () => {
      const list = { items: [item("1", "one")] };
      const ticked = { items: [item("1", "one", true)] };
      const appended = { items: [item("1", "one"), item("2", "two")] };
      expect(mergeRemoteChange(ticked, list, appended)).toEqual({ items: [item("1", "one", true), item("2", "two")] });
    });

    it("merges one item field by field, and the server wins a field both changed", () => {
      const list = [item("1", "one")];
      const local = [{ ...item("1", "mine"), done: true }];
      const remote = [item("1", "theirs")];
      expect(mergeRemoteChange(local, list, remote)).toEqual([{ id: "1", text: "theirs", done: true }]);
    });

    it("removes what the server removed, keeps what was added here, and adds what the server added where the server has it", () => {
      const list = [item("1", "one"), item("2", "two"), item("3", "three")];
      const local = [item("1", "one"), item("2", "two"), item("3", "three"), item("mine", "added here")];
      const remote = [item("1", "one"), item("new", "added there"), item("3", "three")];
      expect(mergeRemoteChange(local, list, remote).map((i) => i.id)).toEqual(["1", "new", "3", "mine"]);
    });

    it("leaves an item removed here removed, unless the server changed it", () => {
      const list = [item("1", "one"), item("2", "two")];
      const local = [item("1", "one")];
      // The server changed something else: the local removal stands.
      expect(mergeRemoteChange(local, list, [item("1", "one", true), item("2", "two")])).toEqual([item("1", "one", true)]);
      // The server changed the removed item: its change wins and the item is back.
      expect(mergeRemoteChange(local, list, [item("1", "one"), item("2", "two", true)])).toEqual([
        item("1", "one"),
        item("2", "two", true),
      ]);
    });

    it("takes the server's order when the server moved items, and keeps local additions", () => {
      const list = [item("1", "one"), item("2", "two"), item("3", "three")];
      const local = [item("1", "one", true), item("2", "two"), item("mine", "added here"), item("3", "three")];
      const remote = [item("3", "three"), item("1", "one"), item("2", "two")];
      const merged = mergeRemoteChange(local, list, remote);
      expect(merged.map((i) => i.id)).toEqual(["3", "1", "2", "mine"]);
      expect(merged[1]).toEqual(item("1", "one", true));
    });

    it("returns the local list itself when the server's change is already held", () => {
      const list = [item("1", "one")];
      const local = [item("1", "one", true), item("2", "two")];
      expect(mergeRemoteChange(local, list, [item("1", "one", true)])).toBe(local);
      const withItem = { items: local };
      expect(mergeRemoteChange(withItem, { items: list }, { items: [item("1", "one", true)] })).toBe(withItem);
    });

    it("an empty list on any side still merges item by item", () => {
      expect(mergeRemoteChange([item("mine", "added here")], [], [item("2", "two")])).toEqual([
        item("2", "two"),
        item("mine", "added here"),
      ]);
      expect(mergeRemoteChange([item("1", "one", true)], [item("1", "one")], [])).toEqual([]);
    });
  });

  describe("lists with nothing to match items by are replaced whole", () => {
    it("numbers", () => {
      expect(mergeRemoteChange([1, 5], [1], [1, 2])).toEqual([1, 2]);
    });

    it("a list of strings (tag ids, an order of card ids): the server's list wins whole", () => {
      // The local copy changed the list too.
      expect(mergeRemoteChange({ ...base, tags: ["mine"] }, base, { ...base, tags: ["a", "b"] }).tags).toEqual(["a", "b"]);
      expect(mergeRemoteChange(["a", "mine", "more"], ["a"], ["b"])).toEqual(["b"]);
    });

    it("objects without ids (a card's column history)", () => {
      const move = (to: string, at: string) => ({ from: "todo", to, at });
      const base2 = [move("doing", "t1")];
      const local = [move("doing", "t1"), move("done", "t2")];
      const remote = [move("doing", "t1"), move("blocked", "t3")];
      expect(mergeRemoteChange(local, base2, remote)).toEqual(remote);
    });

    it("a list that repeats an id", () => {
      const dup = [{ id: "1", n: 1 }, { id: "1", n: 2 }];
      expect(mergeRemoteChange([{ id: "1", n: 9 }], dup, [{ id: "1", n: 3 }])).toEqual([{ id: "1", n: 3 }]);
    });

    it("a list of ids against a list of objects", () => {
      expect(mergeRemoteChange(["a"], ["a"], [{ id: "a" }] as unknown as string[])).toEqual([{ id: "a" }]);
    });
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
