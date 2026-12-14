import type { Call } from "./types";

// Zoom participant links can contain a case-sensitive opaque invitation parameter.
export function zoomInvitation(value:string) {
  return /^https:\/\/(?:[a-z0-9-]+\.)*zoom\.us\/j\/\d{9,11}(?:\?pwd=(?:[a-zA-Z0-9._~+=-]|%[a-fA-F0-9]{2}){1,512})?$/.test(value);
}

export function publicMeeting(call:Call):string|undefined {
  const url=call.join;
  if (!url || call.cancelled || call.audience!=="public" || /[\s\x00-\x1f\x7f]/.test(url)) return;
  const parsed=URL.parse(url);
  if (!parsed || parsed.protocol!=="https:" || parsed.username || parsed.password) return;
  return url;
}
