import { describe, expect, it } from "vitest";
import { dnaFileErrorMessage, percentileWording } from "@breed-club/shared/genetics";

describe("percentileWording", () => {
  it("says how many founding dogs a figure is above", () => {
    expect(percentileWording(63.6)).toBe("higher than 64% of the map's founding dogs");
  });

  it("words the two ends without a percentage", () => {
    expect(percentileWording(0)).toBe("as low as or lower than all the map's founding dogs");
    expect(percentileWording(100)).toBe("as high as or higher than all the map's founding dogs");
  });

  it("never rounds a figure inside the range to an end", () => {
    expect(percentileWording(0.2)).toBe("higher than 1% of the map's founding dogs");
    expect(percentileWording(99.8)).toBe("higher than 99% of the map's founding dogs");
  });
});

describe("dnaFileErrorMessage", () => {
  const notRaw =
    'This doesn\'t look like an Embark raw data file. Download "Raw Data" from the dog\'s Embark page and choose the zip or the .tped file.';

  it.each([
    ["NOT_TPED", notRaw],
    ["BAD_ROW", notRaw],
    ["DUPLICATE_MARKER", notRaw],
    ["NO_TPED_IN_ZIP", "This zip has no .tped file in it."],
    ["MULTIPLE_TPED", "This zip has more than one dog's file. Upload one dog at a time."],
    ["TOO_FEW_MARKERS", "This file looks incomplete. Download it again from Embark."],
  ] as const)("%s", (code, message) => {
    expect(dnaFileErrorMessage(code)).toBe(message);
  });
});
