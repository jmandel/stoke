import { publicText } from "../public-text";

// Omit contact and joining details, including escaped URLs and split dial strings.
export function clean(value: string, limit = 4096) {
  return publicText(value ?? "")
    .replace(
      /\S*(?:@|%40|https?:|www\.|zoom\.us|webex\.com|gotomeeting\.com)\S*|\b(?:pwd|passcode|password|token|secret|api[_-]?key)\b\s*[:=]?\s*\S+|\b[A-Za-z0-9_-]{36,}\b|\b(?:\d[ .()-]*){9,}/gi,
      " "
    )
    .replace(/[\u0000-\u001f\s]+/g, " ")
    .trim()
    .slice(0, limit)
    .toWellFormed();
}
