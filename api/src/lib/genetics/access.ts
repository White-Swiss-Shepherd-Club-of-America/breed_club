/**
 * Who may see or change a dog's DNA.
 *
 * Deliberately not isDogOwner()/memberOwnsDog(): those also admit clearance
 * approvers, and anyone for unowned dogs under a club setting.
 */
import { hasPermission, type AuthContext } from "@breed-club/shared";

type Owned = { owner_id: string | null };

export function ownsDogGenetics(auth: AuthContext, dog: Owned): boolean {
  return dog.owner_id !== null && dog.owner_id === auth.contactId;
}

export function canViewDogGenetics(auth: AuthContext, dog: Owned): boolean {
  return ownsDogGenetics(auth, dog) || hasPermission(auth, "genetics:view_all");
}

export function canManageDogGenetics(auth: AuthContext, dog: Owned): boolean {
  return ownsDogGenetics(auth, dog) || auth.isAdmin;
}
