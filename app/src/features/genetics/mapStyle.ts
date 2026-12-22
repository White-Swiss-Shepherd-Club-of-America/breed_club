/** Styles of the genetic map page: each kind of dog looks the same in 3D, flat and in the key. */
import type { MapPoint } from "./useGenetics";

export const MARKS: Record<MapPoint["kind"], { color: string; rank: number }> = {
  other: { color: "#9ca3af", rank: 0 },
  mine: { color: "#1d4ed8", rank: 1 },
  focus: { color: "#b45309", rank: 2 },
};

/** Around the dog picked from the list or under the pointer. */
export const RING_COLOR = "#111827";

/** How close, in pixels, a mouse or a finger must come to a dot to pick it. */
export const MOUSE_REACH = 8;
export const TOUCH_REACH = 20;

export const BUTTON =
  "px-3 py-1.5 text-sm bg-white text-gray-700 border border-gray-300 rounded-lg hover:bg-gray-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900";
