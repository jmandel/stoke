// Apply at the import boundary so the narrative, stored fields and version
// history agree. Applies only to new builds of the public demonstration.
export function publicText(text: string): string {
  if (/%40|@/.test(text)) text = text.replace(/(\/display\/~|\/secure\/ViewProfile\.jspa\?name=)[^\s<>&"'()\[\]\\/]*(?:%40|@)[^\s<>&"'()\[\]\\/]+/gi, "$1REDACTED");
  if (!/pwd|pass(?:word|code)|client[_-]?secret|api[_-]?key/i.test(text))
    return text;
  return text
    .replace(
      /((?:[?&]|&amp;|%3[fF]|%26)(?:pwd|password|passcode|client[_-]?secret|api[_-]?key)(?:=|%3[dD]))[^\s<>&"'()\[\]\\]+/gi,
      "$1REDACTED"
    )
    .replace(
      /(\b(?:password|passcode|client[_-]?secret|api[_-]?key|pwd)\b(?:\s|[*_`]|&nbsp;|<\/?(?:strong|span|b|em)>)*[:=](?:\s|[*_`]|&nbsp;|<\/?(?:strong|span|b|em)>)*)(?!https?:\/\/)[^\s<>&"'()\[\]\\]+/gi,
      "$1REDACTED"
    );
}
export const publicReplacer =
  process.env.STOKE_SPACES === "public"
    ? (_key: string, value: unknown) =>
        typeof value === "string" ? publicText(value) : value
    : undefined;
