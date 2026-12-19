import { describe, expect, it } from "vite-plus/test";

import { type LocalVoiceControlManifest, parseLocalVoiceCommand } from "./localVoiceControl";

const tools = [
  { id: "long-plank", label: "Long plank", aliases: ["plank"] },
  { id: "short-saw", label: "Short saw", aliases: ["saw"] },
  { id: "spear", label: "Spear" },
];
const vests = [
  { id: "heavy", label: "Heavy vest", aliases: ["heavy"] },
  { id: "light", label: "Light vest", aliases: ["light"] },
];

/** Invented lab: a Workshop Sandbox with a Tool Bench, shaped like a real manifest. */
const WORKSHOP: LocalVoiceControlManifest = {
  name: "Workshop Sandbox",
  fields: [
    { key: "playerTool", role: "self", kind: "tool", synonyms: ["tool"], values: tools },
    { key: "partnerTool", role: "opponent", kind: "tool", synonyms: ["tool"], values: tools },
    { key: "playerVest", role: "self", kind: "vest", synonyms: ["vest", "apron"], values: vests },
    { key: "partnerVest", role: "opponent", kind: "vest", values: vests },
    { key: "partnerCount", role: "count", kind: "count", synonyms: ["helpers"], min: 1, max: 6 },
    {
      key: "partnerMode",
      role: "mode",
      kind: "mode",
      values: [
        { id: "active", label: "Active", aliases: ["fight back"] },
        { id: "passive", label: "Passive", aliases: ["idle"] },
      ],
    },
  ],
};

const parse = (text: string) => parseLocalVoiceCommand(text, WORKSHOP);

describe("parseLocalVoiceCommand", () => {
  it("reads single commands for me, the partner, the count and the mode", () => {
    expect(parse("Give me a long plank")).toEqual({ playerTool: "long-plank" });
    expect(parse("switch to spears please")).toEqual({ playerTool: "spear" });
    expect(parse("Put me in a heavy vest.")).toEqual({ playerVest: "heavy" });
    expect(parse("give the opponent a short saw")).toEqual({ partnerTool: "short-saw" });
    expect(parse("give them a light vest")).toEqual({ partnerVest: "light" });
    expect(parse("spawn two opponents")).toEqual({ partnerCount: 2 });
    expect(parse("set count to 3")).toEqual({ partnerCount: 3 });
    expect(parse("put 4 bots")).toEqual({ partnerCount: 4 });
    expect(parse("make them fight back")).toEqual({ partnerMode: "active" });
    expect(parse("set them passive")).toEqual({ partnerMode: "passive" });
    expect(parse("Okay, can you give me a plank")).toEqual({ playerTool: "long-plank" });
    expect(parse("I want a long plank")).toEqual({ playerTool: "long-plank" });
    expect(parse("make opponents idle")).toEqual({ partnerMode: "passive" });
    expect(parse("set passive")).toEqual({ partnerMode: "passive" });
  });

  it("uses the manifest for refills and scene changes relative to the speaker", () => {
    const bench: LocalVoiceControlManifest = {
      name: "Workshop Bench",
      fields: [
        {
          key: "stock",
          role: "self",
          kind: "ammo",
          values: [{ id: "full", label: "Supplies", aliases: ["more supplies"] }],
        },
        {
          key: "structure",
          role: "mode",
          kind: "structure",
          values: [{ id: "shed", label: "Building", aliases: ["building in front of"] }],
        },
        {
          key: "area",
          role: "mode",
          kind: "location",
          values: [{ id: "next", label: "New map" }],
        },
        {
          key: "pace",
          role: "mode",
          kind: "behavior",
          synonyms: ["opponent behavior"],
          values: [{ id: "idle", label: "Idle" }],
        },
      ],
    };
    const read = (text: string) => parseLocalVoiceCommand(text, bench);
    for (const text of [
      "refill my supplies",
      "re-fill my supplies",
      "re fill my supplies",
      "give me more supplies",
    ]) {
      expect(read(text), text).toEqual({ stock: "full" });
    }
    expect(read("spawn a building in front of me")).toEqual({ structure: "shed" });
    expect(read("put me on a new map")).toEqual({ area: "next" });
    expect(read("make opponents idle")).toEqual({ pace: "idle" });
    for (const text of [
      "set me to idle",
      "can you refill my supplies?",
      "don't refill my supplies",
      "for example refill my supplies",
      "what if I put me on a new map",
    ]) {
      expect(read(text), text).toBeNull();
    }
  });

  it("reads compound commands for both roles and mixed clauses into one patch", () => {
    expect(parse("give both the player and the partner heavy vest and long plank")).toEqual({
      playerVest: "heavy",
      partnerVest: "heavy",
      playerTool: "long-plank",
      partnerTool: "long-plank",
    });
    expect(parse("give me a spear and give the opponent a short saw")).toEqual({
      playerTool: "spear",
      partnerTool: "short-saw",
    });
    expect(parse("give me a spear and the enemy a light vest")).toEqual({
      playerTool: "spear",
      partnerVest: "light",
    });
    expect(parse("spawn three helpers and make them idle")).toEqual({
      partnerCount: 3,
      partnerMode: "passive",
    });
  });

  it("leaves questions, negation, examples and feedback to the call", () => {
    for (const text of [
      "",
      "   ",
      "give me a long plank?",
      "I have a long plank",
      "I use the plank",
      "set me to idle",
      "can you tell me what the long plank does",
      "should I use the spear",
      "what if they fight back",
      "don't give me a spear",
      "give me a plank instead of a saw",
      "for example, give me a spear",
      "if I say give me a spear, do it",
      "The grip feels weird when swinging, let's fix the animation",
      "give me a long plank, the grip feels weird",
    ]) {
      expect(parse(text), text).toBeNull();
    }
  });

  it("refuses commands the manifest cannot carry out in full", () => {
    expect(parse("spawn nine opponents")).toBeNull();
    expect(parse("give me a hammer")).toBeNull();
    expect(parse("give me a long plank and a short saw")).toBeNull();
    expect(
      parseLocalVoiceCommand("give the opponent a spear", {
        name: "Solo Bench",
        fields: [{ key: "tool", role: "self", kind: "tool", values: tools }],
      }),
    ).toBeNull();
  });

  it("reads US speech against a UK-spelled manifest and role words inside synonyms", () => {
    const shades = [{ id: "heavy", label: "Heavy" }];
    const paintShop: LocalVoiceControlManifest = {
      name: "Paint Bench",
      fields: [
        { key: "playerTool", role: "self", kind: "tool", values: tools },
        { key: "partnerTool", role: "opponent", kind: "tool", values: tools },
        { key: "playerCoat", role: "self", kind: "armour", synonyms: ["my armor"], values: shades },
        {
          key: "partnerCoat",
          role: "opponent",
          kind: "armour",
          synonyms: ["their armor"],
          values: shades,
        },
        {
          key: "playerTint",
          role: "self",
          kind: "colour",
          values: [{ id: "grey", label: "Grey" }],
        },
      ],
    };
    const read = (text: string) => parseLocalVoiceCommand(text, paintShop);
    expect(read("Give both the player and the opponent heavy armor and long planks")).toEqual({
      playerCoat: "heavy",
      partnerCoat: "heavy",
      playerTool: "long-plank",
      partnerTool: "long-plank",
    });
    expect(read("Give me heavy armor")).toEqual({ playerCoat: "heavy" });
    expect(read("I'd like heavy armor")).toEqual({ playerCoat: "heavy" });
    expect(read("Give them heavy armor")).toEqual({ partnerCoat: "heavy" });
    expect(read("switch my color to gray")).toEqual({ playerTint: "grey" });
    expect(read("give me heavy armor and fix the colors")).toBeNull();
  });
});
