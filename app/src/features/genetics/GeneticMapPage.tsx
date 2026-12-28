/**
 * The club's genetic diversity map: each dog a point placed by its DNA. The server
 * names only the dogs this viewer may see; the rest arrive as bare points.
 */
import { useId, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  collectedSentence,
  countPoints,
  matchDogs,
  namedDogs,
  othersLabel,
  sharedPairsWording,
  varianceSentence,
  waitingSentence,
  type NamedDog,
} from "@breed-club/shared/genetics";
import { FlatMap } from "./FlatMap";
import { MapScene } from "./MapScene";
import { BUTTON, MARKS } from "./mapStyle";
import { useSeesAllDogs } from "./useSeesAllDogs";
import {
  errorText,
  useCompareDogs,
  useGeneticMap,
  type GeneticMap,
  type MapPoint,
} from "./useGenetics";

/** Longer lists of dogs get a search box. */
const SEARCH_FROM = 10;
const FIELD =
  "w-full rounded-lg border border-gray-300 bg-white px-2 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-gray-900";

export function GeneticMapPage() {
  const [params] = useSearchParams();
  const { data, error, refetch } = useGeneticMap(params.get("dog") ?? undefined);

  return (
    <div className="max-w-5xl space-y-4">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-bold text-gray-900">
            Genetic map{data?.map && ` · ${data.map.label}`}
          </h1>
          {data?.map?.preliminary && (
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
              Preliminary
            </span>
          )}
        </div>
        {data?.map && data.points.length > 0 && (
          <p className="text-sm text-gray-600">{varianceSentence(data.map.varianceShare)}</p>
        )}
      </div>

      {!data && !error && (
        <div className="flex justify-center py-8" role="status" aria-label="Loading">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900" />
        </div>
      )}

      {error && (
        <div role="alert" className="space-y-2">
          <p className="text-sm text-red-700">
            {data
              ? "We couldn't refresh this page, so it may be out of date."
              : errorText(error, "We couldn't load the map.")}
          </p>
          <button type="button" className={BUTTON} onClick={() => refetch()}>
            Try again
          </button>
        </div>
      )}

      {data && <MapContents data={data} />}
    </div>
  );
}

function MapContents({ data }: { data: GeneticMap }) {
  const { map, points, collected, target } = data;
  const seesAllDogs = useSeesAllDogs();
  const [flat, setFlat] = useState(false);
  const [no3d, setNo3d] = useState(false);
  /** Under the mouse, or last tapped. */
  const [hoveredId, setHoveredId] = useState<string>();
  const [chosenId, setChosenId] = useState<string>();

  if (!map) return <p className="text-gray-700">{collectedSentence(collected, target)}</p>;

  const waiting = waitingSentence(data.waiting);
  if (points.length === 0) {
    return (
      <div className="space-y-2 text-gray-700">
        <p>No dogs are on this map yet.</p>
        {waiting && <p>{waiting}</p>}
      </div>
    );
  }

  const dogs = namedDogs(points);
  const chosen = dogs.find((dog) => dog.id === chosenId);
  // A hovered dog that a refetch has taken off the map counts no longer.
  const marked = dogs.find((dog) => dog.id === hoveredId) ?? chosen;
  const view = {
    points,
    onHover: (point: MapPoint | null) => setHoveredId(point?.id),
    highlightId: marked?.id,
  };
  const showFlat = flat || no3d;
  const show = (nextFlat: boolean) => {
    setFlat(nextFlat);
    // Choosing 3D tries it again.
    setNo3d(false);
    setHoveredId(undefined);
  };
  const choose = (id: string | undefined) => {
    setChosenId(id);
    setHoveredId(undefined);
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_18rem] lg:items-start">
      <div className="min-w-0 space-y-2">
        <div className="rounded-xl border border-gray-200 bg-white p-3">
          <div className="mb-2 flex gap-2">
            {[false, true].map((isFlat) => (
              <button
                key={String(isFlat)}
                type="button"
                aria-pressed={showFlat === isFlat}
                onClick={() => show(isFlat)}
                className={`${BUTTON} aria-pressed:bg-gray-900 aria-pressed:text-white aria-pressed:hover:bg-gray-800`}
              >
                {isFlat ? "Flat view" : "3D view"}
              </button>
            ))}
          </div>
          {no3d && (
            <p role="status" className="mb-2 text-sm text-gray-600">
              The 3D view isn't working in this browser, so here is the flat view.
            </p>
          )}
          <div className="relative">
            {marked && (
              <p className="pointer-events-none absolute right-0 top-0 z-10 max-w-[60%] break-words rounded bg-gray-900/90 px-2 py-1 text-sm text-white">
                {marked.name}
              </p>
            )}
            {showFlat ? (
              <FlatMap {...view} />
            ) : (
              <MapScene
                {...view}
                chosenId={chosenId}
                onUnavailable={() => {
                  setNo3d(true);
                  setHoveredId(undefined);
                }}
              />
            )}
          </div>
        </div>
        <p className="text-sm text-gray-600">
          Nearby dots are not always closely related.
          {dogs.length >= 2 && " Use Compare to check."}
        </p>
        <p className="text-sm text-gray-600">
          Distances are approximate: three axes show only part of the differences. Dogs added after
          the map was built can look farther from the center than they are.
        </p>
        <p className="text-sm text-gray-600">
          A dog from a line with few or no founding dogs can appear near the middle even though it is
          quite different.
        </p>
        {waiting && <p className="text-sm text-gray-600">{waiting}</p>}
      </div>

      <div className="space-y-4">
        <Legend points={points} />
        {seesAllDogs && <FindDog dogs={dogs} chosenId={chosenId} onChoose={choose} />}
        <Compare dogs={dogs} focusId={points.find((p) => p.kind === "focus")?.id} />
      </div>
    </div>
  );
}

function Legend({ points }: { points: MapPoint[] }) {
  const counts = countPoints(points);
  const focus = points.find((p) => p.kind === "focus");
  const rows = [
    { kind: "focus" as const, text: `${focus?.name} (viewing)` },
    { kind: "mine" as const, text: `${focus ? "Your other dogs" : "Your dogs"} (${counts.mine})` },
    { kind: "other" as const, text: `${othersLabel(counts)} (${counts.other})` },
  ];
  return (
    <ul aria-label="Key" className="space-y-1 text-sm text-gray-700">
      {rows
        .filter(({ kind }) => counts[kind] > 0)
        .map(({ kind, text }) => (
          <li key={kind} className="flex items-center gap-2">
            <svg aria-hidden="true" viewBox="0 0 16 16" className="h-4 w-4 shrink-0">
              {kind === "focus" ? (
                <path d="M8 0L16 8L8 16L0 8Z" fill={MARKS[kind].color} />
              ) : (
                <circle cx="8" cy="8" r={kind === "mine" ? 5 : 3} fill={MARKS[kind].color} />
              )}
            </svg>
            <span className="min-w-0 break-words">{text}</span>
          </li>
        ))}
    </ul>
  );
}

/** For those who may see any dog: pick one by name to ring its dot. */
function FindDog({
  dogs,
  chosenId,
  onChoose,
}: {
  dogs: NamedDog[];
  chosenId: string | undefined;
  onChoose(id: string | undefined): void;
}) {
  const [query, setQuery] = useState("");
  const found = matchDogs(dogs, query);
  const id = useId();

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-3 space-y-2">
      <label htmlFor={id} className="block text-sm font-semibold text-gray-900">
        Find a dog
      </label>
      <input
        id={id}
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Search by name"
        className={FIELD}
      />
      <ul className="max-h-48 overflow-y-auto">
        {found.map((dog) => (
          <li key={dog.id}>
            <button
              type="button"
              aria-pressed={dog.id === chosenId}
              onClick={() => onChoose(dog.id === chosenId ? undefined : dog.id)}
              className="w-full break-words rounded px-2 py-1 text-left text-sm text-gray-700 hover:bg-gray-50 aria-pressed:bg-gray-900 aria-pressed:text-white aria-pressed:hover:bg-gray-800 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-gray-900"
            >
              {dog.name}
            </button>
          </li>
        ))}
      </ul>
      {found.length === 0 && <p className="text-sm text-gray-600">No dog on the map by that name.</p>}
    </div>
  );
}

function Compare({ dogs, focusId }: { dogs: NamedDog[]; focusId: string | undefined }) {
  const [first, setFirst] = useState<string>();
  const [second, setSecond] = useState<string>();
  // A choice that is no longer on the map counts as none.
  const known = (id: string | undefined) => (dogs.some((dog) => dog.id === id) ? id : undefined);
  const a = known(first) ?? known(focusId);
  const b = known(second) === a ? undefined : known(second);

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-3 space-y-2">
      <h2 className="text-sm font-semibold text-gray-900">Compare</h2>
      {dogs.length < 2 ? (
        <p className="text-sm text-gray-600">Comparing needs two dogs on the map that you may see.</p>
      ) : (
        <>
          <DogPicker label="First dog" dogs={dogs} value={a} without={b} onChange={setFirst} />
          <DogPicker label="Second dog" dogs={dogs} value={b} without={a} onChange={setSecond} />
          {a && b && <Comparison a={a} b={b} />}
        </>
      )}
    </div>
  );
}

function DogPicker({
  label,
  dogs,
  value,
  without,
  onChange,
}: {
  label: string;
  dogs: NamedDog[];
  value: string | undefined;
  /** The dog chosen in the other picker. */
  without: string | undefined;
  onChange(id: string): void;
}) {
  const [query, setQuery] = useState("");
  const found = new Set(matchDogs(dogs, query).map((dog) => dog.id));
  const id = useId();

  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm text-gray-700">
        {label}
      </label>
      {dogs.length > SEARCH_FROM && (
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label={`Search for the ${label.toLowerCase()}`}
          placeholder="Search by name"
          className={FIELD}
        />
      )}
      <select
        id={id}
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value)}
        className={FIELD}
      >
        <option value="" disabled>
          {query ? `Choose from ${found.size} found` : "Choose a dog"}
        </option>
        {dogs
          .filter((dog) => dog.id !== without && (found.has(dog.id) || dog.id === value))
          .map((dog) => (
            <option key={dog.id} value={dog.id}>
              {dog.name}
            </option>
          ))}
      </select>
    </div>
  );
}

function Comparison({ a, b }: { a: string; b: string }) {
  const { data, error, refetch } = useCompareDogs(a, b);

  return (
    <div aria-live="polite" className="pt-1">
      {!data && !error && <p className="text-sm text-gray-600">Comparing…</p>}
      {!data && error && (
        <div className="space-y-2">
          <p className="text-sm text-red-700">{errorText(error, "We couldn't compare these dogs.")}</p>
          <button type="button" className={BUTTON} onClick={() => refetch()}>
            Try again
          </button>
        </div>
      )}
      {data && (!data.comparable || data.sharedPct === null) && (
        <p className="text-sm text-gray-600">
          These two can't be compared yet. Try again later.
        </p>
      )}
      {data?.comparable && data.sharedPct !== null && (
        <>
          <p className="text-sm text-gray-700">
            Matching DNA letters{" "}
            <span className="text-2xl font-semibold text-gray-900">
              {Math.round(data.sharedPct)}%
            </span>
          </p>
          <p className="text-sm text-gray-600">
            Even unrelated dogs of one breed match at most letters.
          </p>
          {data.percentile !== null && (
            <p className="text-sm text-gray-700">
              This is {sharedPairsWording(data.percentile)}.
            </p>
          )}
        </>
      )}
    </div>
  );
}
