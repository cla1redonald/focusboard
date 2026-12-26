/**
 * Secrets that got past redactSecrets because of what stood in front of them,
 * and secrets that got past it because the text was cut first. From the
 * security review of pull request 98. Every value is made up, and built at run
 * time so the repo's secret scan has nothing to find in this file.
 */
import { describe, it, expect } from "vitest";
import { cutText, redactAndCut, redactSecrets } from "./captureRules";

/** CPU time, not wall-clock time: a paused or busy test worker does not count. */
function cpuMs(): number {
  const usage = (globalThis as unknown as { process: { cpuUsage(): { user: number; system: number } } }).process.cpuUsage();
  return (usage.user + usage.system) / 1000;
}

const NOTE = "[removed: looked like a secret]";
const plain = "sun" + "shine"; // a password with no digit, too short to look like one
const mixed = "Zx9" + "kQ2" + "mP7w";
const part = (n: number) => "a".repeat(n);

describe("a secret name inside the value of a harmless one", () => {
  it.each<[string, string, string]>([
    ["a label in front", `Note: DB_PASSWORD=${plain}`, `Note: DB_PASSWORD=${NOTE}`],
    ["a label in front, no space", `Note:DB_PASSWORD=${plain}`, `Note:DB_PASSWORD=${NOTE}`],
    ["two labels in front", `To: Env: DB_PASSWORD=${plain}`, `To: Env: DB_PASSWORD=${NOTE}`],
    ["an ordinary setting in front", `set a=DB_PASSWORD=${plain}`, `set a=DB_PASSWORD=${NOTE}`],
    ["a web address", `https://api.example.test/cb?client_secret=${plain}`, `https://api.example.test/cb?client_secret=${NOTE}`],
    [
      "a web address with several parameters",
      `https://api.example.test/cb?state=ab&page=2&client_secret=${plain}`,
      `https://api.example.test/cb?state=ab&page=2&client_secret=${NOTE}`,
    ],
    ["compact nested JSON", `{"db":{"password":"${plain}"}}`, `{"db":{"password":${NOTE}}}`],
    ["deeper compact JSON", `{"a":{"b":[{"client_secret":"${plain}"}]}}`, `{"a":{"b":[{"client_secret":${NOTE}}]}}`],
    ["a pair before it in compact JSON", `{"user":"app","password":"${plain}"}`, `{"user":"app","password":${NOTE}}`],
    ["JSON held in a JSON string", `{"body":"{\\"password\\":\\"${plain}\\"}"}`, `{"body":"{\\"password\\":${NOTE}}"}`],
    ["a limit in front", `max_token=4096 API_TOKEN=${plain}`, `max_token=4096 API_TOKEN=${NOTE}`],
    ["a quoted command", `run: "DB_PASSWORD=${plain}"`, `run: "DB_PASSWORD=${NOTE}"`],
    ["a word that names a secret in a sentence", `secret: PWD=${plain}`, `secret: PWD=${NOTE}`],
    ["the same, after 'is'", `the token is PWD=${plain}`, `the token is PWD=${NOTE}`],
    ["a command line option", `run --db-password=${plain}`, `run --db-password=${NOTE}`],
    ["a name run together", `run PGPASSWORD=${plain}`, `run PGPASSWORD=${NOTE}`],
    ["a name that starts with a digit", `2FA_SECRET=${plain}`, `2FA_SECRET=${NOTE}`],
  ])("is found after %s", (_what, input, expected) => {
    expect(redactSecrets(input)).toEqual({ text: expected, removed: 1 });
  });

  it("finds every one of several on a line", () => {
    const out = redactSecrets(`env: DB_PASSWORD=${plain} note:API_TOKEN=${mixed} x=1 CLIENT_SECRET=${plain}`);
    expect(out).toEqual({ text: `env: DB_PASSWORD=${NOTE} note:API_TOKEN=${NOTE} x=1 CLIENT_SECRET=${NOTE}`, removed: 3 });
  });

  it("is not fooled by a value that only starts like the note", () => {
    expect(redactSecrets(`DB_PASSWORD=[removed${mixed}`).text).toBe(`DB_PASSWORD=${NOTE}`);
  });

  it("gives the same answer when it is run on its own output", () => {
    const once = redactSecrets(`Note: DB_PASSWORD=${plain} and password: "${mixed}" and {"db":{"password":"${plain}"}}`);
    expect(once.removed).toBe(3);
    expect(redactSecrets(once.text)).toEqual({ text: once.text, removed: 0 });
  });

  it.each([
    "Note: call Sam at 3pm, room: 12",
    "https://example.test/list?page=2&sort=name&state=open",
    '{"db":{"host":"localhost","port":5432}}',
    "Re: Fwd: the password is changing on Friday",
  ])("leaves %s as it was", (input) => {
    expect(redactSecrets(input)).toEqual({ text: input, removed: 0 });
  });
});

// From the last review: formatting between a label and its value kept the value.
describe("a label with formatting around it", () => {
  it.each<[string, string, string]>([
    ["Slack bold", `*password:* ${mixed}`, `*password:* ${NOTE}`],
    ["Slack bold on the word alone", `*password*: ${mixed}`, `*password*: ${NOTE}`],
    ["Markdown bold", `**password:** ${mixed}`, `**password:** ${NOTE}`],
    ["Markdown bold on the word alone", `**password**: ${mixed}`, `**password**: ${NOTE}`],
    ["bold that starts earlier on the line", `**Office wifi password:** ${mixed}`, `**Office wifi password:** ${NOTE}`],
    ["bold with no space after it", `**password:**${mixed}`, `**password:**${NOTE}`],
    ["bold before a quoted phrase", `*password:* "${mixed} two"`, `*password:* ${NOTE}`],
    ["italics", `_password:_ ${mixed}`, `_password:_ ${NOTE}`],
    ["bold and italics", `*_password:_* ${mixed}`, `*_password:_* ${NOTE}`],
    ["strikethrough", `~password~: ${mixed}`, `~password~: ${NOTE}`],
    ["code marks", `\`password\`: ${mixed}`, `\`password\`: ${NOTE}`],
    ["a value in code marks", `password: \`${mixed}\``, `password: ${NOTE}`],
    ["an HTML tag closed after the colon", `<b>password:</b> ${mixed}`, `<b>password:</b> ${NOTE}`],
    ["an HTML tag closed before the colon", `<b>password</b>: ${mixed}`, `<b>password</b>: ${NOTE}`],
    ["two HTML tags", `<p><strong>password:</strong></p> ${mixed}`, `<p><strong>password:</strong></p> ${NOTE}`],
    ["a colon after 'is'", `the password is: ${mixed}`, `the password is: ${NOTE}`],
    ["a colon after 'was'", `the password was: ${mixed}`, `the password was: ${NOTE}`],
    ["a colon after 'is', two word label", `api key is: ${mixed}`, `api key is: ${NOTE}`],
    ["a colon after 'is', in bold", `*The password is:* ${mixed}`, `*The password is:* ${NOTE}`],
    ["bold that ends after 'is'", `*The password is* ${mixed}`, `*The password is* ${NOTE}`],
    ["a config name in bold", `*DB_PASSWORD:* ${plain}`, `*DB_PASSWORD:* ${NOTE}`],
    ["a config name in code marks", `\`DB_PASSWORD\` = ${plain}`, `\`DB_PASSWORD\` = ${NOTE}`],
    ["a config name, a colon after 'is'", `client_secret is: ${mixed}`, `client_secret is: ${NOTE}`],
    ["a fat arrow", `"password" => "${mixed}"`, `"password" => ${NOTE}`],
    ["a fat arrow, plain word", `'db_password'=>'${plain}'`, `'db_password'=>${NOTE}`],
    ["a walrus assignment", `password := "${mixed}"`, `password := ${NOTE}`],
    ["a typed const", `const password: string = "${mixed}"`, `const password: string = ${NOTE}`],
    ["a typed const with a config name", `const dbPassword: string = "${mixed}"`, `const dbPassword: string = ${NOTE}`],
  ])("loses its value: %s", (_what, input, expected) => {
    expect(redactSecrets(input)).toEqual({ text: expected, removed: 1 });
    expect(redactSecrets(expected)).toEqual({ text: expected, removed: 0 });
  });

  // Build logs print *** for a hidden value. Read as closing formatting, it
  // would make the next name the value, and the real one after it would stay.
  it("does not read a masked value as formatting", () => {
    expect(redactSecrets(`DB_PASSWORD: ***\nAPI_TOKEN= ${mixed}`).text).toBe(`DB_PASSWORD: ${NOTE}\nAPI_TOKEN= ${NOTE}`);
    expect(redactSecrets("password: *** host: server1.example")).toEqual({ text: "password: *** host: server1.example", removed: 0 });
  });

  it.each([
    "*Password:* please reset it",
    "**Token**: ask Sam",
    "<b>Password:</b> to be confirmed",
    "the password is: changing on Friday",
    "*secret:* bring a cake",
  ])("leaves %s as it was", (input) => {
    expect(redactSecrets(input)).toEqual({ text: input, removed: 0 });
  });
});

// A heading above a block of settings: the setting's name is not the secret.
describe("a secret label with a secret setting after it", () => {
  const labels = ["*Password:*", "**Token:**", "Password:", "The password is:", "<b>Secret:</b>"];
  const names = ["OAUTH2_TOKEN", "S3_SECRET", "PRODUCTION_DATABASE_PASSWORD"];
  const separators = [" = ", ": ", " : ", "= "];
  it.each(labels)("loses the setting's value after %s", (label) => {
    for (const name of names) {
      for (const written of [name, `"${name}"`, `*${name}*`, `<b>${name}</b>`, `_${name}_`]) {
        for (const separator of separators) {
          for (const value of [mixed, `"${mixed}"`]) {
            for (const gap of [" ", "\n"]) {
              expect(redactSecrets(`${label}${gap}${written}${separator}${value}`).text).not.toContain(mixed);
            }
          }
        }
      }
      expect(redactSecrets(`${label}\n*${name}:* ${mixed}`).text).not.toContain(mixed);
      expect(redactSecrets(`${label}\nA1_TOKEN: ${name}: ${mixed}`).text).not.toContain(mixed);
    }
  });

  it("finds the setting wherever it starts in what the label removes", () => {
    const settings = [
      `$OAUTH2_TOKEN = ${mixed}`, `$env:OAUTH2_TOKEN = ${mixed}`, `(OAUTH2_TOKEN = ${mixed})`, `x1y2z3:secret: ${mixed}`,
      `A1_TOKEN=B2_TOKEN: ${mixed}`, `A1_TOKEN: B2_TOKEN: C3_TOKEN: ${mixed}`, `export:S3_SECRET = "${mixed}"`,
    ];
    for (const label of [...labels, "API_KEY="]) {
      for (const setting of settings) expect(redactSecrets(`${label} ${setting}`).text).not.toContain(mixed);
    }
  });

  // From the security reviews of the first version of this, which kept them.
  it.each([
    ["password is ", "Summer" + "2024Secret", ": do not share it"],
    ["Password: ", "Winter" + "2024_Secret", " : use for the wifi"],
    ["Password: ", "blue-42" + "-pass", " : guest network"],
    ["Password: ", "WINTER_2024" + "_SECRET", " : guest network"],
  ])("loses a password that looks like a setting's name: %s", (before, value, after) => {
    const out = redactSecrets(before + value + after).text;
    expect(out).not.toContain(value);
    expect(out.startsWith(before + NOTE)).toBe(true);
  });

  it("loses a quoted value whole, whatever is in it", () => {
    expect(redactSecrets(`password: "my_secret: ${mixed} two three"`)).toEqual({ text: `password: ${NOTE}`, removed: 1 });
  });

  it("still loses a value that only looks a little like a setting", () => {
    for (const value of [`${mixed}=`, `${mixed}==`, `${mixed}_token`, `${mixed}_token==`]) {
      expect(redactSecrets(`Password: ${value}`).text).not.toContain(mixed);
      expect(redactSecrets(`*Password:* ${value} thanks`).text).not.toContain(mixed);
    }
  });
});

describe("a password in an address with no user name", () => {
  it("is removed", () => {
    const url = ["redis://", mixed].join(":") + "@cache.example.test:6379/0";
    expect(redactSecrets(`use ${url} now`)).toEqual({
      text: `use redis://:${NOTE}@cache.example.test:6379/0 now`,
      removed: 1,
    });
    expect(redactSecrets(["REDIS_URL=redis://", plain].join(":") + "@cache").text).toBe(`REDIS_URL=redis://:${NOTE}@cache`);
  });
});

describe("cutText and the note left for a secret", () => {
  it("cuts before the note, never through it", () => {
    const text = `Rotate ${NOTE} today`;
    for (let max = 8; max < 7 + NOTE.length; max++) expect(cutText(text, max).trim()).toBe("Rotate");
    expect(cutText(text, 7 + NOTE.length)).toBe(`Rotate ${NOTE}`);
    const card = "[removed: looked like a card number]";
    expect(cutText(`Pay ${card} now`, 20).trim()).toBe("Pay");
    expect(cutText(`Pay ${card} now`, 4 + card.length)).toBe(`Pay ${card}`);
  });
});

describe("redactAndCut", () => {
  const key = ["sk", "ant", "a1b2c3d4e5f6g7h8i9j0k1l2"].join("-");

  it("is redactSecrets for a short text", () => {
    expect(redactAndCut(`Rotate ${key} now`, 100)).toEqual({ text: `Rotate ${NOTE} now`, removed: 1 });
  });

  it("leaves nothing of a key that lies across the limit, wherever the limit falls", () => {
    for (let before = 500 - key.length - 2; before <= 502; before++) {
      const { text } = redactAndCut(`${"b".repeat(before - 1)} ${key} tail`, 500);
      expect(text.length).toBeLessThanOrEqual(500);
      expect(text).not.toContain("sk-");
      expect(text).toMatch(/^b+ ?(?:\[removed: looked like a secret\](?: t?a?i?l?)?)?$/);
    }
  });

  it("does not bring the start of a later secret into reach when earlier ones shrink", () => {
    // The first is long and shrinks to the note, so text from past the limit moves up.
    for (let gap = 0; gap < 700; gap += 7) {
      const { text } = redactAndCut(`password: ${part(499)}1 ${"b ".repeat(gap)}${key} ${"c ".repeat(9000)}`, 500);
      expect(text).not.toContain("sk-");
    }
  });

  it("leaves nothing of a quoted phrase, a card number or a key block that lies across the end of what is searched", () => {
    const phrase = ["correct", "horse", "battery", "staple42"].join(" ");
    const card = ["4242", "4242", "4242", "4242"].join(" ");
    const block = ["-----BEGIN ", "PRIVATE KEY-----"].join("") + "\nabcd efgh ".repeat(4000);
    for (const [secret, trace] of [[`password: "${phrase}"`, "correct"], [`card ${card}`, "4242"], [block, "abcd"]]) {
      // The searched stretch ends 900 characters in. The secret only lies across
      // that end from about 195 filler words, so the loop has to go well past it.
      for (let at = 800; at <= 1000; at += 1) {
        // A long value in front shrinks, so the end of the window can reach the result.
        const { text } = redactAndCut(`token=${part(480)} ${"b ".repeat(at - 780)}${secret} ${"c ".repeat(9000)}`, 500);
        expect(text).not.toContain(trace);
      }
    }
  });

  it("keeps the note when the whole text is one enormous secret", () => {
    expect(redactAndCut("sk-" + part(100_000), 10_000).text).toBe(NOTE);
    expect(redactAndCut(`a ${["sk", part(15_000)].join("-")} b`, 10_000).text).toBe(`a ${NOTE}`);
    expect(redactAndCut(`secret="${part(15_000)}1" b`, 10_000).text).toBe(`secret=${NOTE}`);
    expect(redactAndCut(`secret="${part(90_000)}`, 10_000).text).toBe(`secret=${NOTE}`);
  });

  it("fills the limit when there is nothing to remove", () => {
    expect(redactAndCut("word ".repeat(5000), 10_000).text).toHaveLength(10_000);
    expect(redactAndCut("x".repeat(50_000), 10_000).text).toHaveLength(10_000);
    expect(redactAndCut("ab" + "\u{1F600}".repeat(9000), 501).text).toHaveLength(500);
  });
});

describe("on 10,000 crafted characters", () => {
  it.each<[string, string]>([
    ["harmless names one after another", "a1:"],
    ["harmless names with values", "ab=cd&"],
    ["secret names with nothing after", "db_token="],
    ["secret names with an open quote", "db_token='"],
    ["secret names with an open quote and words", "db_token=\"a b "],
    ["secret names with escaped quotes", 'db_token=\\"\\\\"'],
    ["backslashes", "\\"],
    ["backslashes and quotes", '\\\\\\\\"'],
    ["names and spaces", `ab${" ".repeat(39)}`],
    ["a name with a long gap before the separator", `db_token${" ".repeat(39)}=${" ".repeat(39)}`],
    ["labels that chain", "the token is "],
    ["address starts with no user", "ab://:"],
    ["address starts with a long password", `ab://:${part(900)} `],
    ["dots and dashes", "-."],
    ["bold labels", "*password:* "],
    ["labels and a run of marks", `password${"*_~`".repeat(5)}`],
    ["labels, a separator and a run of marks", `password:${"*".repeat(6)} `],
    ["a mark, then labels that close it", `* password:* ${"x".repeat(5)}`],
    ["marks alone", "*_~`"],
    ["underscores", "_"],
    ["closing tags", "password</b></b>"],
    ["closing tags after a separator", "password:</b></b> "],
    ["closing tags cut short", "password:</bbbbbbbbb"],
    ["labels, 'is' and gaps", `password is${" ".repeat(5)}:${" ".repeat(40)}`],
    ["typed names", `password:${" ".repeat(5)}string${" ".repeat(5)}`],
    ["arrows", "db_password=>"],
    ["settings with gaps", `password: a1_token${" ".repeat(40)}`],
    ["settings that chain", "password: a1_token : "],
    ["labels packed together", "password:"],
    ["labels and backslashes packed together", "password:\\"],
    ["the start of the note", "password=[removed: looked like a "],
  ])("finishes quickly on %s", (_name, unit) => {
    for (const run of [redactSecrets, (text: string) => redactAndCut(text, 5000)]) {
      const input = unit.repeat(Math.ceil(10_000 / unit.length)).slice(0, 10_000);
      const before = cpuMs();
      run(input);
      expect(cpuMs() - before).toBeLessThan(250);
    }
  });
});

// From the final review of pull request 98.
describe("very long labelled secrets", () => {
  it("removes a quoted value with spaces that is longer than 200 characters", () => {
    const phrase = "maple river ".repeat(40).trim();
    expect(redactSecrets(`passphrase: "${phrase}" then call Sam`)).toEqual({
      text: `passphrase: ${NOTE} then call Sam`,
      removed: 1,
    });
    expect(redactAndCut(`${"word ".repeat(1990)}passphrase: "${phrase}" then call Sam`, 10_000).text).not.toMatch(/maple|river/);
  });

  it("removes the whole of a header or bearer token longer than 10,000 characters", () => {
    expect(redactSecrets(`Authorization: Basic ${part(20_000)} end`).text).toBe(`Authorization: Basic ${NOTE} end`);
    expect(redactSecrets(`curl -H "Bearer ${part(20_000)}" end`).text).toBe(`curl -H "Bearer ${NOTE}" end`);
  });
});
