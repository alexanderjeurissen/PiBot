import { describe, expect, it } from "vitest";
import { isShortcutKey } from "../src/shortcuts/match.ts";

describe("isShortcutKey", () => {
  it("matches the letter the layout types, not the US-QWERTY position", () => {
    // Dvorak: the key labelled N sits where QWERTY has L, and B sits where QWERTY has N.
    expect(isShortcutKey({ key: "n", code: "KeyL" }, "n")).toBe(true);
    expect(isShortcutKey({ key: "b", code: "KeyN" }, "n")).toBe(false);
  });

  it("ignores case, so Shift shortcuts match", () => {
    expect(isShortcutKey({ key: "E", code: "KeyE" }, "e")).toBe(true);
  });

  it("matches symbols by the character typed", () => {
    expect(isShortcutKey({ key: "/", code: "Slash" }, "/")).toBe(true);
    // AZERTY types ":" on the US-QWERTY "." position.
    expect(isShortcutKey({ key: ":", code: "Period" }, ".")).toBe(false);
  });

  it("falls back to the physical key on layouts without Latin letters", () => {
    expect(isShortcutKey({ key: "т", code: "KeyN" }, "n")).toBe(true);
    expect(isShortcutKey({ key: "т", code: "KeyK" }, "n")).toBe(false);
    expect(isShortcutKey({ key: "Dead", code: "KeyN" }, "n")).toBe(true);
  });
});
