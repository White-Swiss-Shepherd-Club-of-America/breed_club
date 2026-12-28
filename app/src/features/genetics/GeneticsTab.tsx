/** The dog page's Genetics tab: the DNA on file, what it shows, and its owner's choices. */
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "@clerk/clerk-react";
import { useIsMutating } from "@tanstack/react-query";
import { PERMISSIONS } from "@breed-club/shared";
import { percentileWording, RESEARCH_CONSENT_TEXT } from "@breed-club/shared/genetics";
import { useCurrentMember } from "@/hooks/useCurrentMember";
import { useTiers } from "@/hooks/useTiers";
import { api } from "@/lib/api";
import { DnaUploadForm, Tick } from "./DnaUploadForm";
import { useSeesAllDogs } from "./useSeesAllDogs";
import {
  consentKey,
  errorText,
  uploadKey,
  useDeleteDna,
  useDogGenetics,
  useSetResearchConsent,
  type DnaWarning,
  type DogGenetics,
  type ParentStatus,
  type ReviewOutcome,
} from "./useGenetics";

const BUTTON =
  "px-3 py-1.5 text-sm bg-white text-gray-700 border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900";

const LABS: Record<string, string> = { embark: "Embark" };

const STATUS_WORDS: Record<Exclude<ParentStatus["status"], "mismatch">, string> = {
  consistent: "Fits",
  unclear: "Unclear. It is on the club's list to look at.",
  insufficient: "Not enough markers to tell",
  no_dna: "No DNA on file for this parent",
  pending: "Not checked yet",
};

const OUTCOME_WORDS: Record<ReviewOutcome, string> = {
  wrong_file: "The club found that a file was mixed up",
  wrong_pedigree: "The club found that the listed parent is wrong",
  unresolved: "The club has looked at this and could not settle it",
};

interface Props {
  dogId: string;
  dogName: string;
  approved: boolean;
}

export function GeneticsTab({ dogId, dogName, approved }: Props) {
  const { data, error, refetch } = useDogGenetics(dogId);
  const [replacing, setReplacing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  /** From the last upload. */
  const [warnings, setWarnings] = useState<DnaWarning[]>([]);
  const uploading = useIsMutating({ mutationKey: uploadKey(dogId) }) > 0;
  // The upload form starts from the research choice, so it must not open mid-save.
  const savingConsent = useIsMutating({ mutationKey: consentKey(dogId) }) > 0;

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-gray-900">Genetics</h2>
        {data?.hasDna && data.canManage && (
          <div className="flex gap-2">
            <button
              type="button"
              className={BUTTON}
              disabled={uploading || savingConsent}
              onClick={() => setReplacing(!replacing)}
            >
              {replacing ? "Cancel replace" : "Replace file"}
            </button>
            <button
              type="button"
              className={BUTTON}
              disabled={uploading}
              onClick={() => setConfirmingDelete(true)}
            >
              Delete
            </button>
          </div>
        )}
      </div>

      {warnings.length > 0 && (
        <div role="alert" className="bg-amber-50 border border-amber-300 rounded-lg p-3 space-y-2">
          {warnings.map((warning) => (
            <p key={warning.code} className="text-sm text-amber-900">
              {warning.message}
              {warning.dogName && ` The other dog is ${warning.dogName}.`}
            </p>
          ))}
          <button type="button" className={BUTTON} onClick={() => setWarnings([])}>
            Dismiss
          </button>
        </div>
      )}

      {!data && !error && (
        <div className="flex justify-center py-8" role="status" aria-label="Loading">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900" />
        </div>
      )}

      {!data && error && (
        <div role="alert" className="space-y-2">
          <p className="text-sm text-red-700">
            {errorText(error, "We couldn't load this dog's genetics.")}
          </p>
          <button type="button" className={BUTTON} onClick={() => refetch()}>
            Try again
          </button>
        </div>
      )}

      {data && error && (
        <div role="alert" className="space-y-2">
          <p className="text-sm text-red-700">
            We couldn't refresh this page, so it may be out of date.
          </p>
          <button type="button" className={BUTTON} onClick={() => refetch()}>
            Try again
          </button>
        </div>
      )}

      {data && !data.hasDna && !data.canManage && (
        <p className="text-sm text-gray-600">No DNA on file for this dog.</p>
      )}

      {data?.canManage && (!data.hasDna || replacing) && (
        <DnaUploadForm
          dogId={dogId}
          dogName={dogName}
          researchConsent={data.researchConsent}
          onUploaded={(uploaded) => {
            setReplacing(false);
            setWarnings(uploaded);
          }}
        />
      )}

      {data?.hasDna && (
        <DnaOnFile
          data={data}
          dogId={dogId}
          dogName={dogName}
          approved={approved}
          replacing={replacing}
        />
      )}

      {confirmingDelete && (
        <DeleteDnaDialog
          dogId={dogId}
          dogName={dogName}
          onClose={() => setConfirmingDelete(false)}
          onDeleted={() => {
            setConfirmingDelete(false);
            setReplacing(false);
            setWarnings([]);
          }}
        />
      )}
    </div>
  );
}

function DnaOnFile({
  data,
  dogId,
  dogName,
  approved,
  replacing,
}: {
  data: DogGenetics;
  dogId: string;
  dogName: string;
  approved: boolean;
  replacing: boolean;
}) {
  const { figures, percentiles } = data;
  const { member } = useCurrentMember();
  const { hasMinLevel } = useTiers();
  const mayOpenMap = hasMinLevel(member, PERMISSIONS["research:access"].minLevel);

  return (
    <div className="space-y-5">
      <p className="text-sm text-gray-600 break-words">
        {data.lab && `${LABS[data.lab] ?? data.lab} · `}
        {data.markerCount?.toLocaleString()} markers
        {data.uploadedAt &&
          ` · uploaded ${new Date(data.uploadedAt).toLocaleDateString(undefined, {
            day: "numeric",
            month: "short",
            year: "numeric",
          })}`}
        {data.canManage && data.sampleNumber && ` · sample number ${data.sampleNumber}`}
      </p>

      {figures && (
        <div className="space-y-3">
          <dl className="space-y-3">
            <Figure
              label="Inbreeding (from DNA)"
              value={figures.froh}
              percentile={percentiles?.froh}
              meaning="How much of the DNA came out the same from both parents in long unbroken stretches, a sign that the sire and dam share ancestors."
            />
            <Figure
              label="Variation"
              value={figures.heterozygosity}
              percentile={percentiles?.heterozygosity}
              meaning="The share of DNA markers where this dog carries two different letters."
            />
          </dl>
          {percentiles?.preliminary && (
            <p className="text-sm text-gray-600">These percentiles come from a preliminary map.</p>
          )}
          <p className="text-sm text-gray-600">
            May differ from your lab's figures, which are calculated differently.
          </p>
        </div>
      )}

      {data.parents.length > 0 && (
        <Parents parents={data.parents} approved={approved} canManage={data.canManage} />
      )}

      {data.placement ? (
        mayOpenMap && (
          <Link to={`/genetic-map?dog=${dogId}`} className={`${BUTTON} inline-block`}>
            See {dogName} on the map
          </Link>
        )
      ) : (
        <p className="text-sm text-gray-600">
          {approved
            ? "Its position appears when the club builds or updates the map."
            : "Appears on the map once the club approves this dog."}
        </p>
      )}

      {data.canManage && <Manage data={data} dogId={dogId} replacing={replacing} />}
    </div>
  );
}

function Figure({
  label,
  value,
  percentile,
  meaning,
}: {
  label: string;
  value: number;
  percentile: number | undefined;
  meaning: string;
}) {
  return (
    <div>
      <dt className="text-sm font-medium text-gray-700">{label}</dt>
      <dd>
        <span className="text-2xl font-semibold text-gray-900">{value.toFixed(2)}</span>
        {percentile !== undefined && (
          <span className="ml-2 text-sm text-gray-700">{percentileWording(percentile)}</span>
        )}
        <p className="text-sm text-gray-600">{meaning}</p>
      </dd>
    </div>
  );
}

function Parents({
  parents,
  approved,
  canManage,
}: {
  parents: ParentStatus[];
  approved: boolean;
  canManage: boolean;
}) {
  const seesAllDogs = useSeesAllDogs();

  return (
    <div>
      <h3 className="text-sm font-semibold text-gray-900 mb-2">Listed parents</h3>
      <ul className="space-y-2">
        {parents.map(({ role, parentName, status, outcome }) => (
          <li key={role} className="text-sm text-gray-700 break-words">
            <span className="font-medium">
              {role === "sire" ? "Sire" : "Dam"}: {parentName}
            </span>
            <p>
              {status === "mismatch"
                ? `This dog's DNA does not fit its listed ${role}, ${parentName}.`
                : status === "unclear" && outcome
                  ? "Unclear."
                  : STATUS_WORDS[status]}
              {/* Once the club has ruled out the file or given up, the advice on files is past. */}
              {status === "mismatch" &&
                (!outcome || outcome === "wrong_file") &&
                ` A mixed-up file is a common cause. ${
                  canManage
                    ? `It may be this dog's file or the ${role}'s. Check this file's sample number against the dog's Embark results and replace it if it is wrong. If it is right, ask the club to check.`
                    : approved
                      ? "Its owner, if it has one, sees this too."
                      : "Its owner, if it has one, sees this once the club approves the dog."
                }`}
            </p>
            {outcome && <p>{OUTCOME_WORDS[outcome]}</p>}
          </li>
        ))}
      </ul>
      {/* Whoever sees all dogs is shown the results before approval. */}
      {!approved && !seesAllDogs && parents.some((parent) => parent.status === "pending") && (
        <p className="mt-2 text-sm text-gray-600">
          Parent results appear once the club approves this dog.
        </p>
      )}
    </div>
  );
}

/** The research choice and the download, for whoever may manage the DNA. */
function Manage({
  data,
  dogId,
  replacing,
}: {
  data: DogGenetics;
  dogId: string;
  replacing: boolean;
}) {
  const { getToken } = useAuth();
  const consent = useSetResearchConsent(dogId);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string>();

  const download = async () => {
    setDownloading(true);
    setDownloadError(undefined);
    try {
      const token = await getToken();
      const file = await api.getBlob(`/genetics/dogs/${dogId}/original`, { token });
      // A zip starts "PK".
      const extension = (await file.slice(0, 2).text()) === "PK" ? "zip" : "tped";
      const url = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${data.sampleNumber ?? "dna"}.${extension}`;
      link.click();
      // Some browsers start reading the file only after the click returns.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      setDownloadError(errorText(error, "The download failed. Try again."));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="border-t border-gray-200 pt-4 space-y-3">
      {/* The upload form has its own box while replacing: never show two. */}
      {!replacing && (
        <>
          <Tick
            checked={consent.isPending ? consent.variables : data.researchConsent}
            // Not disabled while saving, which would drop the keyboard focus.
            onChange={(checked) => !consent.isPending && consent.mutate(checked)}
          >
            {RESEARCH_CONSENT_TEXT}
          </Tick>
          {consent.isError && (
            <p role="alert" className="text-sm text-red-700">
              {errorText(consent.error, "Your choice was not saved. Try again.")}
            </p>
          )}
        </>
      )}
      <button type="button" className={BUTTON} onClick={download} disabled={downloading}>
        {downloading ? "Downloading…" : "Download file"}
      </button>
      {downloadError && (
        <p role="alert" className="text-sm text-red-700">
          {downloadError}
        </p>
      )}
    </div>
  );
}

function DeleteDnaDialog({
  dogId,
  dogName,
  onClose,
  onDeleted,
}: {
  dogId: string;
  dogName: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const remove = useDeleteDna(dogId);
  const dialog = useRef<HTMLDialogElement>(null);
  // A modal <dialog> keeps the keyboard inside it and closes on Escape.
  useEffect(() => dialog.current?.showModal(), []);

  return (
    <dialog
      ref={dialog}
      // No way out while deleting, or the outcome would be lost. A browser may let a
      // second Escape past onCancel, so a dialog that closed anyway is reopened.
      onCancel={(e) => remove.isPending && e.preventDefault()}
      onClose={() => (remove.isPending ? dialog.current?.showModal() : onClose())}
      aria-labelledby="delete-dna-title"
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-lg p-6 space-y-4 backdrop:bg-black/50"
    >
      <h3 id="delete-dna-title" className="text-lg font-semibold text-gray-900">
        Delete {dogName}'s DNA?
      </h3>
      <p className="text-sm text-gray-600">
        This removes the uploaded file, the DNA read from it, {dogName}'s figures and place on the
        map. The dog's effect on the map lasts until the map is next rebuilt, and database backups
        keep a copy until they expire. This cannot be undone.
      </p>
      {remove.isError && (
        <p role="alert" className="text-sm text-red-700">
          {errorText(remove.error, "The DNA was not deleted. Try again.")}
        </p>
      )}
      <div className="flex gap-3 justify-end">
        <button
          type="button"
          className={BUTTON}
          disabled={remove.isPending}
          onClick={() => dialog.current?.close()}
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={remove.isPending}
          onClick={() => remove.mutate(undefined, { onSuccess: onDeleted })}
          className="px-3 py-1.5 text-sm bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
        >
          {remove.isPending ? "Deleting…" : "Delete DNA"}
        </button>
      </div>
    </dialog>
  );
}
