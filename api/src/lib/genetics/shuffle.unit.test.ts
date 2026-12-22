import { afterEach, describe, expect, it, vi } from "vitest";
import { shuffle } from "./shuffle.js";

/** Makes the next random numbers these. */
function randomNumbers(...values: number[]) {
  return vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    const next = values.shift();
    if (next === undefined) throw new Error("no more numbers");
    (array as Uint32Array)[0] = next;
    return array;
  });
}

describe("shuffle", () => {
  afterEach(() => void vi.restoreAllMocks());

  it("swaps each item, from the last, with one at or before it", () => {
    randomNumbers(0, 0, 0);
    expect(shuffle(["a", "b", "c", "d"])).toEqual(["b", "c", "d", "a"]);
  });

  it("draws again rather than favor the low numbers", () => {
    // 2 ** 32 is not a multiple of 3: its last number would make 0 likelier than 1 or 2.
    const spy = randomNumbers(2 ** 32 - 1, 1, 1);
    expect(shuffle(["a", "b", "c"])).toEqual(["a", "c", "b"]);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("leaves empty and single lists alone", () => {
    expect(shuffle([])).toEqual([]);
    expect(shuffle([1])).toEqual([1]);
  });
});
