/** Calendar helpers for the organisation's time zone (iPaidThat is a French product: Europe/Paris by default). */

/** UTC offset ("+01:00") of `timeZone` around noon of `day` (YYYY-MM-DD). */
export function zoneOffset(day: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" }).formatToParts(
    new Date(`${day}T12:00:00Z`),
  );
  const name = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-]\d{2})(?::?(\d{2}))?/.exec(name);
  return m ? `${m[1]}:${m[2] ?? "00"}` : "+00:00";
}

/**
 * Start (00:00:00) or end (23:59:59) of a local day as an ISO date-time with its offset, so
 * the API applies whole local days whatever its own time zone. A date-only upper bound on
 * iPaidThat's `created_before` EXCLUDES that day (checked on a live account).
 */
export function dayBoundary(day: string, timeZone: string, end: boolean): string {
  return `${day}T${end ? "23:59:59" : "00:00:00"}${zoneOffset(day, timeZone)}`;
}

/** Local calendar day (YYYY-MM-DD) of an ISO date-time. */
export function localDay(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
