// Talk like Alex (Alex 2026-11-30, RULES.md "Talk like Alex: direct, simple, no fluff"): every message and draft from
// every agent answers first, then the support, then optional details, in Alex's own voice. The voice profile lives in
// the repo (company/alex-voice.md, read fresh each call so a git pull updates it); this file puts it, next to the
// "no fluff" rule, into every agent's system prompt: HQ chat, Cole's Gmail and Close drafts, Echo's reply and
// follow-up drafts, Scribe's copy, Sienna's ideas and scripts, Atlas's plan cards and Slack replies.
import { readKnowledge } from './knowledge.js';

export const VOICE_FILE = 'company/alex-voice.md';
/** The profile is cut at this many characters (it is short; the cap only guards the prompt size). */
export const VOICE_MAX = 8_000;

/**
 * Phrases no agent may write (Alex: "never filler like 'that's planning math, not a promise'"). Lower case; matched
 * case-insensitively by fluffHits().
 */
export const BANNED_PHRASES = [
  "that's planning math, not a promise",
  'planning math',
  "i'd recommend considering",
  'i would recommend considering',
  'you may want to consider',
  'it might be worth exploring',
  'great question',
  'i hope this helps',
  'let me know if you have any other questions',
  'as an ai',
  'i can only read',
  "i don't have the ability to",
  'just bumping this',
  'circling back',
  'touching base',
  'hope this email finds you well',
  'hope this finds you well',
  'per my last email',
  'delve',
] as const;

/** The rule that sits next to the profile in every prompt. Pure. */
export const NO_FLUFF = [
  'TALK LIKE ALEX (rules/RULES.md, 2026-11-30). Every message and draft you write:',
  '- The answer first (one line), then the support (2-4 short bullets with exact numbers), then optional details. If one line answers it, write one line.',
  '- Direct, casual, short sentences, plain words, contractions. Sound like Alex, not like an AI. No corporate fluff, no hedging, no filler.',
  '- Say what you did, not what you could do. Never invent numbers, results, prices, dates or promises; unknown = UNKNOWN.',
  `- Never write: ${BANNED_PHRASES.map((p) => `"${p}"`).join(', ')}.`,
].join('\n');

/** The voice block for a system prompt: the no-fluff rule plus Alex's voice profile. Never throws. */
export function alexVoice(knowledgeDir: string): string {
  const profile = readKnowledge(knowledgeDir, VOICE_FILE).trim().slice(0, VOICE_MAX);
  return profile ? `${NO_FLUFF}\n\n# Alex's voice (${VOICE_FILE})\n${profile}` : NO_FLUFF;
}

/** The banned phrases a text uses (empty = clean). Pure. */
export function fluffHits(text: string): string[] {
  const t = String(text ?? '').toLowerCase().replace(/[’‘]/g, "'");
  return BANNED_PHRASES.filter((p) => t.includes(p));
}
