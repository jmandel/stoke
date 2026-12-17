import { answersByLinkId, type QuestionnaireResponse } from "../forms/model";

// Older captures stored several track names in a single string. A comma
// may be part of the name. Newer forms repeat coded answers instead.
export function sessionTracks(qr: QuestionnaireResponse): { key: string; label: string }[] {
  const tracks = new Map<string, string>();
  for (const answer of answersByLinkId(qr).get("tracks") ?? []) {
    const ref = answer.valueReference;
    if (ref?.reference?.startsWith("Composition/")) {
      tracks.set(ref.reference, ref.display || ref.reference);
      continue;
    }
    const coding = answer.valueCoding;
    if (coding?.code) tracks.set(coding.code, coding.display?.trim() || coding.code);
    else
      for (const value of (answer.valueString ?? "").split(";")) {
        const label = value.trim();
        if (label) tracks.set(label, label);
      }
  }
  return [...tracks].map(([key, label]) => ({ key, label }));
}
