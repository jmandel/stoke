// Compact local deadlines for participants. Keep the precise cutoff
// accessible on touch screens in the expanded schedule.
const options: Intl.DateTimeFormatOptions = {
  year: "numeric", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", timeZoneName: "short",
};
const brief = new Intl.DateTimeFormat(undefined, options);
const precise = new Intl.DateTimeFormat(undefined, { ...options, second: "2-digit" });

export function BallotTime({ value, exact }: { value: string; exact?: boolean }) {
  const date = new Date(value);
  return <time dateTime={value} title={precise.format(date)}>{(exact ? precise : brief).format(date)}</time>;
}
