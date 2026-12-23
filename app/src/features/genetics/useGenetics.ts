/**
 * Hooks for dogs' DNA: status and figures, the diversity map, comparisons and
 * parent checks.
 */

import { useAuth } from "@clerk/clerk-react";
import { useQuery, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Figures, ParentVerdict } from "@breed-club/shared/genetics";
import { api, ApiRequestError } from "@/lib/api";

export type ParentRole = "sire" | "dam";
export type ReviewOutcome = "wrong_file" | "wrong_pedigree" | "unresolved";

export interface ParentStatus {
  role: ParentRole;
  parentName: string;
  status: ParentVerdict | "no_dna" | "pending";
  outcome: ReviewOutcome | null;
}

export interface DogGenetics {
  hasDna: boolean;
  canManage: boolean;
  sampleNumber: string | null;
  lab: string | null;
  markerCount: number | null;
  uploadedAt: string | null;
  researchConsent: boolean;
  figures: Figures | null;
  /** 0 to 100, among the founding dogs of the club's map. Null without DNA or a map. */
  percentiles: { froh: number; heterozygosity: number; preliminary: boolean } | null;
  placement: { mapLabel: string; preliminary: boolean } | null;
  parents: ParentStatus[];
}

export interface DnaWarning {
  code: "DUPLICATE" | "SEX_MISMATCH";
  message: string;
  /** The other dog of a duplicate, for those who may see any dog's DNA. */
  dogName?: string;
}

export interface MapPoint {
  x: number;
  y: number;
  z: number;
  kind: "focus" | "mine" | "other";
  id?: string;
  name?: string;
}

export interface GeneticMap {
  map: {
    label: string;
    version: string;
    preliminary: boolean;
    founderCount: number;
    varianceShare: [number, number, number];
  } | null;
  collected: number;
  target: number;
  waiting: number;
  points: MapPoint[];
}

export interface DogComparison {
  sharedPct: number | null;
  percentile: number | null;
  comparable: boolean;
}

export interface ParentCheck {
  id: string;
  dog: { id: string; name: string };
  parent: { id: string; name: string };
  role: ParentRole;
  verdict: ParentVerdict;
  oppositePct: number;
  trioPct: number | null;
  outcome: ReviewOutcome | null;
  note: string | null;
}

/** The server's message, or the fallback: over HTTP/2 a bare failure has none. */
export const errorText = (error: unknown, fallback: string) =>
  (error instanceof ApiRequestError && error.error.message) || fallback;

/** So that the tab can tell what is still running for this dog. */
export const uploadKey = (dogId: string) => ["uploadDna", dogId];
export const consentKey = (dogId: string) => ["dnaConsent", dogId];

/**
 * Refetches everything that a change to DNA can alter. Mutations wait for it, so
 * their buttons stay busy until the page shows the change.
 */
function refreshGenetics(queryClient: QueryClient) {
  const keys = ["dogGenetics", "geneticMap", "compareDogs", "parentageReviews", "parentFits"];
  return Promise.all(keys.map((key) => queryClient.invalidateQueries({ queryKey: [key] })));
}

export function useDogGenetics(dogId: string) {
  const { getToken, isSignedIn } = useAuth();

  return useQuery({
    queryKey: ["dogGenetics", dogId],
    queryFn: async () => {
      const token = await getToken();
      return api.get<DogGenetics>(`/genetics/dogs/${dogId}`, { token });
    },
    enabled: isSignedIn === true,
  });
}

export function useUploadDna(dogId: string) {
  const { getToken } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: uploadKey(dogId),
    mutationFn: async (upload: {
      original: File;
      sampleNumber: string | null;
      checksum: string;
      genotypes: Uint8Array<ArrayBuffer>;
      chromPos: Uint8Array<ArrayBuffer>;
      names: string;
      consentVersion: string;
      researchConsent: boolean;
    }) => {
      const { known } = await api.get<{ known: boolean }>(
        `/genetics/marker-lists/${upload.checksum}`,
        { token: await getToken() }
      );
      const form = new FormData();
      form.append("original", upload.original);
      form.append("genotypes", new Blob([upload.genotypes]));
      form.append("markerListChecksum", upload.checksum);
      if (!known) {
        form.append("chromPos", new Blob([upload.chromPos]));
        form.append("markerNames", upload.names);
      }
      if (upload.sampleNumber) form.append("sampleNumber", upload.sampleNumber);
      form.append("consent", "true");
      form.append("consentVersion", upload.consentVersion);
      form.append("researchConsent", String(upload.researchConsent));
      return api.postForm<{ warnings: DnaWarning[] }>(`/genetics/dogs/${dogId}/dna`, form, {
        token: await getToken(),
      });
    },
    // The variables hold DNA: drop them as soon as the caller lets go.
    gcTime: 0,
    onSuccess: () => refreshGenetics(queryClient),
  });
}

export function useDeleteDna(dogId: string) {
  const { getToken } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      const token = await getToken();
      return api.delete<void>(`/genetics/dogs/${dogId}`, { token });
    },
    onSuccess: () => refreshGenetics(queryClient),
  });
}

export function useSetResearchConsent(dogId: string) {
  const { getToken } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: consentKey(dogId),
    mutationFn: async (researchConsent: boolean) => {
      const token = await getToken();
      return api.patch<DogGenetics>(
        `/genetics/dogs/${dogId}/consent`,
        { researchConsent },
        { token }
      );
    },
    onSuccess: (view) => queryClient.setQueryData(["dogGenetics", dogId], view),
    // The change may have been saved even if the answer was lost.
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["dogGenetics", dogId] }),
  });
}

export function useGeneticMap(dogId?: string) {
  const { getToken, isSignedIn } = useAuth();

  return useQuery({
    queryKey: ["geneticMap", dogId],
    queryFn: async () => {
      const token = await getToken();
      return api.get<GeneticMap>("/genetics/map", { token, params: { dog: dogId } });
    },
    enabled: isSignedIn === true,
  });
}

export function useCompareDogs(a?: string, b?: string) {
  const { getToken, isSignedIn } = useAuth();

  return useQuery({
    queryKey: ["compareDogs", a, b],
    queryFn: async () => {
      const token = await getToken();
      return api.get<DogComparison>("/genetics/compare", { token, params: { a, b } });
    },
    enabled: isSignedIn === true && !!a && !!b && a !== b,
  });
}

export function useParentageReviews() {
  const { getToken, isSignedIn } = useAuth();

  return useQuery({
    queryKey: ["parentageReviews"],
    queryFn: async () => {
      const token = await getToken();
      return api.get<{ checks: ParentCheck[] }>("/genetics/parentage", { token });
    },
    enabled: isSignedIn === true,
  });
}

/** Dogs that could be the parent instead. Costly, so only fetched when asked for. */
export function useParentFits(checkId: string, enabled: boolean) {
  const { getToken, isSignedIn } = useAuth();

  return useQuery({
    queryKey: ["parentFits", checkId],
    queryFn: async () => {
      const token = await getToken();
      return api.get<{ fits: { id: string; name: string }[] }>(
        `/genetics/parentage/${checkId}/fits`,
        { token }
      );
    },
    enabled: isSignedIn === true && enabled,
  });
}

export function useReviewParentage() {
  const { getToken } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    // Only the changed fields, each with the value it was changed from, so that a
    // page out of date cannot undo another reviewer's work.
    mutationFn: async ({
      checkId,
      ...review
    }: {
      checkId: string;
      outcome?: ReviewOutcome | null;
      previousOutcome?: ReviewOutcome | null;
      note?: string;
      previousNote?: string;
    }) => {
      const token = await getToken();
      return api.patch<{ id: string; outcome: ReviewOutcome | null }>(
        `/genetics/parentage/${checkId}`,
        review,
        { token }
      );
    },
    onSuccess: () => refreshGenetics(queryClient),
  });
}
