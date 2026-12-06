import { useEffect, useState } from "react";

/** The public data every page shares. Nothing here is typed in: it all comes from the services' public endpoints. */
export interface Shift { shift: number; date: string; starts: string; ends: string }
export interface Schedule {
  examName: string;
  shifts: Shift[];
  reportingMinutesBefore: number;
  gateClosesMinutesBefore: number;
  instructions: string[];
  helpdesk?: string;
}
export interface Announcement { id: string; title: string; body: string; linkLabel: string | null; linkHref: string | null; publishedAt: string }
export interface Exam { id: string; name: string; feePaise: number; openedAt: string; applicationsClosedAt?: string | null; schedule: Schedule; announcements: Announcement[] }
interface Site { platform: string; board: string; tagline: string; helpdesk: string; exams: Exam[] }

/** Tell every page that published data changed (the admin saved something), so they load it again. */
export const dataChanged = () => window.dispatchEvent(new Event("ph-data-changed"));
export interface KeySet { version: number; kind: "provisional" | "revised"; reason: string; publishedAt: string; current: boolean; objectionsCloseAt?: string | null }
export interface Revision { revision: number; publishAt: string; reason: string; rows: number; changed: number }
export interface CardStatus { released: boolean; releasedAt: string | null; ready: number; current: number }

export async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url);
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

/** The site settings and the exams with a published schedule (reloaded when the admin changes them). */
export function useExams() {
  const [state, setState] = useState<Site | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const again = () => setTick((n) => n + 1);
    window.addEventListener("ph-data-changed", again);
    return () => window.removeEventListener("ph-data-changed", again);
  }, []);
  useEffect(() => {
    void getJson<Site>("/public/exams").then((d) => (d ? (setState(d), setFailed(false)) : setFailed(true)));
  }, [tick]);
  useEffect(() => {
    if (state) document.title = `${state.platform} · ${state.board}`;
  }, [state]);
  return { platform: state?.platform ?? "", board: state?.board ?? "", tagline: state?.tagline ?? "", helpdesk: state?.helpdesk ?? "", exams: state?.exams ?? null, failed };
}

/** Everything published about one exam: answer keys, admit card release, result revisions. */
export function useExamNotices(examId: string | null, refreshKey = 0) {
  const [data, setData] = useState<{ keys: KeySet[]; cards: CardStatus | null; revisions: Revision[]; nextPublicationAt: string | null } | null>(null);
  const [tick, setTick] = useState(0);
  // At the announced minute the notices change by themselves: reload just after it.
  useEffect(() => {
    if (!data?.nextPublicationAt) return;
    const wait = new Date(data.nextPublicationAt).getTime() - Date.now() + 1500;
    const t = setTimeout(() => setTick((n) => n + 1), Math.max(1000, Math.min(wait, 2 ** 31 - 1)));
    return () => clearTimeout(t);
  }, [data?.nextPublicationAt]);
  useEffect(() => {
    if (!examId) return;
    const id = encodeURIComponent(examId);
    void Promise.all([
      getJson<KeySet[]>(`/public/answer-keys/${id}`),
      getJson<CardStatus>(`/public/admit-card-status/${id}`),
      getJson<{ revisions: Revision[]; nextPublicationAt: string | null }>(`/results/${id}/revisions`),
    ]).then(([keys, cards, rev]) =>
      setData({ keys: keys ?? [], cards, revisions: rev?.revisions ?? [], nextPublicationAt: rev?.nextPublicationAt ?? null }),
    );
  }, [examId, refreshKey, tick]);
  return data;
}

export const rupees = (paise: number) => `Rs ${(paise / 100).toLocaleString("en-IN")}`;
export const longDate = (iso: string) =>
  new Date(iso.length === 10 ? `${iso}T00:00:00` : iso).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });
export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
export function minutesBefore(time: string, minutes: number) {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const t = Math.max(0, h * 60 + m - minutes);
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}
