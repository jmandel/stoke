export function officialHome<T extends { id: string; homeUnit?: string }>(spaces: T[], unit?: string) {
  const matches = unit && spaces.filter(s => s.homeUnit === unit);
  return matches && matches.length === 1 ? matches[0] : undefined;
}
