import { describe, it, expect } from "vitest";
import { findAllAgentNameMentions } from "./parse.js";

describe("findAllAgentNameMentions", () => {
  it("returns every whole-token name, deduped, canonical casing", () => {
    expect(
      findAllAgentNameMentions("Admin and ana-bot, hi admin", [
        "admin",
        "ana-bot",
        "onboarding"
      ])
    ).toEqual(["admin", "ana-bot"]);
  });

  it("ignores partial-token matches", () => {
    expect(findAllAgentNameMentions("banana ana-bot", ["ana"])).toEqual([]);
  });

  it("returns empty when nobody is named", () => {
    expect(findAllAgentNameMentions("just text", ["admin", "ana"])).toEqual([]);
  });

  it("skips escaped occurrences (backslash, backticks, quotes)", () => {
    expect(findAllAgentNameMentions("ask \\Player", ["player"])).toEqual([]);
    expect(findAllAgentNameMentions("the `player` agent", ["player"])).toEqual(
      []
    );
    expect(findAllAgentNameMentions('a great "player"', ["player"])).toEqual(
      []
    );
  });

  it("escaping is per-occurrence and does not affect other names", () => {
    expect(
      findAllAgentNameMentions("\\player and admin", ["player", "admin"])
    ).toEqual(["admin"]);
  });

  it("keeps the name when any occurrence is unescaped", () => {
    expect(
      findAllAgentNameMentions("\\player then player again", ["player"])
    ).toEqual(["player"]);
  });

  it("still matches when a delimiter does not tightly wrap the name", () => {
    expect(
      findAllAgentNameMentions('the "best player" here', ["player"])
    ).toEqual(["player"]);
  });
});
