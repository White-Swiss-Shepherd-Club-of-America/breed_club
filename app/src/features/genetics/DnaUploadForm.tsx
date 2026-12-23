/** Choose a DNA file, confirm whose it is, agree, and upload it. */
import { useEffect, useRef, useState } from "react";
import { useIsMutating } from "@tanstack/react-query";
import {
  CONSENT_TEXT,
  CONSENT_VERSION,
  dnaFileErrorMessage,
  MAX_MARKERS,
  RESEARCH_CONSENT_TEXT,
  type DnaFileProblem,
} from "@breed-club/shared/genetics";
import type { DnaReadRequest, DnaReadResult } from "./dna-reader.worker";
import { errorText, uploadKey, useUploadDna, type DnaWarning } from "./useGenetics";

/** The server's limit on the file as chosen. */
const MAX_FILE_BYTES = 10 * 1024 * 1024;

type Choice =
  | { state: "none" }
  | { state: "reading" }
  | { state: "problem"; code: DnaFileProblem }
  | { state: "ready"; file: File; dna: Extract<DnaReadResult, { ok: true }> };

interface Props {
  dogId: string;
  dogName: string;
  /** The research choice already made, when replacing a file. */
  researchConsent: boolean;
  onUploaded: (warnings: DnaWarning[]) => void;
}

export function DnaUploadForm({ dogId, dogName, researchConsent, onUploaded }: Props) {
  const [choice, setChoice] = useState<Choice>({ state: "none" });
  const [isThisDog, setIsThisDog] = useState(false);
  const [agreed, setAgreed] = useState(false);
  // Undefined until the box is changed here: until then it follows the server.
  const [researchEdit, setResearch] = useState<boolean>();
  const research = researchEdit ?? researchConsent;
  const [uploadError, setUploadError] = useState<string>();
  const upload = useUploadDna(dogId);
  // Also true of an upload started before the person left this page and came back.
  const running = useIsMutating({ mutationKey: uploadKey(dogId) });
  const uploading = upload.isPending || running > 0;
  const worker = useRef<Worker | null>(null);
  /** The latest file picked, so that a slower earlier one is ignored. */
  const picked = useRef<File | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const stopWorker = () => {
    worker.current?.terminate();
    worker.current = null;
  };

  useEffect(
    () => () => {
      picked.current = null;
      stopWorker();
    },
    []
  );

  const readFile = async (file: File | undefined) => {
    stopWorker();
    picked.current = file ?? null;
    setIsThisDog(false);
    setUploadError(undefined);
    if (!file) return setChoice({ state: "none" });
    if (file.size > MAX_FILE_BYTES) return setChoice({ state: "problem", code: "FILE_TOO_LARGE" });
    setChoice({ state: "reading" });

    const unreadable = () => {
      if (picked.current !== file) return;
      stopWorker();
      setChoice({ state: "problem", code: "UNREADABLE" });
    };
    let bytes: ArrayBuffer;
    try {
      bytes = await file.arrayBuffer();
    } catch {
      return unreadable();
    }
    if (picked.current !== file) return;

    const reader = new Worker(new URL("./dna-reader.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.current = reader;
    reader.onerror = unreadable;
    reader.onmessage = ({ data }: MessageEvent<DnaReadResult>) => {
      stopWorker();
      if (!data.ok) return setChoice({ state: "problem", code: data.code });
      // The server refuses it, so it is not sent.
      if (data.markerCount > MAX_MARKERS) {
        return setChoice({ state: "problem", code: "TOO_MANY_MARKERS" });
      }
      setChoice({ state: "ready", file, dna: data });
    };
    const request: DnaReadRequest = { bytes, filename: file.name };
    reader.postMessage(request, [bytes]);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (choice.state !== "ready" || !isThisDog || !agreed || uploading) return;
    setUploadError(undefined);
    const { sampleNumber, checksum, genotypes, chromPos, names } = choice.dna;
    try {
      const { warnings } = await upload.mutateAsync({
        original: choice.file,
        sampleNumber,
        checksum,
        genotypes,
        chromPos,
        names,
        consentVersion: CONSENT_VERSION,
        researchConsent: research,
      });
      onUploaded(warnings);
    } catch (error) {
      setUploadError(errorText(error, "The upload failed. Check your connection and try again."));
    } finally {
      // Sent or refused, the DNA is not kept: another try starts from the file.
      upload.reset();
      picked.current = null;
      if (input.current) input.current.value = "";
      setChoice({ state: "none" });
      setIsThisDog(false);
    }
  };

  const name = <strong className="font-semibold">{dogName}</strong>;

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div>
        <label htmlFor="dna-file" className="block text-sm font-medium text-gray-700 mb-1">
          Embark raw data file (zip or .tped)
        </label>
        <input
          ref={input}
          id="dna-file"
          type="file"
          disabled={uploading}
          onChange={(e) => readFile(e.target.files?.[0])}
          className="block w-full text-sm text-gray-700 file:mr-3 file:px-3 file:py-2 file:text-sm file:bg-white file:text-gray-700 file:border file:border-gray-300 file:rounded-lg hover:file:bg-gray-50 focus-visible:outline-2 focus-visible:outline-gray-900"
        />
      </div>

      <p role="status" className="text-sm text-gray-600 empty:!m-0">
        {choice.state === "reading" && "Reading the file…"}
        {uploading && "Uploading…"}
      </p>

      {choice.state === "problem" && (
        <p role="alert" className="text-sm text-red-700">
          {dnaFileErrorMessage(choice.code)}
        </p>
      )}

      {choice.state === "ready" && (
        <fieldset disabled={uploading} className="space-y-3">
          <p className="text-sm text-gray-700 break-words">
            {choice.dna.sampleNumber ? (
              <>
                Sample number <strong className="font-semibold">{choice.dna.sampleNumber}</strong> ·{" "}
                {choice.dna.markerCount.toLocaleString()} markers. Embark files do not name the dog.
                Check that this number matches the one in {name}'s Embark results.
              </>
            ) : (
              <>
                This file has been renamed, so we can't show its Embark sample number. Make sure it
                belongs to {name}.
              </>
            )}
          </p>
          <Tick checked={isThisDog} onChange={setIsThisDog} required>
            This is {dogName}'s file
          </Tick>
          <Tick checked={agreed} onChange={setAgreed} required>
            {CONSENT_TEXT}
          </Tick>
          <Tick checked={research} onChange={setResearch}>
            <span className="font-medium">Optional:</span> {RESEARCH_CONSENT_TEXT}
          </Tick>
        </fieldset>
      )}

      {uploadError && (
        <p role="alert" className="text-sm text-red-700">
          {uploadError}
        </p>
      )}

      <button
        type="submit"
        disabled={choice.state !== "ready" || !isThisDog || !agreed || uploading}
        className="px-4 py-2 text-sm bg-gray-900 text-white rounded-lg hover:bg-gray-800 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900"
      >
        Upload
      </button>
    </form>
  );
}

export function Tick({
  checked,
  onChange,
  required,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className="flex items-start gap-2 text-sm text-gray-700">
      <input
        type="checkbox"
        checked={checked}
        required={required}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 flex-shrink-0 accent-gray-900"
      />
      <span>{children}</span>
    </label>
  );
}
