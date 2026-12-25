/** Stops people gaining access to a dog's DNA by making themselves its owner. */
import { eq } from "drizzle-orm";
import type { AuthContext } from "@breed-club/shared";
import type { Database } from "../../db/client.js";
import { dogGenotypes, dogs } from "../../db/schema.js";
import { forbidden } from "../errors.js";
import { canManageDogGenetics } from "./access.js";

/**
 * Call this in the transaction that writes `owner_id`, before the write. It locks
 * the dog, as uploads do, so DNA cannot arrive between the check and the write.
 */
export async function assertMayAssignOwner(
  tx: Database,
  auth: AuthContext,
  dogId: string,
  newOwnerId: string | null | undefined
): Promise<void> {
  // Request bodies may spell a UUID in capitals.
  if (!newOwnerId || newOwnerId.toLowerCase() !== auth.contactId) return;

  const [dog] = await tx
    .select({ owner_id: dogs.owner_id })
    .from(dogs)
    .where(eq(dogs.id, dogId))
    .for("update");
  if (!dog || canManageDogGenetics(auth, dog)) return;

  const [dna] = await tx
    .select({ id: dogGenotypes.id })
    .from(dogGenotypes)
    .where(eq(dogGenotypes.dog_id, dogId));
  if (dna) throw forbidden("Only an admin can assign this dog to you.");
}
