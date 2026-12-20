// CSV cells for files that people open in a spreadsheet.

const FORMULA = /^\s*[=+\-@]/;
const NUMBER = /^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
/** Text that a spreadsheet could run as a formula, made plain with an apostrophe. Numbers such as -5 stay as they are. */
export const plainText = (s: string) => (FORMULA.test(s) && !NUMBER.test(s) ? "'" + s : s);

export function csvCell(input: unknown): string {
  const s = plainText(String(input ?? ""));
  return /[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}

export const toCsvRows = (rows: unknown[][]) => rows.map((r) => r.map(csvCell).join(",")).join("\r\n");

/** The same for CSV another program wrote: quoted or bare cells, separated by commas. Other cells keep their exact text. */
export const plainCsv = (csv: string) =>
  csv.replace(/(^|,|\r?\n)(?:"([^"]*(?:""[^"]*)*)"|([^",\r\n]+))/g, (cell, before, quoted, bare) => {
    const s = quoted === undefined ? bare : quoted.replaceAll('""', '"');
    return plainText(s) === s ? cell : before + csvCell(s);
  });
