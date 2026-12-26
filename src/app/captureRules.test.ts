import { describe, it, expect } from "vitest";
import {
  DEFAULT_RETENTION_DAYS,
  MAX_IGNORE_RULES,
  addIgnoreRule,
  applyDecision,
  buildEntries,
  captureCardId,
  cardFromSuggestion,
  countWaiting,
  expiresAt,
  fallbackSuggestion,
  ignoreRuleFor,
  isStillParsing,
  matchIgnore,
  modeFor,
  normalizeCaptureSettings,
  normalizeMatchValue,
  openSuggestions,
  protectedReason,
  provenanceOf,
  redactSecrets,
  removeIgnoreRule,
  shouldExpire,
  similarTitle,
  statedDates,
  suggestionsOf,
  utcDayKey,
  withIds,
} from "./captureRules";
import type { CaptureQueueItem } from "./captureTypes";

const NOW = Date.parse("2026-12-25T10:00:00.000Z");
const DAY = 86_400_000;

function item(overrides: Partial<CaptureQueueItem> = {}): CaptureQueueItem {
  return {
    id: "cap-1",
    user_id: "user-1",
    status: "ready",
    confidence: null,
    source: "email",
    raw_content: "Send the agenda to the venue",
    raw_metadata: {},
    parsed_cards: [{ id: "s1", title: "Send the agenda to the venue", confidence: 0.9 }],
    created_at: new Date(NOW - DAY).toISOString(),
    processed_at: new Date(NOW - DAY).toISOString(),
    snoozed_until: null,
    ...overrides,
  };
}

describe("normalizeCaptureSettings", () => {
  it("defaults every source to Review, with no rules and 30 days", () => {
    const settings = normalizeCaptureSettings(undefined);
    expect(settings).toEqual({ modes: {}, ignore: [], retentionDays: DEFAULT_RETENTION_DAYS });
    expect(modeFor(settings, "email")).toBe("review");
    expect(modeFor(settings, "in_app")).toBe("review");
  });

  it("drops modes and sources it does not know", () => {
    const settings = normalizeCaptureSettings({
      modes: { email: "digest", slack: "auto", telegram: "add", shortcut: "add" },
    });
    expect(settings.modes).toEqual({ email: "digest", shortcut: "add" });
    expect(modeFor(settings, "slack")).toBe("review");
  });

  it("keeps well-formed ignore rules, in comparison form, without repeats", () => {
    const settings = normalizeCaptureSettings({
      ignore: [
        { id: "r1", source: "email", kind: "sender", value: "Updates <News@Shop.example>", createdAt: "2026-12-01" },
        { id: "r2", source: "email", kind: "sender", value: "news@shop.example" },
        { source: "slack", kind: "channel", value: "#Deploys" },
        { source: "fax", kind: "sender", value: "x@y.example" },
        { source: "email", kind: "subject", value: "sale" },
        { source: "email", kind: "sender", value: "   " },
        "nonsense",
      ],
    });
    expect(settings.ignore.map((r) => [r.source, r.kind, r.value])).toEqual([
      ["email", "sender", "news@shop.example"],
      ["slack", "channel", "deploys"],
    ]);
    expect(settings.ignore[1].id).toBe("slack:channel:deploys");
  });

  it("uses 30 days when no retention period is stored", () => {
    expect(normalizeCaptureSettings({}).retentionDays).toBe(30);
    expect(normalizeCaptureSettings({ retentionDays: null }).retentionDays).toBe(30);
    expect(normalizeCaptureSettings({ retentionDays: undefined }).retentionDays).toBe(30);
  });

  it("keeps everything when a retention period is stored but cannot be read", () => {
    // Falling back to 30 days here would expire items under a period she did not choose.
    for (const bad of [-1, Number.NaN, "14", "never", 99999, true, {}]) {
      expect(normalizeCaptureSettings({ retentionDays: bad }).retentionDays).toBe(0);
    }
    expect(normalizeCaptureSettings({ retentionDays: 0 }).retentionDays).toBe(0);
    expect(normalizeCaptureSettings({ retentionDays: 14.9 }).retentionDays).toBe(14);
  });
});

describe("removeIgnoreRule", () => {
  const settings = normalizeCaptureSettings({
    modes: { slack: "digest" },
    ignore: [
      { id: "r1", source: "email", kind: "sender", value: "news@shop.example" },
      { id: "r2", source: "slack", kind: "channel", value: "deploys" },
    ],
    retentionDays: 7,
  });

  it("takes out the matching rule and leaves everything else as it was", () => {
    const next = removeIgnoreRule(settings, { source: "email", kind: "sender", value: " News@Shop.example" });
    expect(next.ignore.map((r) => r.id)).toEqual(["r2"]);
    expect(next.modes).toEqual({ slack: "digest" });
    expect(next.retentionDays).toBe(7);
  });

  it("changes nothing when no rule matches", () => {
    expect(removeIgnoreRule(settings, { source: "whatsapp", kind: "sender", value: "news@shop.example" })).toEqual(settings);
    expect(removeIgnoreRule(settings, { source: "email", kind: "channel", value: "news@shop.example" })).toEqual(settings);
  });
});

describe("provenanceOf", () => {
  it("reads sender, channel, subject and link from the usual keys", () => {
    expect(
      provenanceOf({ from: "Dana <dana@studio.example>", subject: " Venue  contract ", url: "https://mail.example/t/1" })
    ).toEqual({ sender: "Dana <dana@studio.example>", subject: "Venue contract", link: "https://mail.example/t/1" });
    expect(provenanceOf({ channel: "ops", permalink: "https://chat.example/p1" })).toEqual({
      channel: "ops",
      link: "https://chat.example/p1",
    });
  });

  it("never returns a link that is not http or https", () => {
    expect(provenanceOf({ url: "javascript:alert(1)" }).link).toBeUndefined();
    expect(provenanceOf({ url: "data:text/html,hello" }).link).toBeUndefined();
    expect(provenanceOf({ permalink: "not a url", link: "https://ok.example/" }).link).toBe("https://ok.example/");
  });

  it("copes with metadata that is not an object", () => {
    expect(provenanceOf(null)).toEqual({});
    expect(provenanceOf(["a"])).toEqual({});
  });
});

describe("ignore list", () => {
  it("matches a sender on the address, whatever the display name", () => {
    const settings = normalizeCaptureSettings({
      ignore: [{ source: "email", kind: "sender", value: "news@shop.example" }],
    });
    expect(matchIgnore(settings, "email", { from: "Winter Sale <NEWS@shop.example>" })?.value).toBe("news@shop.example");
    expect(matchIgnore(settings, "email", { from: "someone@else.example" })).toBeNull();
    // Same sender text arriving through another source is not covered by the rule.
    expect(matchIgnore(settings, "slack", { from: "news@shop.example" })).toBeNull();
  });

  it("matches a channel with or without the hash", () => {
    const settings = normalizeCaptureSettings({ ignore: [{ source: "slack", kind: "channel", value: "deploys" }] });
    expect(matchIgnore(settings, "slack", { channel: "#deploys" })).not.toBeNull();
    expect(matchIgnore(settings, "slack", { channel: "deploys-eu" })).toBeNull();
  });

  it("builds the one-tap rule from the sender, then the channel, else nothing", () => {
    expect(ignoreRuleFor("email", { from: "A <a@b.example>", channel: "x" })).toEqual({
      source: "email",
      kind: "sender",
      value: "a@b.example",
    });
    expect(ignoreRuleFor("slack", { channel: "#Ops", from: "me" })).toEqual({ source: "slack", kind: "channel", value: "ops" });
    // On Slack the "from" is the person capturing, so it is never used for a rule.
    expect(ignoreRuleFor("slack", { from: "me" })).toBeNull();
    expect(ignoreRuleFor("whatsapp", { chat: "Family" })).toEqual({ source: "whatsapp", kind: "channel", value: "family" });
    expect(ignoreRuleFor("shortcut", {})).toBeNull();
    expect(normalizeMatchValue("sender", "  Plain Name ")).toBe("plain name");
  });
});

describe("redactSecrets", () => {
  // Built at run time so the repo's secret scan has nothing to find in this file.
  const apiKey = ["sk", "ant", "a1b2c3d4e5f6g7h8i9j0k1l2"].join("-");
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "c2lnbmF0dXJlMTIz"].join(".");
  const pat = "fb_" + "pat_" + "A".repeat(10) + "1".repeat(10);

  it("removes provider keys, tokens and private key blocks", () => {
    const pem = ["-----BEGIN ", "PRIVATE KEY-----\nabc123\n-----END ", "PRIVATE KEY-----"].join("");
    const input = `Rotate ${apiKey} and ${jwt} then ${pat}\n${pem}\nthanks`;
    const { text, removed } = redactSecrets(input);
    expect(removed).toBe(4);
    expect(text).not.toContain(apiKey);
    expect(text).not.toContain(jwt);
    expect(text).not.toContain(pat);
    expect(text).not.toContain("abc123");
    expect(text).toContain("Rotate [removed: looked like a secret]");
    expect(text).toContain("thanks");
  });

  it("removes a labelled value but keeps the label and ordinary words", () => {
    const secretWord = "hunter" + "2pass";
    expect(redactSecrets(`wifi password: ${secretWord} for the office`).text).toBe(
      "wifi password: [removed: looked like a secret] for the office"
    );
    expect(redactSecrets("token: please resend it").removed).toBe(0);
    expect(redactSecrets("Password reset needed for Sam").removed).toBe(0);
  });

  it("removes a card number that passes the check digit, and leaves other long numbers", () => {
    const card = ["4242", "4242", "4242", "4242"].join(" ");
    expect(redactSecrets(`card ${card} exp soon`).text).toBe("card [removed: looked like a card number] exp soon");
    expect(redactSecrets("order 1234 5678 9012 3456 shipped").removed).toBe(0);
    expect(redactSecrets("call 07700 900123 after 3").removed).toBe(0);
  });

  // Published test numbers, one per card network, built at run time so the
  // repo's secret scan has nothing to find in this file.
  const testCards: [string, string][] = [
    ["Visa, 16 digits", ["4111", "1111", "1111", "1111"].join("")],
    ["Visa, 13 digits", ["4222", "2222", "2222", "2"].join("")],
    ["Mastercard", ["5555", "5555", "5555", "4444"].join("")],
    ["Mastercard 2-series", ["2223", "0031", "2200", "3222"].join("")],
    ["American Express", ["3782", "822463", "10005"].join("")],
    ["Discover", ["6011", "1111", "1111", "1117"].join("")],
    ["JCB", ["3530", "1113", "3330", "0000"].join("")],
    ["Diners Club", ["3056", "930902", "5904"].join("")],
    ["UnionPay", ["6200", "0000", "0000", "0005"].join("")],
  ];

  it.each(testCards)("removes a %s number", (_network, number) => {
    const out = redactSecrets(`Paid with ${number} yesterday`);
    expect(out).toEqual({ text: "Paid with [removed: looked like a card number] yesterday", removed: 1 });
  });

  it("removes a card number written in groups, with spaces or dashes", () => {
    const amex = ["3782", "822463", "10005"].join(" ");
    const visa = ["4111", "1111", "1111", "1111"].join("-");
    expect(redactSecrets(`cards: ${amex} and ${visa}.`).text).toBe(
      "cards: [removed: looked like a card number] and [removed: looked like a card number]."
    );
  });

  it("leaves a number that starts like a card but fails the check digit", () => {
    const almost = ["4111", "1111", "1111", "1112"].join(" ");
    const input = `ref ${almost} on the form`;
    expect(redactSecrets(input)).toEqual({ text: input, removed: 0 });
  });

  // Each of these passes the card check digit by chance, as about one long
  // number in ten does, but no payment card starts or is sized like it.
  it.each([
    ["an order number in three groups", ["026", "1234567", "1234560"].join("-")],
    ["a parcel tracking number", ["9400", "1118", "9922", "3855"].join("")],
    ["a reference starting with 7", ["7770", "0011", "2233", "4452"].join("")],
    ["a reference starting with 20", ["2021", "2250", "0012", "347"].join("")],
    ["a 15 digit number starting with 4", ["4432", "1234", "5678", "904"].join("")],
  ])("leaves %s as it was", (_what, number) => {
    const input = `Chase ${number} with the courier`;
    expect(redactSecrets(input)).toEqual({ text: input, removed: 0 });
  });

  // Each pattern has an upper bound on how far it reads, so text made to look
  // like the start of a token over and over cannot make removal slow.
  describe("on long crafted text", () => {
    const repeated = (unit: string, length: number) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

    const keyBlockStart = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    it.each<[string, string, string]>([
      ["token starts that never complete", "", "-eyJ"],
      ["a token's first part with no second", "", "-eyJaaaaaaaaaa"],
      ["a token's first part, then starts that never complete", "eyJaaaaaaaaaaa.", "-eyJ"],
      ["key prefixes", "", "sk-a "],
      ["key block openings", "", "-----BEGIN A "],
      ["key block endings after an opening", keyBlockStart, "-----END PRIVATE KEY "],
      ["labels with no value", "", "token : "],
      ["labels with an open quote", "", "secret='abcdef "],
      ["spaced digits", "", "1 "],
      ["dashed digits", "", "1-1 "],
    ])("finishes quickly on %s", (_name, prefix, unit) => {
      const input = prefix + repeated(unit, 100_000);
      const started = performance.now();
      redactSecrets(input);
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it("still removes a long real-sized token and key block whole", () => {
      const part = (n: number) => "a".repeat(n);
      const longJwt = [`eyJ${part(1500)}`, part(6000), part(600)].join(".");
      const longKey = ["sk", "ant", part(200)].join("-");
      const pem = [["-----BEGIN RSA ", "PRIVATE KEY-----"].join(""), part(6400), ["-----END RSA ", "PRIVATE KEY-----"].join("")].join("\n");
      expect(redactSecrets(`a ${longJwt} b`)).toEqual({ text: "a [removed: looked like a secret] b", removed: 1 });
      expect(redactSecrets(`a ${longKey} b`)).toEqual({ text: "a [removed: looked like a secret] b", removed: 1 });
      expect(redactSecrets(`a ${pem} b`)).toEqual({ text: "a [removed: looked like a secret] b", removed: 1 });
    });

    // The bounds must not leave part of a secret behind. A capture is cut to
    // 10,000 characters before it is searched, so anything up to that length
    // has to go whole, however its parts are sized.
    const part = (n: number) => "a".repeat(n);
    const whole = { text: "a [removed: looked like a secret] b", removed: 1 };
    it.each<[string, string]>([
      ["a token with a 3,000 character first part", [`eyJ${part(3000)}`, part(100), part(100)].join(".")],
      ["a token with a 9,000 character middle part", [`eyJ${part(100)}`, part(9000), part(100)].join(".")],
      ["a token with a 3,000 character last part", [`eyJ${part(100)}`, part(100), part(3000)].join(".")],
      ["a token as long as a capture can be", [`eyJ${part(4000)}`, part(4000), part(1900)].join(".")],
      ["a provider key of 600 characters", ["sk", part(600)].join("-")],
      ["a provider key as long as a capture can be", ["sk", part(9900)].join("-")],
      ["a hosting token of 600 characters", "gh" + "p_" + part(600)],
      ["a chat token of 600 characters", "xo" + "xb-" + part(600)],
      ["an access token of 600 characters", "fb_" + "pat_" + part(600)],
    ])("removes %s whole", (_what, secret) => {
      expect(redactSecrets(`a ${secret} b`)).toEqual(whole);
    });

    it("removes a labelled value whole, however long it is", () => {
      const value = part(4999) + "1";
      expect(redactSecrets(`password: ${value} b`)).toEqual({
        text: "password: [removed: looked like a secret] b",
        removed: 1,
      });
      expect(redactSecrets(`secret="${part(9000)}1" b`).text).toBe("secret=[removed: looked like a secret] b");
    });

    // The wider bounds and the long-token pattern, tried on text made to make
    // each of them read as far as it can and then fail.
    it.each<[string, string]>([
      ["long token starts cut short of the limit", repeated("-eyJ", 2040) + " "],
      ["a token's first two parts, with no third", `eyJ${part(12)}.${part(9000)} `],
      ["long quoted values with no closing quote", `secret='${part(9000)} `],
      ["long values closed by the wrong quote", `token="${part(9000)}' `],
      ["key prefixes with a long tail", `sk-${part(9000)} `],
    ])("finishes quickly on %s", (_name, unit) => {
      const input = repeated(unit, 200_000);
      const started = performance.now();
      redactSecrets(input);
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it("removes an unfinished key block to the end of the text", () => {
      const open = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
      expect(redactSecrets(`note ${open}\n${"A".repeat(9000)}`)).toEqual({
        text: "note [removed: looked like a secret]",
        removed: 1,
      });
    });
  });

  it("leaves ordinary text untouched", () => {
    const plain = "Book the boiler service for Tuesday and email the landlord.";
    expect(redactSecrets(plain)).toEqual({ text: plain, removed: 0 });
  });
});

describe("suggestions", () => {
  it("gives legacy suggestions ids by position and keeps existing ids", () => {
    const out = withIds([
      { title: "A", confidence: 1 },
      { id: "s1", title: "B", confidence: 1 },
      { id: "s1", title: "C", confidence: 1 },
    ]);
    expect(out.map((s) => s.id)).toEqual(["s2", "s1", "s3"]);
    expect(new Set(out.map((s) => s.id)).size).toBe(3);
  });

  it("builds a fallback from the first line and marks it as not parsed", () => {
    const s = fallbackSuggestion("\n  Call the plumber  \nabout the leak under the sink");
    expect(s).toMatchObject({ id: "s1", title: "Call the plumber", parsed: false, confidence: 0 });
    expect(s.notes).toContain("about the leak");
    expect(fallbackSuggestion("x".repeat(300)).title).toHaveLength(120);
    expect(fallbackSuggestion("", undefined).title).toBe("Captured item");
    expect(fallbackSuggestion("Short").notes).toBeUndefined();
  });

  it("shows a fallback for a ready capture with nothing stored, so it can always be cleared", () => {
    const empty = item({ parsed_cards: [] });
    expect(suggestionsOf(empty, NOW)).toHaveLength(1);
    expect(suggestionsOf(empty, NOW)[0].parsed).toBe(false);
    expect(suggestionsOf(item({ parsed_cards: null }), NOW)).toHaveLength(1);
  });

  it("waits a minute for the model before offering the raw text", () => {
    const fresh = item({ status: "pending", parsed_cards: null, created_at: new Date(NOW - 5_000).toISOString() });
    expect(isStillParsing(fresh, NOW)).toBe(true);
    expect(suggestionsOf(fresh, NOW)).toEqual([]);
    const late = item({ status: "pending", parsed_cards: null, created_at: new Date(NOW - 61_000).toISOString() });
    expect(isStillParsing(late, NOW)).toBe(false);
    expect(openSuggestions(late, NOW)).toHaveLength(1);
  });

  it("ignores stored entries that are not usable suggestions", () => {
    const messy = item({ parsed_cards: [null, { title: "" }, { title: "Real one", confidence: 0.5 }] as never });
    expect(suggestionsOf(messy, NOW).map((s) => s.title)).toEqual(["Real one"]);
  });

  it("decides one suggestion and leaves its siblings alone", () => {
    const start = [
      { id: "s1", title: "One", confidence: 0.9 },
      { id: "s2", title: "Two", confidence: 0.9 },
    ];
    const first = applyDecision(start, "s2", "accepted", "2026-12-25T10:00:00.000Z", {
      cardId: "card-9",
      edits: { title: "Two, edited" },
    });
    expect(first.changed).toBe(true);
    expect(first.allDecided).toBe(false);
    expect(first.suggestions[0]).toEqual(start[0]);
    expect(first.suggestions[1]).toMatchObject({ title: "Two, edited", decision: "accepted", cardId: "card-9" });
    const second = applyDecision(first.suggestions, "s1", "dismissed", "2026-12-25T10:01:00.000Z");
    expect(second.allDecided).toBe(true);
    expect(second.suggestions[1].decision).toBe("accepted");
  });

  it("does not overwrite a decision that was already made", () => {
    const decided = [{ id: "s1", title: "One", confidence: 1, decision: "accepted" as const, cardId: "card-1" }];
    const again = applyDecision(decided, "s1", "dismissed", "2026-12-25T10:00:00.000Z");
    expect(again.changed).toBe(false);
    expect(again.previous).toBe("accepted");
    expect(again.suggestions[0].decision).toBe("accepted");
    expect(applyDecision(decided, "nope", "dismissed", "x").changed).toBe(false);
  });

  it("derives the card id from the capture and suggestion", () => {
    expect(captureCardId("abc", "s2")).toBe("cap_abc_s2");
  });
});

describe("similarTitle", () => {
  it("matches the same words whatever the case and punctuation", () => {
    expect(similarTitle("Renew the van insurance!", "renew the VAN insurance")).toBe(true);
    expect(similarTitle("Renew the van insurance", "Renew the van insurance today")).toBe(true);
  });

  it("does not match different tasks or very short titles", () => {
    expect(similarTitle("Renew the van insurance", "Renew the gym membership")).toBe(false);
    expect(similarTitle("Tax", "tax")).toBe(false);
    expect(similarTitle("Call Sam", "Call Pat")).toBe(false);
  });
});

describe("protectedReason", () => {
  it("flags money, tax, legal and security wording", () => {
    expect(protectedReason(item({ raw_content: "Invoice 204 is overdue" }), NOW)).toBe("money");
    expect(protectedReason(item({ raw_content: "It costs £40 a month" }), NOW)).toBe("money");
    expect(protectedReason(item({ raw_content: "HMRC letter arrived" }), NOW)).toBe("tax");
    expect(protectedReason(item({ raw_content: "Sign the contract" }), NOW)).toBe("legal");
    expect(protectedReason(item({ raw_content: "Unusual login attempt on your account" }), NOW)).toBe("security");
  });

  it("flags a date that is still ahead, from the text or from a suggestion", () => {
    expect(protectedReason(item({ raw_content: "Dentist on 2027-01-09" }), NOW)).toBe("date");
    expect(protectedReason(item({ raw_content: "Dentist on 9 January" }), NOW)).toBe("date");
    expect(
      protectedReason(
        item({ parsed_cards: [{ id: "s1", title: "Send the agenda", confidence: 1, dueDate: "2027-02-01" }] }),
        NOW
      )
    ).toBe("date");
  });

  it("stops protecting once the date has passed", () => {
    const old = item({ raw_content: "Dentist on 9 January", created_at: "2026-01-02T09:00:00.000Z" });
    expect(protectedReason(old, NOW)).toBeNull();
    expect(protectedReason(item({ raw_content: "Dentist was 2026-03-01" }), NOW)).toBeNull();
  });

  it("returns null for an ordinary note", () => {
    expect(protectedReason(item(), NOW)).toBeNull();
    expect(protectedReason(item({ raw_content: "Repay the favour to Sam, maybe lunch" }), NOW)).toBeNull();
  });

  it("reads a date with no year as its next occurrence after the capture", () => {
    const captured = Date.parse("2026-12-20T00:00:00.000Z");
    expect(statedDates("back on 3 Jan", captured)).toEqual([Date.UTC(2027, 0, 3)]);
    expect(statedDates("by Dec 31st", captured)).toEqual([Date.UTC(2026, 11, 31)]);
    expect(statedDates("on 31 February", captured)).toEqual([]);
  });
});

describe("expiry", () => {
  const settings = normalizeCaptureSettings({ retentionDays: 14 });

  it("never expires an item that has not been shown, however old it is", () => {
    const unseen = item({ created_at: new Date(NOW - 400 * DAY).toISOString(), first_shown_at: null });
    expect(expiresAt(unseen, settings)).toBeNull();
    expect(shouldExpire(unseen, settings, NOW)).toBe(false);
    // Before the migration the column is missing altogether.
    expect(shouldExpire(item({ created_at: new Date(NOW - 400 * DAY).toISOString() }), settings, NOW)).toBe(false);
  });

  it("counts from when it was first shown, not from when it arrived", () => {
    const shownYesterday = item({
      created_at: new Date(NOW - 400 * DAY).toISOString(),
      first_shown_at: new Date(NOW - DAY).toISOString(),
    });
    expect(shouldExpire(shownYesterday, settings, NOW)).toBe(false);
    expect(shouldExpire(shownYesterday, settings, NOW + 13 * DAY)).toBe(true);
  });

  it("expires exactly at the end of the retention period", () => {
    const shown = item({ first_shown_at: new Date(NOW - 14 * DAY).toISOString() });
    expect(shouldExpire(shown, settings, NOW - 1)).toBe(false);
    expect(shouldExpire(shown, settings, NOW)).toBe(true);
  });

  it("keeps everything when retention is 0", () => {
    const shown = item({ first_shown_at: new Date(NOW - 900 * DAY).toISOString() });
    expect(shouldExpire(shown, normalizeCaptureSettings({ retentionDays: 0 }), NOW)).toBe(false);
  });

  it("does not expire an item she snoozed until after the snooze ends plus the period", () => {
    const snoozed = item({
      first_shown_at: new Date(NOW - 20 * DAY).toISOString(),
      snoozed_until: new Date(NOW - 2 * DAY).toISOString(),
    });
    expect(shouldExpire(snoozed, settings, NOW)).toBe(false);
    expect(shouldExpire(snoozed, settings, NOW + 12 * DAY)).toBe(true);
  });

  it("only ever applies to items still awaiting triage", () => {
    const shown = new Date(NOW - 30 * DAY).toISOString();
    for (const status of ["dismissed", "auto_added", "expired"] as const) {
      expect(shouldExpire(item({ status, first_shown_at: shown }), settings, NOW)).toBe(false);
    }
    expect(shouldExpire(item({ status: "pending", first_shown_at: shown }), settings, NOW)).toBe(true);
  });
});

describe("inbox entries", () => {
  const digest = (id: string, created: string, source: CaptureQueueItem["source"] = "email") =>
    item({ id, source, created_at: created, raw_metadata: { fb_mode: "digest" }, parsed_cards: [fallbackSuggestion(id)] });

  it("rolls a digest source into one entry per source per day", () => {
    const items = [
      digest("d1", "2026-12-24T09:00:00.000Z"),
      item({ id: "c1" }),
      digest("d2", "2026-12-24T15:00:00.000Z"),
      digest("d3", "2026-12-23T15:00:00.000Z"),
      digest("d4", "2026-12-24T16:00:00.000Z", "slack"),
    ];
    const entries = buildEntries(items, utcDayKey);
    expect(entries.map((e) => e.key)).toEqual([
      "digest:email:2026-12-24",
      "c1",
      "digest:email:2026-12-23",
      "digest:slack:2026-12-24",
    ]);
    const first = entries[0];
    expect(first.kind === "digest" && first.items.map((i) => i.id)).toEqual(["d1", "d2"]);
  });

  it("counts open suggestions, parsing captures and digest entries, not rows", () => {
    const items = [
      item({
        id: "multi",
        parsed_cards: [
          { id: "s1", title: "One", confidence: 1 },
          { id: "s2", title: "Two", confidence: 1, decision: "accepted" },
          { id: "s3", title: "Three", confidence: 1 },
        ],
      }),
      item({ id: "parsing", status: "pending", parsed_cards: null, created_at: new Date(NOW - 1000).toISOString() }),
      item({ id: "empty", parsed_cards: [] }),
      digest("d1", "2026-12-24T09:00:00.000Z"),
      digest("d2", "2026-12-24T10:00:00.000Z"),
    ];
    // 2 open in "multi" + 1 parsing + 1 fallback for "empty" + 1 digest entry.
    expect(countWaiting(items, NOW, utcDayKey)).toBe(5);
  });

  it("does not count a digest whose items are all decided", () => {
    const done = item({
      id: "d1",
      raw_metadata: { fb_mode: "digest" },
      parsed_cards: [{ id: "s1", title: "Notice", confidence: 0, decision: "dismissed" }],
    });
    expect(countWaiting([done], NOW, utcDayKey)).toBe(0);
  });
});

describe("cardFromSuggestion", () => {
  const columns = [
    { id: "backlog", order: 0 },
    { id: "doing", order: 1 },
    { id: "done", order: 2, isTerminal: true },
  ];

  it("describes a new card under an id made from the capture and the suggestion", () => {
    const card = cardFromSuggestion(
      "cap-1",
      { id: "s2", title: "  Book the room ", confidence: 0.5, swimlane: "personal", dueDate: "2027-01-14", notes: "For Thursday", suggestedColumn: "doing" },
      undefined,
      columns
    );
    expect(card).toEqual({
      id: "cap_cap-1_s2",
      column: "doing",
      title: "Book the room",
      swimlane: "personal",
      tags: undefined,
      dueDate: "2027-01-14",
      notes: "For Thursday",
    });
  });

  it("gives the same id every time, so accepting twice cannot make two cards", () => {
    const suggestion = { id: "s1", title: "Send the agenda", confidence: 0.9 };
    expect(cardFromSuggestion("cap-1", suggestion, undefined, columns)?.id).toBe(
      cardFromSuggestion("cap-1", suggestion, { title: "Edited" }, columns)?.id
    );
    expect(cardFromSuggestion("cap-2", suggestion, undefined, columns)?.id).not.toBe(
      cardFromSuggestion("cap-1", suggestion, undefined, columns)?.id
    );
  });

  it("uses her edits over the suggestion", () => {
    const card = cardFromSuggestion(
      "cap-1",
      { id: "s1", title: "Send the agenda", confidence: 0.9 },
      { title: "Send the final agenda", suggestedColumn: "doing", tags: ["high"] },
      columns
    );
    expect(card).toMatchObject({ title: "Send the final agenda", column: "doing", tags: ["high"], swimlane: "work" });
  });

  it("falls back to the default column when the suggested one is not on the board", () => {
    const suggestion = { id: "s1", title: "Send the agenda", confidence: 0.9, suggestedColumn: "nowhere" };
    expect(cardFromSuggestion("cap-1", suggestion, undefined, columns)?.column).toBe("backlog");
    expect(cardFromSuggestion("cap-1", suggestion, undefined, [{ id: "done", order: 0, isTerminal: true }, { id: "inbox", order: 1 }])?.column).toBe("inbox");
    expect(cardFromSuggestion("cap-1", suggestion, undefined, undefined)?.column).toBe("backlog");
  });

  it("returns nothing for an empty title", () => {
    expect(cardFromSuggestion("cap-1", { id: "s1", title: "x", confidence: 0 }, { title: "   " }, columns)).toBeNull();
  });
});

describe("addIgnoreRule", () => {
  const empty = normalizeCaptureSettings(undefined);

  it("adds a rule in its normalised form and keeps the rest of her settings", () => {
    const start = normalizeCaptureSettings({ modes: { slack: "digest" }, retentionDays: 7 });
    const next = addIgnoreRule(start, { source: "email", kind: "sender", value: "Shop <News@Shop.example>" }, "2026-12-25T10:00:00.000Z");
    expect(next).toEqual({
      modes: { slack: "digest" },
      retentionDays: 7,
      ignore: [{ id: "email:sender:news@shop.example", source: "email", kind: "sender", value: "news@shop.example", createdAt: "2026-12-25T10:00:00.000Z" }],
    });
    // The rule it stores is one matchIgnore then applies.
    expect(matchIgnore(next!, "email", { from: "news@shop.example" })?.id).toBe("email:sender:news@shop.example");
    expect(start.ignore).toEqual([]);
  });

  it("does not add the same rule twice", () => {
    const once = addIgnoreRule(empty, { source: "slack", kind: "channel", value: "#ops" }, "t")!;
    expect(addIgnoreRule(once, { source: "slack", kind: "channel", value: "ops" }, "t")).toBeNull();
  });

  it("refuses an empty value and a full list", () => {
    expect(addIgnoreRule(empty, { source: "email", kind: "sender", value: "  " }, "t")).toBeNull();
    let full = empty;
    for (let i = 0; i < MAX_IGNORE_RULES; i++) {
      full = addIgnoreRule(full, { source: "email", kind: "sender", value: `sender${i}@list.example` }, "t")!;
    }
    expect(full.ignore).toHaveLength(MAX_IGNORE_RULES);
    expect(addIgnoreRule(full, { source: "email", kind: "sender", value: "one-more@list.example" }, "t")).toBeNull();
  });

  it("survives a round trip through stored settings, whatever order the keys come back in", () => {
    const next = addIgnoreRule(empty, { source: "email", kind: "sender", value: "news@shop.example" }, "2026-12-25T10:00:00.000Z")!;
    const rule = next.ignore[0];
    const reordered = { retentionDays: next.retentionDays, ignore: [{ value: rule.value, createdAt: rule.createdAt, kind: rule.kind, source: rule.source, id: rule.id }], modes: {} };
    expect(normalizeCaptureSettings(JSON.parse(JSON.stringify(reordered)))).toEqual(next);
  });
});
