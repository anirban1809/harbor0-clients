import { z } from 'zod';

/**
 * Keeping people safe from what others send them: reporting a transfer or share to harbor0
 * support, and blocking its sender. A blocked account can no longer send transfers, share
 * items or invite the blocker to sync, and what it already sent is declined or removed.
 */

/** Why someone reports what they were sent, in the order the apps list them. */
export const CONTENT_REPORT_REASONS = {
  SPAM: 'Spam or files I didn’t want',
  ABUSE: 'Harassment or abuse',
  ILLEGAL: 'Illegal or harmful content',
  OTHER: 'Something else',
} as const;
export type ContentReportReason = keyof typeof CONTENT_REPORT_REASONS;
export const contentReportReason = z.enum(
  Object.keys(CONTENT_REPORT_REASONS) as [ContentReportReason, ...ContentReportReason[]],
);
export const CONTENT_REPORT_DETAILS_MAX = 2000;
/** Reports one account may send in a day, since each one emails support. */
export const CONTENT_REPORTS_PER_DAY = 20;

const userId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/);

export const contentReportInput = z
  .object({
    /** A transfer the reporter received, or a share made with them. */
    targetType: z.enum(['TRANSFER', 'SHARE']),
    targetId: userId,
    reason: contentReportReason,
    details: z
      .string()
      .trim()
      .max(CONTENT_REPORT_DETAILS_MAX, `Keep it under ${CONTENT_REPORT_DETAILS_MAX} characters.`)
      .optional(),
    /** Blocks the sender as well. */
    block: z.boolean().optional(),
  })
  .strict();
export type ContentReportInput = z.infer<typeof contentReportInput>;
export const contentReportResultSchema = z.object({
  report: z.object({ id: z.string(), ticketId: z.string(), createdAt: z.string() }),
  blocked: z.boolean(),
});

export const blockedUserSchema = z.object({
  userId: z.string(),
  username: z.string().nullable(),
  displayName: z.string(),
  blockedAt: z.string(),
});
export type BlockedUser = z.infer<typeof blockedUserSchema>;
export const blockedUserListSchema = z.object({ items: z.array(blockedUserSchema) });
export const blockedUserParam = userId;
