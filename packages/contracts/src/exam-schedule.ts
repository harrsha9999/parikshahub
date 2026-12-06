import { z } from "zod";

/**
 * An exam's published schedule: data the board enters (never hard-coded), owned by registration and announced as
 * cycle.scheduled v1. Allocation prints it on admit cards; the public site shows it as the important dates.
 */
export const examScheduleSchema = z.object({
  examName: z.string().min(3).max(160),
  shifts: z
    .array(
      z.object({
        shift: z.int().min(1).max(3),
        date: z.iso.date(),
        starts: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/),
        ends: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/),
      }),
    )
    .min(1)
    .max(3),
  /** Candidates must report this many minutes before the start; the gate closes this many minutes before it. */
  reportingMinutesBefore: z.int().min(0).max(240),
  gateClosesMinutesBefore: z.int().min(0).max(240),
  instructions: z.array(z.string().min(3).max(300)).max(15),
  helpdesk: z.string().max(200).optional(),
});
export type ExamSchedule = z.infer<typeof examScheduleSchema>;

/** "10:00" minus 60 minutes -> "09:00" (same day; schedules never cross midnight). */
export function minutesBefore(time: string, minutes: number): string {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const t = Math.max(0, h * 60 + m - minutes);
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

/** Site-wide settings the board's admin edits: shown on the public site, printed on admit cards. */
export const siteSettingsSchema = z.object({
  platformName: z.string().min(2).max(60),
  boardName: z.string().min(3).max(120),
  tagline: z.string().max(160).default(""),
  helpdesk: z.string().max(200).default(""),
});
export type SiteSettings = z.infer<typeof siteSettingsSchema>;

export const announcementSchema = z.object({
  title: z.string().min(3).max(160),
  body: z.string().max(1000).default(""),
  linkLabel: z.string().max(60).optional(),
  linkHref: z.string().max(300).regex(/^(#\/|https?:\/\/)/, "a link must start with #/ or http(s)://").optional(),
});
