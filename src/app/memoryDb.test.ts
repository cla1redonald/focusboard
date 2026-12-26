/**
 * The in-memory database has to behave like the real one where the capture
 * code depends on it, or a test passes against something production never
 * does. Each case here is a place the review of pull request 98 found the two
 * apart.
 */
import { describe, it, expect } from "vitest";
import { FakeDb } from "./memoryDb";

function make() {
  const db = new FakeDb();
  db.uniques.t = [["owner", "key"]];
  return db;
}

describe("memoryDb", () => {
  it("stores none of a multi-row insert when one row breaks a rule", async () => {
    const db = make();
    db.seed("t", [{ id: "a", owner: "u", key: "k1" }]);
    const { error } = await db.client().from("t").insert([
      { owner: "u", key: "k2" },
      { owner: "u", key: "k1" },
    ]);
    expect(error?.code).toBe("23505");
    expect(db.rows("t")).toHaveLength(1);
  });

  it("checks the rows of one insert against each other", async () => {
    const db = make();
    const { error } = await db.client().from("t").insert([
      { owner: "u", key: "k1" },
      { owner: "u", key: "k1" },
    ]);
    expect(error?.code).toBe("23505");
    expect(db.rows("t")).toHaveLength(0);
  });

  it("changes none of a multi-row upsert when one row breaks a rule", async () => {
    const db = make();
    db.seed("t", [
      { id: "a", owner: "u", key: "k1", note: "old" },
      { id: "b", owner: "u", key: "k2", note: "old" },
    ]);
    const { error } = await db.client().from("t").upsert(
      [{ id: "a", note: "new" }, { id: "b", key: "k1" }],
      { onConflict: "id" }
    );
    expect(error?.code).toBe("23505");
    expect(db.rows("t").map((r) => r.note)).toEqual(["old", "old"]);
  });

  it("rejects an update that would leave two rows with the same unique value", async () => {
    const db = make();
    db.seed("t", [
      { id: "a", owner: "u", key: "k1" },
      { id: "b", owner: "u", key: "k2" },
    ]);
    const { error } = await db.client().from("t").update({ key: "k9" }).eq("owner", "u");
    expect(error?.code).toBe("23505");
    expect(db.rows("t").map((r) => r.key)).toEqual(["k1", "k2"]);
  });

  it("allows an update that keeps a row's own unique value", async () => {
    const db = make();
    db.seed("t", [{ id: "a", owner: "u", key: "k1" }]);
    const { error } = await db.client().from("t").update({ key: "k1", note: "x" }).eq("id", "a");
    expect(error).toBeNull();
  });

  it("never treats two nulls as a conflict in an upsert", async () => {
    const db = make();
    db.seed("t", [{ id: "a", owner: "u", key: null, note: "first" }]);
    const { error } = await db.client().from("t").upsert({ owner: "u", key: null, note: "second" }, { onConflict: "owner,key" });
    expect(error).toBeNull();
    expect(db.rows("t").map((r) => r.note)).toEqual(["first", "second"]);
  });

  it("treats one instant written two ways as equal", async () => {
    const db = make();
    db.seed("t", [{ id: "a", at: "2026-12-25T10:00:00.000Z" }]);
    const client = db.client();
    expect((await client.from("t").select("id").eq("at", "2026-12-25T10:00:00+00:00")).data).toHaveLength(1);
    expect((await client.from("t").select("id").lte("at", "2026-12-25T10:00:00+00:00")).data).toHaveLength(1);
    expect((await client.from("t").select("id").gte("at", "2026-12-25T11:00:00+01:00")).data).toHaveLength(1);
    expect((await client.from("t").select("id").lt("at", "2026-12-25T10:00:00+00:00")).data).toHaveLength(0);
    expect((await client.from("t").select("id").neq("at", "2026-12-25T10:00:00+00:00")).data).toHaveLength(0);
  });

  it("leaves rows with no value out of 'not equal', as the database does", async () => {
    const db = make();
    db.seed("t", [
      { id: "a", status: "ready" },
      { id: "b", status: null },
      { id: "c" },
      { id: "d", status: "done" },
    ]);
    const client = db.client();
    const ids = async (q: PromiseLike<{ data: unknown }>) => ((await q).data as { id: string }[]).map((r) => r.id);
    expect(await ids(client.from("t").select("id").neq("status", "ready"))).toEqual(["d"]);
    expect(await ids(client.from("t").select("id").not("status", "eq", "ready"))).toEqual(["d"]);
    expect(await ids(client.from("t").select("id").or("status.neq.ready,id.eq.a"))).toEqual(["a", "d"]);
    // "is not null" is a different question, and still answers for nulls.
    expect(await ids(client.from("t").select("id").not("status", "is", null))).toEqual(["a", "d"]);
  });
});
