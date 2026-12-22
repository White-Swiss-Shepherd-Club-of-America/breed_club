/** The genetic map on two of its axes, drawn flat. Needs no WebGL. */
import { useState } from "react";
import { fitPoints, mapSummary } from "@breed-club/shared/genetics";
import { MARKS, RING_COLOR } from "./mapStyle";
import type { MapViewProps } from "./MapScene";

const AXIS_PAIRS = [
  { label: "Axes 1 and 2", across: "x", up: "y" },
  { label: "Axes 1 and 3", across: "x", up: "z" },
  { label: "Axes 2 and 3", across: "y", up: "z" },
] as const;

/** The drawing is SIZE by SIZE, and -1 to 1 on the map spans REACH either side of the middle. */
const SIZE = 400;
const REACH = 180;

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
        className="block w-full max-w-[30rem] mx-auto"
      >
        {dots.map(({ point, x, y }, i) => {
          // Only dogs with a name answer the pointer: the others have nothing to show.
          const hover = point.name
            ? {
                onPointerEnter: () => onHover(point),
                // A finger "leaves" as soon as it lifts, which must not undo its tap.
                onPointerLeave: (event: React.PointerEvent) =>
                  event.pointerType !== "touch" && onHover(null),
                onClick: () => onHover(point),
              }
            : { pointerEvents: "none" as const };
          const fill = MARKS[point.kind].color;
          return point.kind === "focus" ? (
            <path
              key={i}
              d={`M${x} ${y - 16}L${x + 16} ${y}L${x} ${y + 16}L${x - 16} ${y}Z`}
              fill={fill}
              stroke="#ffffff"
              strokeWidth={3}
              {...hover}
            />
          ) : (
            <circle key={i} cx={x} cy={y} r={point.kind === "mine" ? 8 : 4.5} fill={fill} {...hover} />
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
            pointerEvents="none"
          />
        )}
      </svg>
    </div>
  );
}
