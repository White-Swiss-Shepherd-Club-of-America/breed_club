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

/** A field being edited, and the stored value the edit started from. "" is none. */
interface Edit<T extends string> {
  from: T;
  to: T;
}

/** What a reviewer has changed in a row and not yet saved. */
interface Draft {
  outcome?: Edit<ReviewOutcome | "">;
  note?: Edit<string>;
}

const stored = (check: ParentCheck) => ({
  outcome: check.outcome ?? ("" as const),
  note: check.note ?? "",
});

/** A note typed and then put back is no change. */
const changed = (edit: Edit<string> | undefined) => !!edit && edit.to.trim() !== edit.from;

/** A save that was refused because someone else had changed the check. */
interface Conflict {
  noteChanged: boolean;
  /** The list could not be fetched again to show what is stored now. */
  unloaded?: boolean;
}

/** The draft with one field edited. An edit back to where it began is dropped. */
function withEdit<F extends keyof Draft>(
  draft: Draft | undefined,
  field: F,
  from: NonNullable<Draft[F]>["from"],
  to: NonNullable<Draft[F]>["to"]
): Draft {
  const start = draft?.[field]?.from ?? from;
  return { ...draft, [field]: to === start ? undefined : { from: start, to } };
}

/** What is left of an edit once what was sent from it has been saved. */
function resumed<T extends string>(now: Edit<T> | undefined, sent: Edit<T> | undefined) {
  if (!sent) return now;
  // Edited again while saving: that edit starts from what was just saved.
  return now && now !== sent ? { from: sent.to.trim() as T, to: now.to } : undefined;
}

const afterSave = (now: Draft, sent: Draft): Draft => ({
  outcome: resumed(now.outcome, sent.outcome),
  note: resumed(now.note, sent.note),
});

/** The same edits, now starting from what is stored. */
function rebased(draft: Draft, check: ParentCheck): Draft {
  const now = stored(check);
  const next: Draft = {};
  if (draft.outcome && draft.outcome.to !== now.outcome) {
    next.outcome = { from: now.outcome, to: draft.outcome.to };
  }
  if (draft.note && draft.note.to.trim() !== now.note) {
    next.note = { from: now.note, to: draft.note.to };
  }
  return next;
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
  const [conflicts, setConflicts] = useState<Record<string, Conflict>>({});
  const [reviewedOpen, setReviewedOpen] = useState(false);
  const messageBox = useRef<HTMLDivElement>(null);

  // A saved row can move or vanish, taking the keyboard focus with it.
  useEffect(() => {
    if (message) messageBox.current?.focus({ preventScroll: true });
  }, [message]);

  const checkGone = (check: ParentCheck) =>
    setMessage({
      text: `The check for ${check.dog.name} has changed since this list was loaded, so your choice and note were not saved. The list has been refreshed.`,
      failed: true,
    });

  const row = (check: ParentCheck) => (
    <CheckRow
      key={check.id}
      check={check}
      draft={drafts[check.id]}
      onDraft={(field, value) =>
        setDrafts((all) => ({
          ...all,
          [check.id]: withEdit(all[check.id], field, stored(check)[field], value),
        }))
      }
      conflict={conflicts[check.id]}
      showFits={fitsId === check.id}
      onShowFits={(show) => setFitsId(show ? check.id : undefined)}
      onSaving={() => {
        setMessage(undefined);
        setConflicts(({ [check.id]: _, ...rest }) => rest);
      }}
      onSaved={(sent, outcome) => {
        // Anything typed while saving stays.
        setDrafts((all) => ({
          ...all,
          [check.id]: afterSave(all[check.id] ?? {}, sent),
        }));
        const pair = `${check.dog.name} and listed ${check.role} ${check.parent.name}`;
        setMessage({
          text: outcome
            ? `Saved for ${pair}. It is under Reviewed.`
            : `Saved for ${pair}. No outcome is recorded, so it is waiting for review.`,
        });
      }}
      onChanged={() => {
        checkGone(check);
        void refetch();
      }}
      onConflict={async (sent) => {
        const result = await refetch();
        if (result.isError) {
          setConflicts((all) => ({
            ...all,
            [check.id]: { noteChanged: false, unloaded: true },
          }));
          return;
        }
        const fresh = result.data?.checks.find((c) => c.id === check.id);
        if (!fresh) return checkGone(check);
        setDrafts((all) => ({
          ...all,
          [check.id]: rebased(all[check.id] ?? {}, fresh),
        }));
        const noteChanged = !!sent.note && sent.note.from !== stored(fresh).note;
        setConflicts((all) => ({ ...all, [check.id]: { noteChanged } }));
        // The row may have moved there, and it must be seen.
        if (fresh.outcome) setReviewedOpen(true);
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
            <details
              className="space-y-3"
              open={reviewedOpen}
              onToggle={(event) => setReviewedOpen(event.currentTarget.open)}
            >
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
        <span className="font-medium">Markers that rule out parent and pup:</span> the share of DNA
        markers where the dog and the listed parent have no letter in common. Below{" "}
        {CONSISTENT_BELOW}% fits, {CONSISTENT_BELOW}% to {MISMATCH_ABOVE}% is unclear, above{" "}
        {MISMATCH_ABOVE}% is a mismatch.
      </p>
      <p>
        <span className="font-medium">Markers that do not fit the sire and dam together:</span> the
        share of markers where the dog cannot have got one letter from each of them. Shown when both
        have DNA on file. Above {TRIO_LIMIT_PCT}%, a file is wrong or at least one listed parent is.
      </p>
    </div>
  );
}

function CheckRow({
  check,
  draft,
  onDraft,
  conflict,
  showFits,
  onShowFits,
  onSaving,
  onSaved,
  onChanged,
  onConflict,
  onRefresh,
}: {
  check: ParentCheck;
  draft: Draft | undefined;
  onDraft(field: keyof Draft, value: string): void;
  conflict: Conflict | undefined;
  showFits: boolean;
  onShowFits(show: boolean): void;
  onSaving(): void;
  onSaved(sent: Draft, outcome: ReviewOutcome | null): void;
  /** The check is no longer the current one. */
  onChanged(): void;
  /** Someone else changed a field that was sent. */
  onConflict(sent: Draft): Promise<void>;
  onRefresh(): void;
}) {
  const review = useReviewParentage();
  const [saveError, setSaveError] = useState<string>();
  const id = useId();
  const { dog, parent, role } = check;
  const outcome = draft?.outcome?.to ?? stored(check).outcome;
  const note = draft?.note?.to ?? stored(check).note;
  const unsaved = changed(draft?.outcome) || changed(draft?.note);

  const save = async () => {
    if (review.isPending || !draft) return;
    const sent: Draft = {
      outcome: changed(draft.outcome) ? draft.outcome : undefined,
      note: changed(draft.note) ? draft.note : undefined,
    };
    setSaveError(undefined);
    onSaving();
    try {
      const saved = await review.mutateAsync({
        checkId: check.id,
        ...(sent.outcome && {
          outcome: sent.outcome.to || null,
          previousOutcome: sent.outcome.from || null,
        }),
        ...(sent.note && { note: sent.note.to, previousNote: sent.note.from }),
      });
      onSaved(sent, saved.outcome);
    } catch (error) {
      const status = error instanceof ApiRequestError ? error.status : undefined;
      if (status === 404) onChanged();
      else if (status === 409) await onConflict(sent);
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
            check.verdict === "mismatch" ? "bg-red-100 text-red-800" : "bg-amber-100 text-amber-800"
          }`}
        >
          {check.verdict === "mismatch" ? "Mismatch" : "Unclear"}
        </span>
      </div>

      <div className="text-sm text-gray-700">
        <dl>
          <div>
            <dt className="inline">Markers that rule out parent and pup: </dt>
            <dd className="inline font-semibold text-gray-900">{percent(check.oppositePct)}</dd>
          </div>
          {check.trioPct !== null && (
            <div>
              <dt className="inline">Markers that do not fit the sire and dam together: </dt>
              <dd className="inline font-semibold text-gray-900">{percent(check.trioPct)}</dd>
            </div>
          )}
        </dl>
        <p className="mt-1">
          {flaggedByTrio(check.verdict, check.oppositePct)
            ? `This ${role} fits on its own. Flagged because of the second figure: the listed sire and dam do not fit together. A mixed-up file can cause this, as can a wrong listed parent.`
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
          onChange={(event) => onDraft("outcome", event.target.value)}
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
          The dog's owner sees the outcome (once the club has approved the dog), but not the note or
          the other dogs. Recording an outcome does not change the pedigree or any file.
        </p>
        <label htmlFor={`${id}-note`} className="block text-sm font-medium text-gray-900">
          Note for reviewers
        </label>
        <textarea
          id={`${id}-note`}
          rows={2}
          maxLength={NOTE_MAX}
          value={note}
          onChange={(event) => onDraft("note", event.target.value)}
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
        {conflict && <ConflictNotice check={check} conflict={conflict} unsaved={unsaved} />}
        {saveError && (
          <p role="alert" className="text-sm text-red-700">
            {saveError}
          </p>
        )}
      </div>
    </article>
  );
}

function ConflictNotice({
  check,
  conflict,
  unsaved,
}: {
  check: ParentCheck;
  conflict: Conflict;
  unsaved: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  // The row may have moved to the other list: bring the reviewer to it.
  useEffect(() => box.current?.focus(), []);

  return (
    <div
      ref={box}
      tabIndex={-1}
      role="alert"
      className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800 focus-visible:outline-2 focus-visible:outline-gray-900"
    >
      <p>
        Someone else changed this check, so nothing was saved.{" "}
        {conflict.unloaded
          ? "We couldn't load what it says now. What you entered is still here, and Save will try again."
          : check.outcome
            ? `The outcome is now: ${OUTCOMES[check.outcome]}.`
            : "It now has no outcome."}
      </p>
      {conflict.noteChanged && (
        <p>{check.note ? `Their note: “${check.note}”` : "They removed the note."}</p>
      )}
      {!conflict.unloaded && unsaved && (
        <p>What you entered is still here. Press Save again to save it over theirs.</p>
      )}
    </div>
  );
}

function Fits({ checkId, onRefresh }: { checkId: string; onRefresh(): void }) {
  const { data, error, refetch } = useParentFits(checkId, true);
  const gone = error instanceof ApiRequestError && error.status === 404;

  return (
    <div aria-live="polite" className="space-y-2 text-sm text-gray-700">
      {!data && !error && <p>Looking…</p>}
      {error && (
        <>
          <p role="alert" className="text-red-700">
            {gone
              ? "This check has changed since the list was loaded."
              : errorText(error, "We couldn't look for other dogs.")}
          </p>
          <button type="button" className={BUTTON} onClick={gone ? onRefresh : () => refetch()}>
            {gone ? "Refresh the list" : "Try again"}
          </button>
        </>
      )}
      {data && !error && (
        <>
          {data.fits.length === 0 ? (
            <p>The search found no other dog that fits.</p>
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
            Only dogs with DNA on file whose recorded sex and birth date allow it are considered,
            and some are not compared, for example dogs tested with a different set of markers. Each
            is compared on its own, not together with the other listed parent. A name is not proof:
            a close relative of the true parent (or an unrecorded pup, when birth dates are missing)
            can fit too.
          </p>
        </>
      )}
    </div>
  );
}
