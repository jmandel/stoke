// Deterministic ASCII Metaphone encoder for FHIR R4 phonetic string search
// (Patient, Person, Practitioner, RelatedPerson, Organization, InsurancePlan).
// Pure TypeScript with zero PostgreSQL extension dependencies so index values
// and query predicates always fold identically.

const COMBINING_MARKS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]+/g;
const APOSTROPHES = /['‘’ʼ＇]/g;
const VOWELS = new Set(["A", "E", "I", "O", "U"]);

function isVowel(ch: string | undefined): boolean {
  return ch !== undefined && VOWELS.has(ch);
}

/**
 * Compute the classic Lawrence Philips Metaphone code for a single uppercase
 * ASCII alphabetic word.
 */
export function metaphoneWord(rawWord: string): string {
  const letters = rawWord.replace(/[^A-Za-z]/g, "").toUpperCase();
  if (!letters) return "";
  // Collapse consecutive duplicate letters except CC.
  let word = letters[0];
  for (let i = 1; i < letters.length; i++) {
    if (letters[i] !== letters[i - 1] || letters[i] === "C") {
      word += letters[i];
    }
  }
  if (word.length === 1) return word;

  let i = 0;
  let out = "";
  const len = word.length;
  const start2 = word.slice(0, 2);

  if (start2 === "KN" || start2 === "GN" || start2 === "PN" || start2 === "AE" || start2 === "WR") {
    i = 1;
  } else if (start2 === "WH") {
    out += "W";
    i = 2;
  } else if (word[0] === "X") {
    out += "S";
    i = 1;
  }

  while (i < len) {
    const ch = word[i];
    const prev = i > 0 ? word[i - 1] : undefined;
    const next = i + 1 < len ? word[i + 1] : undefined;
    const next2 = i + 2 < len ? word[i + 2] : undefined;

    if (isVowel(ch)) {
      if (i === 0) out += ch;
      i++;
      continue;
    }

    switch (ch) {
      case "B":
        if (!(i === len - 1 && prev === "M")) out += "B";
        break;
      case "C":
        if (prev === "S" && (next === "I" || next === "E" || next === "Y")) {
          // Silent C in SCI, SCE, SCY
        } else if (next === "I" && next2 === "A") {
          out += "X";
        } else if (next === "I" || next === "E" || next === "Y") {
          out += "S";
        } else if (next === "H") {
          if (i === 0 && !isVowel(next2)) out += "K";
          else if (prev === "S") out += "K";
          else out += "X";
          i++;
        } else if (next === "K") {
          // CK -> single K handled by K or here
          out += "K";
          i++;
        } else {
          out += "K";
        }
        break;
      case "D":
        if (next === "G" && (next2 === "E" || next2 === "I" || next2 === "Y")) {
          out += "J";
          i++;
        } else {
          out += "T";
        }
        break;
      case "F":
        out += "F";
        break;
      case "G": {
        const silentGh = next === "H" && i + 2 < len && !isVowel(next2);
        const silentGn =
          next === "N" &&
          (i + 2 === len || (word.slice(i + 1, i + 5) === "NED" && i + 5 === len));
        if (silentGh || silentGn) {
          // silent G
        } else if (prev === "D" && (next === "E" || next === "I" || next === "Y")) {
          // already handled by D -> J
        } else if ((next === "I" || next === "E" || next === "Y") && prev !== "G") {
          out += "J";
        } else {
          out += "K";
        }
        if (next === "H" && !isVowel(next2)) i++;
        break;
      }
      case "H":
        if (
          isVowel(next) &&
          prev !== "C" &&
          prev !== "S" &&
          prev !== "P" &&
          prev !== "T" &&
          prev !== "G" &&
          !(isVowel(prev) && !isVowel(next))
        ) {
          out += "H";
        }
        break;
      case "J":
        out += "J";
        break;
      case "K":
        if (prev !== "C") out += "K";
        break;
      case "L":
        out += "L";
        break;
      case "M":
        out += "M";
        break;
      case "N":
        out += "N";
        break;
      case "P":
        if (next === "H") {
          out += "F";
          i++;
        } else {
          out += "P";
        }
        break;
      case "Q":
        out += "K";
        break;
      case "R":
        out += "R";
        break;
      case "S":
        if (next === "H") {
          out += "X";
          i++;
        } else if (next === "I" && (next2 === "O" || next2 === "A")) {
          out += "X";
        } else {
          out += "S";
        }
        break;
      case "T":
        if (next === "I" && (next2 === "A" || next2 === "O")) {
          out += "X";
        } else if (next === "H") {
          out += "0";
          i++;
        } else if (next === "C" && next2 === "H") {
          // silent T in TCH
        } else {
          out += "T";
        }
        break;
      case "V":
        out += "F";
        break;
      case "W":
        if (isVowel(next)) out += "W";
        break;
      case "X":
        out += "KS";
        break;
      case "Y":
        if (isVowel(next)) out += "Y";
        break;
      case "Z":
        out += "S";
        break;
    }
    i++;
  }
  return out;
}

/**
 * Normalize Unicode diacritics & apostrophes and return deduplicated Metaphone
 * codes for every alphabetic word in `text`.
 */
export function phoneticTokens(text: string): string[] {
  const folded = text
    .normalize("NFD")
    .replace(COMBINING_MARKS, "")
    .replace(APOSTROPHES, "");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of folded.split(/[^A-Za-z]+/)) {
    if (!part) continue;
    const code = metaphoneWord(part);
    if (code && !seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}
