/**
 * Where to go after signing in (/auth/github?return=…): a path on this site, else "/".
 * To a browser `//host` and `/\host` are other sites, so a path may not start with either,
 * and it may not hold a backslash or whitespace anywhere.
 */
export function localPath(ret: string | undefined | null): string {
  return ret && /^\/(?![/\\])[^\s\\\x00-\x1f\x7f]*$/.test(ret) ? ret : "/";
}
