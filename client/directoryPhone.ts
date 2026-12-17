// HL7 supplies an optional country label, a calling code, then a local
// number. Some local numbers are already complete international numbers.
export function directoryPhone(raw: string) {
  const text = raw.trim().replace(/^[A-Z]{3}\s+(?=\+)/, "");
  const ext = text.match(/\s*(?:ext\.?|x)\s*(\d+)$/i);
  const value = text.slice(0, ext?.index).replace(/^\+\d{1,3}\s+(?=\+)/, "");
  if (!/^\+[\d\s().?-]+$/.test(value)) return { label: text };
  const number = value
    .replace(/[^+0-9]/g, "")
    .replace(/^\+11(?=\d{10}$)/, "+1");
  if (
    !/^\+[1-9]\d{6,14}$/.test(number) ||
    (number.startsWith("+1") && number.length !== 12)
  )
    return { label: value };
  const code = value.match(/^\+(\d{1,3})\s/)?.[1];
  const formatted = number.startsWith("+1")
    ? number.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "+1 $1 $2 $3")
    : code
    ? "+" + code + " " + number.slice(code.length + 1)
    : number;
  return {
    label: formatted + (ext ? " ext. " + ext[1] : ""),
    href: "tel:" + number + (ext ? ";ext=" + ext[1] : ""),
  };
}
