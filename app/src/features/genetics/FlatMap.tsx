/** The genetic map on two of its axes, drawn flat. Needs no WebGL. */
import { useRef, useState } from "react";
import { fitPoints, mapSummary, pickNearest } from "@breed-club/shared/genetics";
import { MARKS, MOUSE_REACH, RING_COLOR, TOUCH_REACH } from "./mapStyle";
import type { MapViewProps } from "./MapScene";

const AXIS_PAIRS = [
  { label: "Axes 1 and 2", across: "x", up: "y" },
  { label: "Axes 1 and 3", across: "x", up: "z" },
  { label: "Axes 2 and 3", across: "y", up: "z" },
] as const;

/** The drawing is SIZE by SIZE, and -1 to 1 on the map spans REACH either side of the middle. */
const SIZE = 400;
const REACH = 180;
/** Each kind's radius, or half its width for the diamond. */
const RADIUS = { other: 4.5, mine: 8, focus: 16 };

export function FlatMap({ points, onHover, highlightId }: MapViewProps) {
  const [pair, setPair] = useState(0);
  const { across, up } = AXIS_PAIRS[pair];
  const fitted = fitPoints(points);
  const dots = points
    .map((point, i) => ({
      point,
      x: SIZE / 2 + fitted[i][across] * REACH,
      y: SIZE / 2 - fitted[i][up] * REACH,
    }))
    // Plain dots first, so that they never cover the viewer's.
    .sort((a, b) => MARKS[a.point.kind].rank - MARKS[b.point.kind].rank);
  /** What last pressed on the drawing: a finger needs more room than a mouse. */
  const pressedBy = useRef("mouse");

  // Only dogs with a name can be picked: the others have nothing to show.
  const find = (event: React.MouseEvent<SVGSVGElement>, reach: number) => {
    const toScreen = event.currentTarget.getScreenCTM()!;
    const named = dots.filter((dot) => dot.point.name);
    const spots = named.map(({ point, x, y }) => ({
      x: toScreen.a * x + toScreen.e,
      y: toScreen.d * y + toScreen.f,
      size: toScreen.a * RADIUS[point.kind],
      rank: MARKS[point.kind].rank,
    }));
    return named[pickNearest(spots, event.clientX, event.clientY, reach)]?.point ?? null;
  };
  const ringed = highlightId ? dots.find((dot) => dot.point.id === highlightId) : undefined;

  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2 text-sm text-gray-700">
        Show
        <select
          value={pair}
          onChange={(event) => setPair(Number(event.target.value))}
          className="rounded-lg border border-gray-300 bg-white px-2 py-1"
        >
          {AXIS_PAIRS.map(({ label }, i) => (
            <option key={label} value={i}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <svg
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        role="img"
        aria-label={mapSummary(points)}
        className="block w-full max-w-[30rem] max-h-[70vh] mx-auto"
        onPointerDown={(event) => (pressedBy.current = event.pointerType)}
        onPointerMove={(event) =>
          event.pointerType !== "touch" && onHover(find(event, MOUSE_REACH))
        }
        // A finger "leaves" as soon as it lifts, which must not undo its tap.
        onPointerLeave={(event) => event.pointerType !== "touch" && onHover(null)}
        // A click or tap away from every named dog clears the name shown.
        onClick={(event) =>
          onHover(find(event, pressedBy.current === "touch" ? TOUCH_REACH : MOUSE_REACH))
        }
      >
        {dots.map(({ point, x, y }, i) => {
          const r = RADIUS[point.kind];
          // The white edge keeps overlapping dots apart to the eye.
          const look = { fill: MARKS[point.kind].color, stroke: "#ffffff", paintOrder: "stroke" };
          return point.kind === "focus" ? (
            <path
              key={i}
              d={`M${x} ${y - r}L${x + r} ${y}L${x} ${y + r}L${x - r} ${y}Z`}
              strokeWidth={5}
              {...look}
            />
          ) : (
            <circle key={i} cx={x} cy={y} r={r} strokeWidth={3} {...look} />
          );
        })}
        {ringed && (
          <circle
            cx={ringed.x}
            cy={ringed.y}
            r={ringed.point.kind === "focus" ? 20 : 13}
            fill="none"
            stroke={RING_COLOR}
            strokeWidth={2.5}
          />
        )}
      </svg>
    </div>
  );
}
