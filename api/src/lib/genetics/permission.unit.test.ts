import { describe, expect, it } from "vitest";
import { hasPermission, type AuthContext } from "@breed-club/shared";
import { updateMemberSchema } from "@breed-club/shared/validation.js";

const auth = (tierLevel: number, can_view_genetics: boolean, isAdmin = false) =>
  ({ tierLevel, isAdmin, flags: { can_view_genetics } }) as unknown as AuthContext;

describe("genetics:view_all", () => {
  it.each([
    ["a member with the flag", auth(20, true), true],
    ["a member without the flag", auth(20, false), false],
    ["a non-member with the flag", auth(1, true), false],
    ["an admin without the flag", auth(100, false, true), true],
  ])("%s", (_, context, allowed) => {
    expect(hasPermission(context, "genetics:view_all")).toBe(allowed);
  });

  it("can be set through the admin member update", () => {
    expect(updateMemberSchema.parse({ can_view_genetics: true })).toEqual({
      can_view_genetics: true,
    });
  });
});
