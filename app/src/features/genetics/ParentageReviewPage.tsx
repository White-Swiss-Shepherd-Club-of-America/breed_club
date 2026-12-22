/**
 * Listed parents that a dog's DNA does not fit, for those who may see any dog's
 * DNA. They record what they found here; the pedigree itself is never changed.
 */
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { CONSISTENT_BELOW, flaggedByTrio, MISMATCH_ABOVE } from "@breed-club/shared/genetics";
import { ApiRequestError } from "@/lib/api";
import { BUTTON } from "./mapStyle";
import {
  errorText,
  useParentageReviews,
  useParentFits,
  useReviewParentage,
  type ParentCheck,
  type ReviewOutcome,
} from "./useGenetics";

/** The limit for both parents together, as in api/src/lib/genetics/parentage.ts. */
const TRIO_LIMIT_PCT = 0.3;
/** As long as the API accepts. */
const NOTE_MAX = 2000;

const OUTCOMES: Record<ReviewOutcome, string> = {
  wrong_file: "A file was mixed up",
  wrong_pedigree: "The listed parent is wrong",
  unresolved: "Looked at, could not settle it",
};

const FIELD =
  "w-full rounded-lg border border-gray-300 bg-white px-2 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-gray-900";
const LINK =
  "underline rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900";

/** What a reviewer has changed in a row and not yet saved. */
interface Draft {
  outcome?: ReviewOutcome | "";
  note?: string;
}

interface Message {
  text: string;
  failed?: boolean;
}

const percent = (value: number) => `${value.toFixed(3)}%`;

export function ParentageReviewPage() {
  const { data, error, refetch } = useParentageReviews();
  // Held here, so that a row keeps it when a refetch moves the row to the other list.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  /** The one row showing other dogs that fit: each look is costly. */
  const [fitsId, setFitsId] = useState<string>();
  const [message, setMessage] = useState<Message>();
  const messageBox = useRef<HTMLDivElement>(null);

  // A saved row can move or vanish, taking the keyboard focus with it.
  useEffect(() => {
    if (message) messageBox.current?.focus({ preventScroll: true });
  }, [message]);

  const row = (check: ParentCheck) => (
    <CheckRow
      key={check.id}
      check={check}
      draft={drafts[check.id]}
      onDraft={(change) =>
        setDrafts((all) => ({ ...all, [check.id]: { ...all[check.id], ...change } }))
      }
      showFits={fitsId === check.id}
      onShowFits={(show) => setFitsId(show ? check.id : undefined)}
      onSaving={() => setMessage(undefined)}
      onSaved={(sent, outcome) => {
        // Anything typed while saving stays.
        setDrafts(({ [check.id]: now, ...rest }) =>
          now === sent ? rest : { ...rest, [check.id]: now }
        );
        const pair = `${check.dog.name} and listed ${check.role} ${check.parent.name}`;
        setMessage({
          text: outcome
            ? `Saved for ${pair}. It is under Reviewed.`
            : `Saved for ${pair}. No outcome is recorded, so it is waiting for review.`,
        });
      }}
      onChanged={() => {
        setMessage({
          text: `The check for ${check.dog.name} has changed since this list was loaded, so your choice and note were not saved. The list has been refreshed.`,
          failed: true,
        });
        void refetch();
      }}
      onRefresh={() => void refetch()}
    />
  );

  const waiting = data?.checks.filter((check) => !check.outcome) ?? [];
  const reviewed = data?.checks.filter((check) => check.outcome) ?? [];
  const groups = [
    { title: "Mismatch", checks: waiting.filter((check) => check.verdict === "mismatch") },
    { title: "Unclear", checks: waiting.filter((check) => check.verdict === "unclear") },
  ];

  return (
    <div className="max-w-3xl space-y-4">
      <h1 className="text-2xl font-bold text-gray-900">Parent Checks</h1>
      <p className="text-gray-700">
        A mismatch means the DNA does not fit the listed parent. Rule out a mixed-up file before
        questioning the pedigree.
      </p>

      <div
        ref={messageBox}
        tabIndex={-1}
        role="status"
        className={
          message
            ? `sticky top-2 z-10 rounded-lg border p-3 text-sm break-words focus-visible:outline-2 focus-visible:outline-gray-900 ${
                message.failed
                  ? "border-red-300 bg-red-50 text-red-800"
                  : "border-green-300 bg-green-50 text-green-800"
              }`
            : "sr-only"
        }
      >
        {message && <p role={message.failed ? "alert" : undefined}>{message.text}</p>}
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
              : errorText(error, "We couldn't load the parent checks.")}
          </p>
          <button type="button" className={BUTTON} onClick={() => refetch()}>
            Try again
          </button>
        </div>
      )}

      {data && data.checks.length === 0 && (
        <p className="text-gray-700">No listed parent is flagged right now.</p>
      )}

      {data && data.checks.length > 0 && (
        <>
          <Guide />
          {waiting.length === 0 && <p className="text-gray-700">Nothing is waiting for review.</p>}
          {groups.map(
            ({ title, checks }) =>
              checks.length > 0 && (
                <section key={title} className="space-y-3">
                  <h2 className="text-lg font-semibold text-gray-900">
                    {title} ({checks.length})
                  </h2>
                  {checks.map(row)}
                </section>
              )
          )}
          {reviewed.length > 0 && (
            <details className="space-y-3">
              <summary className="cursor-pointer rounded text-lg font-semibold text-gray-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900">
                Reviewed ({reviewed.length})
              </summary>
              {reviewed.map(row)}
            </details>
          )}
        </>
      )}
    </div>
  );
}

function Guide() {
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4 space-y-2 text-sm text-gray-700">
      <h2 className="font-semibold text-gray-900">How to read the figures</h2>
      <p>
        <span className="font-medium">Cannot be parent and pup:</span> the share of DNA markers
        where the dog and the listed parent have no letter in common. Below {CONSISTENT_BELOW}%
        fits, {CONSISTENT_BELOW}% to {MISMATCH_ABOVE}% is unclear, above {MISMATCH_ABOVE}% is a
        mismatch.
      </p>
      <p>
        <span className="font-medium">Cannot come from the listed sire and dam together:</span> the
        share of markers where the dog cannot have got one letter from each of them. Shown when
        both have DNA on file. Above {TRIO_LIMIT_PCT}%, they cannot both be right.
      </p>
    </div>
  );
}

function CheckRow({
  check,
  draft,
  onDraft,
  showFits,
  onShowFits,
  onSaving,
  onSaved,
  onChanged,
  onRefresh,
}: {
  check: ParentCheck;
  draft: Draft | undefined;
  onDraft(change: Draft): void;
  showFits: boolean;
  onShowFits(show: boolean): void;
  onSaving(): void;
  onSaved(sent: Draft | undefined, outcome: ReviewOutcome | null): void;
  /** The check is no longer the current one. */
  onChanged(): void;
  onRefresh(): void;
}) {
  const review = useReviewParentage();
  const [saveError, setSaveError] = useState<string>();
  const id = useId();
  const { dog, parent, role } = check;
  const outcome = draft?.outcome ?? check.outcome ?? "";
  const note = draft?.note ?? check.note ?? "";
  const unsaved = outcome !== (check.outcome ?? "") || note.trim() !== (check.note ?? "");

  const save = async () => {
    if (review.isPending) return;
    setSaveError(undefined);
    onSaving();
    try {
      await review.mutateAsync({
        checkId: check.id,
        outcome: outcome || null,
        // An untouched note is left out, so another reviewer's newer one is kept.
        note: draft?.note,
      });
      onSaved(draft, outcome || null);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 404) onChanged();
      else setSaveError(errorText(error, "That was not saved. Try again."));
    }
  };

  return (
    <article
      aria-labelledby={`${id}-title`}
      className="rounded-xl border border-gray-200 bg-white p-4 space-y-3 break-words"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 id={`${id}-title`} className="min-w-0 font-semibold text-gray-900">
          <Link to={`/dogs/${dog.id}`} className={LINK}>
            {dog.name}
          </Link>
          <span className="block text-sm font-normal text-gray-700">
            Listed {role}:{" "}
            <Link to={`/dogs/${parent.id}`} className={LINK}>
              {parent.name}
            </Link>
          </span>
        </h3>
        <span
          className={`rounded-full px-2 py-0.5 text-xs font-medium ${
            check.verdict === "mismatch"
              ? "bg-red-100 text-red-800"
              : "bg-amber-100 text-amber-800"
          }`}
        >
          {check.verdict === "mismatch" ? "Mismatch" : "Unclear"}
        </span>
      </div>

      <div className="text-sm text-gray-700">
        <dl>
          <div>
            <dt className="inline">Cannot be parent and pup: </dt>
            <dd className="inline font-semibold text-gray-900">{percent(check.oppositePct)}</dd>
          </div>
          {check.trioPct !== null && (
            <div>
              <dt className="inline">Cannot come from the listed sire and dam together: </dt>
              <dd className="inline font-semibold text-gray-900">{percent(check.trioPct)}</dd>
            </div>
          )}
        </dl>
        <p className="mt-1">
          {flaggedByTrio(check.verdict, check.oppositePct)
            ? `This ${role} fits on its own. Flagged because of the second figure: the listed sire and dam do not fit together.`
            : check.verdict === "mismatch"
              ? `Flagged because of the first figure: it is above ${MISMATCH_ABOVE}%.`
              : `Flagged because of the first figure: it is between ${CONSISTENT_BELOW}% and ${MISMATCH_ABOVE}%.`}
        </p>
      </div>

      <div className="space-y-2">
        <button
          type="button"
          className={BUTTON}
          aria-expanded={showFits}
          onClick={() => onShowFits(!showFits)}
        >
          {showFits ? "Hide other dogs that fit" : "Look for other dogs that fit"}
        </button>
        {showFits && <Fits checkId={check.id} onRefresh={onRefresh} />}
      </div>

      <div className="border-t border-gray-200 pt-3 space-y-2">
        <label htmlFor={`${id}-outcome`} className="block text-sm font-medium text-gray-900">
          Outcome
        </label>
        <select
          id={`${id}-outcome`}
          aria-describedby={`${id}-effect`}
          value={outcome}
          onChange={(event) => onDraft({ outcome: event.target.value as ReviewOutcome | "" })}
          className={FIELD}
        >
          <option value="">
            {check.outcome ? "No outcome (waiting for review again)" : "Choose an outcome"}
          </option>
          {Object.entries(OUTCOMES).map(([value, words]) => (
            <option key={value} value={value}>
              {words}
            </option>
          ))}
        </select>
        <p id={`${id}-effect`} className="text-sm text-gray-600">
          The dog's owner sees the outcome (once the club has approved the dog), but not the note
          or the other dogs. Recording an outcome does not change the pedigree or any file.
        </p>
        <label htmlFor={`${id}-note`} className="block text-sm font-medium text-gray-900">
          Note for reviewers
        </label>
        <textarea
          id={`${id}-note`}
          rows={2}
          maxLength={NOTE_MAX}
          value={note}
          onChange={(event) => onDraft({ note: event.target.value })}
          className={FIELD}
        />
        <button
          type="button"
          className={`${BUTTON} disabled:opacity-50`}
          disabled={!unsaved}
          onClick={save}
        >
          {review.isPending ? "Saving…" : "Save"}
        </button>
        {saveError && (
          <p role="alert" className="text-sm text-red-700">
            {saveError}
          </p>
        )}
      </div>
    </article>
  );
}

function Fits({ checkId, onRefresh }: { checkId: string; onRefresh(): void }) {
  const { data, error, refetch } = useParentFits(checkId, true);
  const changed = error instanceof ApiRequestError && error.status === 404;

  return (
    <div aria-live="polite" className="space-y-2 text-sm text-gray-700">
      {!data && !error && <p>Looking…</p>}
      {error && (
        <>
          <p className="text-red-700">
            {changed
              ? "This check has changed since the list was loaded."
              : errorText(error, "We couldn't look for other dogs.")}
          </p>
          <button type="button" className={BUTTON} onClick={changed ? onRefresh : () => refetch()}>
            {changed ? "Refresh the list" : "Try again"}
          </button>
        </>
      )}
      {data && !error && (
        <>
          {data.fits.length === 0 ? (
            <p>No other dog on file fits.</p>
          ) : (
            <ul className="list-disc pl-5">
              {data.fits.map((dog) => (
                <li key={dog.id}>
                  <Link to={`/dogs/${dog.id}`} className={LINK}>
                    {dog.name}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <p className="text-gray-600">
            This only covers dogs with DNA on file whose recorded sex and birth date allow it, and
            a dog that fits is not proof: a close relative of the true parent can sometimes fit
            too.
          </p>
        </>
      )}
    </div>
  );
}
