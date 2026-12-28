import { PERMISSIONS } from "@breed-club/shared";
import { useCurrentMember } from "@/hooks/useCurrentMember";
import { useTiers } from "@/hooks/useTiers";

/** Whether the viewer may see any dog's DNA: genetics:view_all, as the server decides it. */
export function useSeesAllDogs(): boolean {
  const { member } = useCurrentMember();
  const { isAdmin, hasMinLevel } = useTiers();
  return (
    isAdmin(member) ||
    (!!member?.can_view_genetics &&
      hasMinLevel(member, PERMISSIONS["genetics:view_all"].minLevel))
  );
}
