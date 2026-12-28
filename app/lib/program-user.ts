/**
 * The program's own user
 *
 * This module deals with the one user who is not a person: "Fisqua",
 * written by migration 0153. It stands as the creator of what the
 * program makes on someone's behalf where that someone has no place,
 * such as a workspace's standing project made when a member of another
 * workspace files the first record proposal into it. It holds no role,
 * leads no project, cannot sign in (its address receives no mail) and
 * is sent nothing (its digest is off); the people lists leave it out.
 *
 * @version v0.12.0
 */

export const PROGRAM_USER_ID = "f15c0a00-0000-4000-8000-000000000001";

/** Its address, which cannot receive mail (`.invalid`, RFC 2606). */
export const PROGRAM_USER_EMAIL = "fisqua@system.invalid";

// @version v0.12.0
