import { describe, expect, it } from "vitest";
import { moveStreamByOffset, swapStreams } from "../src/utils/bentoOrder";

describe("Bento multi-view stream ordering", () => {
  it("swaps any two streams in quad-stream cleanly without altering others", () => {
    const initial = ["quin69", "summit1g", "datmodz", "theburntpeanut"];
    expect(swapStreams(initial, "quin69", "theburntpeanut")).toEqual([
      "theburntpeanut",
      "summit1g",
      "datmodz",
      "quin69",
    ]);
    // Non-mutating
    expect(initial).toEqual(["quin69", "summit1g", "datmodz", "theburntpeanut"]);
  });

  it("ignores invalid or identical swap targets", () => {
    const initial = ["quin69", "summit1g"];
    expect(swapStreams(initial, "quin69", "quin69")).toBe(initial);
    expect(swapStreams(initial, "quin69", "missing")).toBe(initial);
  });

  it("shifts streams left/right by one slot and respects bounds", () => {
    const initial = ["a", "b", "c", "d"];
    expect(moveStreamByOffset(initial, "c", -1)).toEqual(["a", "c", "b", "d"]);
    expect(moveStreamByOffset(initial, "b", 1)).toEqual(["a", "c", "b", "d"]);
    expect(moveStreamByOffset(initial, "a", -1)).toBe(initial);
    expect(moveStreamByOffset(initial, "d", 1)).toBe(initial);
  });
});
