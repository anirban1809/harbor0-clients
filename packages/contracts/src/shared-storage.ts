import { z } from 'zod';

/**
 * Shared storage: an account with a subscription plan (annual or 3-year) shares it with up to 5
 * other accounts. For each person the owner picks a share of a common pool (optionally limited)
 * or a set amount kept for them alone. Lifetime storage is never shared. Each person keeps their
 * own storage and fills it first; shared storage is added on top. Spec: docs/specs/shared-storage.md.
 */

/** People an owner can share with, not counting the owner. */
export const SHARED_STORAGE_MAX_PEOPLE = 5;
/** People added or removed per window, so places can't be resold. */
export const SHARED_STORAGE_MAX_CHANGES = 5;
export const SHARED_STORAGE_CHANGE_WINDOW_DAYS = 90;
export const SHARED_STORAGE_INVITE_DAYS = 14;
/** How long someone keeps what they use after they leave, or after the owner's plan runs short. */
export const SHARED_STORAGE_GRACE_DAYS = 30;
/** The most one account can receive from all owners together. */
export const SHARED_STORAGE_RECEIVED_MAX = 20_000_000_000_000;
/** The smallest set amount, limit or request. */
export const SHARED_STORAGE_MIN_BYTES = 1_000_000_000;

/** POOL: uses what's free in the owner's shared storage. AMOUNT: a fixed amount for them alone. */
export const shareMode = z.enum(['POOL', 'AMOUNT']);
export type ShareMode = z.infer<typeof shareMode>;

const bytes = z.number().int().min(SHARED_STORAGE_MIN_BYTES).max(SHARED_STORAGE_RECEIVED_MAX);
/** A request for more, waiting for the owner's answer. */
export const shareRequestSchema = z.object({ bytes: z.number(), at: z.string() });

/** What one person receives from one owner, as that person sees it. */
export const sharedInSchema = z.object({
  ownerId: z.string(),
  ownerName: z.string(),
  mode: shareMode,
  amountBytes: z.number().nullable(),
  limitBytes: z.number().nullable(),
  /** For a pool: what they can still add from it, within their limit. */
  poolFreeBytes: z.number().nullable(),
  /** Their use beyond their own storage that this owner's storage holds. */
  usedBytes: z.number(),
  /** Set once they've left or been removed, or the owner's plan ran short. */
  graceEndsAt: z.string().nullable(),
  request: shareRequestSchema.nullable(),
});
export type SharedIn = z.infer<typeof sharedInSchema>;

/** One person in the owner's group, as the owner sees them. */
export const shareMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  username: z.string(),
  email: z.string(),
  mode: shareMode,
  amountBytes: z.number().nullable(),
  limitBytes: z.number().nullable(),
  usedBytes: z.number(),
  joinedAt: z.string(),
  graceEndsAt: z.string().nullable(),
  request: shareRequestSchema.nullable(),
});
export type ShareMember = z.infer<typeof shareMemberSchema>;

export const shareInviteSchema = z.object({
  id: z.string(),
  /** The address or username the owner typed. */
  to: z.string(),
  mode: shareMode,
  amountBytes: z.number().nullable(),
  limitBytes: z.number().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type ShareInvite = z.infer<typeof shareInviteSchema>;

/** An invitation someone else sent to this account. */
export const shareInvitationSchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  ownerName: z.string(),
  ownerUsername: z.string(),
  mode: shareMode,
  amountBytes: z.number().nullable(),
  limitBytes: z.number().nullable(),
  expiresAt: z.string(),
});
export type ShareInvitation = z.infer<typeof shareInvitationSchema>;

export const sharedStorageSchema = z.object({
  /** Subscription storage the owner can share; 0 without a plan. */
  shareableBytes: z.number(),
  /** What the owner can still give out now as set amounts or a larger limit. */
  spareBytes: z.number(),
  placesLeft: z.number(),
  /** People the owner can still add or remove in the current 90 days. */
  changesLeft: z.number(),
  /** Present once anyone shares the pool. */
  pool: z
    .object({
      poolBytes: z.number(),
      usedBytes: z.number(),
      freeBytes: z.number(),
      /** The owner's own part of `usedBytes`. */
      ownerUsedBytes: z.number(),
    })
    .nullable(),
  /** Set when the owner's plan no longer covers what the group uses. */
  graceEndsAt: z.string().nullable(),
  members: z.array(shareMemberSchema),
  invites: z.array(shareInviteSchema),
  received: z.array(sharedInSchema),
  invitations: z.array(shareInvitationSchema),
});
export type SharedStorage = z.infer<typeof sharedStorageSchema>;

export const shareInviteInput = z
  .object({
    /** An email address or a username. */
    to: z.string().trim().min(1).max(320),
    mode: shareMode,
    amountBytes: bytes.optional(),
    limitBytes: bytes.optional(),
  })
  .strict();
export type ShareInviteInput = z.infer<typeof shareInviteInput>;

export const shareMemberInput = z
  .object({
    mode: shareMode,
    amountBytes: bytes.optional(),
    /** For a pool; null takes the limit away. */
    limitBytes: bytes.nullable().optional(),
  })
  .strict();
export type ShareMemberInput = z.infer<typeof shareMemberInput>;

export const shareAskInput = z.object({ bytes }).strict();
export type ShareAskInput = z.infer<typeof shareAskInput>;
