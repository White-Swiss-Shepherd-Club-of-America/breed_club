/** Plain words for dog owners about DNA files and figures. */
import type { DnaFileError } from "./embark.js";

/** Where a figure stands among the dogs a map was built from, from percentileOf(). */
export function percentileWording(percentile: number): string {
  const founders = "the map's founding dogs";
  // 0 and 100 include a tie with the lowest or highest, the founding dogs' own included.
  if (percentile <= 0) return `as low as or lower than all ${founders}`;
  if (percentile >= 100) return `as high as or higher than all ${founders}`;
  const whole = Math.min(99, Math.max(1, Math.round(percentile)));
  return `higher than ${whole}% of ${founders}`;
}

/**
 * Where two dogs' shared DNA stands among all the pairs of dogs a map was built from,
 * from percentileOf().
 */
export function sharedPairsWording(percentile: number): string {
  const founders = "the map's founding dogs";
  if (percentile <= 0) return `as low as or lower than for any pair of ${founders}`;
  if (percentile >= 100) return `as high as or higher than for any pair of ${founders}`;
  const whole = Math.min(99, Math.max(1, Math.round(percentile)));
  return `higher than for ${whole}% of pairs of ${founders}`;
}

/** Why a chosen file cannot be used, including the reasons only the browser finds. */
export type DnaFileProblem =
  | DnaFileError["code"]
  | "FILE_TOO_LARGE"
  | "TOO_MANY_MARKERS"
  | "UNREADABLE";

const NOT_RAW_DATA =
  'This doesn\'t look like an Embark raw data file. Download "Raw Data" from the dog\'s Embark page and choose the zip or the .tped file.';

const PROBLEMS: Record<DnaFileProblem, string> = {
  NOT_TPED: NOT_RAW_DATA,
  BAD_ROW: NOT_RAW_DATA,
  DUPLICATE_MARKER: NOT_RAW_DATA,
  NO_TPED_IN_ZIP: "This zip has no .tped file in it.",
  MULTIPLE_TPED: "This zip has more than one dog's file. Upload one dog at a time.",
  TOO_FEW_MARKERS: "This file looks incomplete. Download it again from Embark.",
  FILE_TOO_LARGE: "This file is larger than 10 MB. Choose the zip you downloaded from Embark.",
  TOO_MANY_MARKERS:
    "This file has more than 300,000 markers, which is more than can be uploaded. Contact the club.",
  UNREADABLE: "We couldn't read this file. Try downloading it again from Embark.",
};

export const dnaFileErrorMessage = (code: DnaFileProblem): string => PROBLEMS[code];
