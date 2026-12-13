// Normalize a box at the start of a cell or list item. Leave symbols in prose alone.
export function importCheckbox(text: string) {
  return text.replace(/(^|<br>)([ \t]*)([☑☐]|\\\[[xX ]\\\])(?=\s|<br>|$)/g,
    (_, start, pad, box) => start + pad + (box === "☐" || box.includes(" ") ? "[ ]" : "[x]"));
}
