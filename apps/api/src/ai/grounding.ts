export interface GroundingCheckResult {
  ok: boolean;
  reason?: string;
  unexpectedToken?: string;
}

const NUMBER_RE = /\b\d+(?:\.\d+)?\b/g;

// Common cricket terms / sentence words that may appear capitalized mid-sentence without being players
const SAFE_PROPER_WORDS = new Set([
  "I",
  "A",
  "An",
  "The",
  "And",
  "Or",
  "But",
  "In",
  "On",
  "At",
  "Of",
  "To",
  "For",
  "With",
  "From",
  "By",
  "As",
  "That",
  "This",
  "It",
  "He",
  "They",
  "His",
  "No",
  "Not",
  "Yes",
  "Wide",
  "No-ball",
  "Bye",
  "Leg",
  "Over",
  "Overs",
  "Innings",
  "Wicket",
  "Wickets",
  "Bowled",
  "Caught",
  "Stumped",
  "Run",
  "Runs",
  "Out",
  "Four",
  "Six",
  "Dot",
  "Powerplay",
  "Strike",
  "Rate",
  "Economy",
  "Target",
  "Match",
  "Boundary",
  "Single",
  "Double",
  "Triple",
  "Yorker",
  "Bouncer",
  "Spinner",
  "Pacer",
  "Keeper",
  "Maidens",
  "Maiden",
  "Partnership",
  "Required",
  "Current",
  "Best",
  "Top",
  "Total",
  "Extras",
  "Wides",
  "Byes",
  "MUM",
  "BLR",
  "LBW",
  "RR",
  "RRR",
  "SR",
  "IPL",
  "T20",
  "ICC",
]);

function normalizeNumberToken(token: string): string {
  const num = Number(token);
  if (!Number.isFinite(num)) return token;
  return String(num);
}

/**
 * Verifies every numeric value and every player/entity mention in an LLM-generated line
 * against the exact allowed grounded facts.
 * Rejects hallucinated numbers, wrong roster players, or invented capitalized names.
 */
export function verifyGroundedText(params: {
  candidate: string;
  allowedNumbers: Iterable<number | string>;
  allowedNames: Iterable<string>;
  rosterNames?: Iterable<string>;
}): GroundingCheckResult {
  const text = params.candidate.trim();
  if (!text) {
    return { ok: false, reason: "empty_text" };
  }

  const allowedNumSet = new Set<string>();
  for (const n of params.allowedNumbers) {
    const str = String(n);
    allowedNumSet.add(str);
    allowedNumSet.add(normalizeNumberToken(str));
    const parsed = Number(str);
    if (Number.isFinite(parsed)) {
      allowedNumSet.add(parsed.toFixed(1));
      allowedNumSet.add(parsed.toFixed(2));
    }
  }

  // 1. Verify EVERY numeric token in candidate
  const nums = text.match(NUMBER_RE) ?? [];
  for (const raw of nums) {
    const norm = normalizeNumberToken(raw);
    if (!allowedNumSet.has(raw) && !allowedNumSet.has(norm)) {
      return {
        ok: false,
        reason: "unexpected_number",
        unexpectedToken: raw,
      };
    }
  }

  // Build allowed name tokens (full names + individual words)
  const allowedLowerTokens = new Set<string>();
  for (const name of params.allowedNames) {
    const clean = name.trim();
    if (!clean) continue;
    allowedLowerTokens.add(clean.toLowerCase());
    for (const part of clean.split(/\s+/)) {
      if (part.length >= 2) {
        allowedLowerTokens.add(part.toLowerCase());
      }
    }
  }

  // 2. Verify NO uninvolved roster player is mentioned
  if (params.rosterNames) {
    const lowerText = text.toLowerCase();
    for (const rName of params.rosterNames) {
      const fullLower = rName.trim().toLowerCase();
      if (!fullLower || allowedLowerTokens.has(fullLower)) continue;
      if (lowerText.includes(fullLower)) {
        return {
          ok: false,
          reason: "unexpected_player",
          unexpectedToken: rName,
        };
      }
      // Also check distinctive last names (>= 4 chars)
      const parts = fullLower.split(/\s+/);
      const last = parts[parts.length - 1];
      if (last && last.length >= 4 && !allowedLowerTokens.has(last)) {
        const wordRe = new RegExp(`\\b${last.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
        if (wordRe.test(text)) {
          return {
            ok: false,
            reason: "unexpected_player",
            unexpectedToken: rName,
          };
        }
      }
    }
  }

  // 3. Verify NO unknown capitalized proper nouns (catches invented names like "Kohli", "Maxwell")
  const tokens = text.split(/(?<=[.!?])\s+/);
  for (const sentence of tokens) {
    const words = sentence.match(/[A-Z][a-zA-Z]{2,}/g) ?? [];
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      if (i === 0) continue; // sentence opener may be capitalized naturally
      if (SAFE_PROPER_WORDS.has(word)) continue;
      if (allowedLowerTokens.has(word.toLowerCase())) continue;
      return {
        ok: false,
        reason: "unexpected_entity",
        unexpectedToken: word,
      };
    }
  }

  return { ok: true };
}
