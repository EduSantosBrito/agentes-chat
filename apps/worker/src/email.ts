import { z } from "zod";

/** The one form of an address that sign-up, invitations and OWNER_EMAIL are stored and compared in. */
export const emailAddress = z.email().max(254).toLowerCase();
