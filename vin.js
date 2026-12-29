// Pure VIN helpers: no DOM or network, so they can be tested in Node.

const VIN_CHARS = /^[A-HJ-NPR-Z0-9]{17}$/; // VINs never contain I, O or Q

const TRANSLITERATION = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
  J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
};
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

export function normalizeVin(input) {
  return String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function isValidVinFormat(vin) {
  return VIN_CHARS.test(vin);
}

// North American check digit (position 9). Many non-US cars don't follow it.
export function checkDigitMatches(vin) {
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const c = vin[i];
    const value = /\d/.test(c) ? Number(c) : TRANSLITERATION[c];
    sum += value * WEIGHTS[i];
  }
  const remainder = sum % 11;
  const expected = remainder === 10 ? "X" : String(remainder);
  return vin[8] === expected;
}

// Pull a VIN out of noisy OCR text. Only whole words count, so a 17-character
// window cut from random noise is never taken as a VIN. Common OCR slips are
// fixed first: I -> 1 and O/Q -> 0, since those letters never appear in a VIN.
// Returns a VIN only when its check digit matches; use extractVinCandidates
// to see well-formed words that fail the check digit (non-US cars often do).
export function extractVin(text) {
  return extractVinCandidates(text).find(checkDigitMatches) || null;
}

export function extractVinCandidates(text) {
  const tokens = String(text || "").toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  const out = [];
  for (let t of tokens) {
    if (t.startsWith("VIN") && t.length === 20) t = t.slice(3);
    t = t.replace(/I/g, "1").replace(/[OQ]/g, "0");
    if (isValidVinFormat(t)) out.push(t);
  }
  return out;
}
