/**
 * Client-side 12-tag + 500-char Bulbul v4 Pro script linter (pure TypeScript).
 * Mirrors backend/app/services/bulbul.py (`lint_bulbul_script` & `_sanitize_bulbul_text`).
 */

import {
  BULBUL_EMOTION_TAG_NAMES,
  BULBUL_MAX_CHARS,
  BULBUL_SOUND_TAG_NAMES,
  type TagLintIssue,
  type TagLintResult,
} from './types';

const EMOTION_SET: ReadonlySet<string> = new Set(BULBUL_EMOTION_TAG_NAMES);
const SOUND_SET: ReadonlySet<string> = new Set(BULBUL_SOUND_TAG_NAMES);
const SOUND_LOWER_MAP: Readonly<Record<string, string>> = Object.fromEntries(
  BULBUL_SOUND_TAG_NAMES.map((tag) => [tag.toLowerCase(), tag]),
);

const ANGLE_TAG_RE = /<(\/?)([A-Za-z0-9_:-]+)(\s+[^>]*)?>/g;
const BRACKET_TAG_RE = /\[([^\]]+)\]/g;
const STAGE_DIR_RE =
  /\((?:whisper(?:ing|s)?|sigh(?:ing|s)?|laugh(?:ing|s)?|cry(?:ing|s)?|cough(?:ing|s)?|shout(?:ing|s)?|angry|angrily|sad|sadly|happy|softly|sarcastically|gasp(?:ing|s)?|chuckle(?:s|ing)?|pause)\)/gi;
const MARKDOWN_ANY_RE = /(\*\*|__|`)/;
const ELLIPSIS_RE = /\.{2,}|…/g;
const REPEATED_ELLIPSIS_RE = /(?:\.{2,}|…)(?:\s*(?:\.{2,}|…))+|\.{4,}/g;
const SENTENCE_SPLIT_RE = /[.!?।。\n]+/;
const SPOKEN_WORD_RE = /[\p{L}\p{N}_]/u;

export function collapseRepeatedEllipses(text: string): string {
  return text.replace(REPEATED_ELLIPSIS_RE, '...');
}

export function sanitizeBulbulText(text: string, maxChars: number = BULBUL_MAX_CHARS): string {
  let cleaned = text.replace(
    ANGLE_TAG_RE,
    (_full, slash: string, rawName: string, attrs: string | undefined) => {
      const isClosing = Boolean(slash);
      const name = rawName.toLowerCase();
      const trimmedAttrs = (attrs ?? '').trim();
      if (!trimmedAttrs && EMOTION_SET.has(name)) {
        return isClosing ? `</${name}>` : `<${name}>`;
      }
      return '';
    },
  );

  cleaned = cleaned.replace(BRACKET_TAG_RE, (_full, rawInner: string) => {
    const inner = rawInner.trim();
    if (inner.startsWith('/')) {
      return '';
    }
    const canonical = SOUND_LOWER_MAP[inner.toLowerCase()];
    return canonical ? `[${canonical}]` : '';
  });

  cleaned = collapseRepeatedEllipses(
    cleaned
      .replace(STAGE_DIR_RE, '')
      .replace(new RegExp(MARKDOWN_ANY_RE.source, 'g'), ''),
  )
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  if (cleaned.length <= maxChars) {
    return cleaned;
  }

  let truncated = cleaned.slice(0, maxChars).trimEnd();
  const lastSpace = truncated.lastIndexOf(' ');
  if (lastSpace > Math.floor(maxChars / 2)) {
    truncated = truncated.slice(0, lastSpace).trimEnd();
  }
  truncated = truncated.replace(/[<[][^>\]]*$/, '').trimEnd();
  return truncated;
}

export function stripBulbulTags(text: string): string {
  return collapseRepeatedEllipses(
    text
      .replace(ANGLE_TAG_RE, ' ')
      .replace(BRACKET_TAG_RE, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

export function lintBulbulScript(
  text: string,
  maxChars: number = BULBUL_MAX_CHARS,
): TagLintResult {
  const issues: TagLintIssue[] = [];
  const emotionTagsFound: string[] = [];
  const soundTagsFound: string[] = [];
  const openEmotions: string[] = [];

  const charCount = text.length;
  if (charCount === 0 || !text.trim()) {
    issues.push({
      severity: 'error',
      code: 'empty_text',
      message: 'Script text is empty.',
    });
  } else if (charCount > maxChars) {
    issues.push({
      severity: 'error',
      code: 'text_too_long',
      message: `Script is ${charCount} characters, exceeding the ${maxChars}-character bulbul:v4-pro limit (tags included).`,
    });
  }

  // 1. Inspect <...> angle-bracket tags
  for (const match of text.matchAll(ANGLE_TAG_RE)) {
    const fullToken = match[0];
    const isClosing = Boolean(match[1]);
    const name = match[2];
    const attrs = (match[3] ?? '').trim();
    const lowerName = name.toLowerCase();

    if (attrs) {
      issues.push({
        severity: 'error',
        code: 'unsupported_markup',
        message: `Tag '${fullToken}' has attributes (SSML/HTML); use only the 12 official Bulbul tags.`,
        token: fullToken,
      });
      continue;
    }

    if (EMOTION_SET.has(lowerName)) {
      if (name !== lowerName) {
        const expected = isClosing ? `</${lowerName}>` : `<${lowerName}>`;
        issues.push({
          severity: 'error',
          code: 'tag_case_mismatch',
          message: `Emotion tag '${fullToken}' must be lowercase ('${expected}').`,
          token: fullToken,
        });
      } else if (isClosing) {
        const openIdx = openEmotions.indexOf(lowerName);
        if (openIdx !== -1) {
          openEmotions.splice(openIdx, 1);
        } else {
          issues.push({
            severity: 'warning',
            code: 'unmatched_closing_tag',
            message: `Closing tag '${fullToken}' has no matching opening '<${lowerName}>' tag.`,
            token: fullToken,
          });
        }
      } else {
        emotionTagsFound.push(fullToken);
        openEmotions.push(lowerName);
      }
    } else {
      issues.push({
        severity: 'error',
        code: 'unsupported_emotion_tag',
        message: `Tag '${fullToken}' is not one of the 8 supported emotion tags and may be read aloud or cause warnings.`,
        token: fullToken,
      });
    }
  }

  // 2. Inspect [...] square-bracket tags
  for (const match of text.matchAll(BRACKET_TAG_RE)) {
    const fullToken = match[0];
    const inner = match[1].trim();

    if (inner.startsWith('/')) {
      issues.push({
        severity: 'error',
        code: 'closed_sound_tag',
        message: `Sound tag '${fullToken}' must never be closed; closed sound tags are read aloud as words.`,
        token: fullToken,
      });
    } else if (SOUND_SET.has(inner)) {
      soundTagsFound.push(fullToken);
    } else if (SOUND_LOWER_MAP[inner.toLowerCase()]) {
      const canonical = SOUND_LOWER_MAP[inner.toLowerCase()];
      issues.push({
        severity: 'error',
        code: 'tag_case_mismatch',
        message: `Sound tag '${fullToken}' must be uppercase ('[${canonical}]').`,
        token: fullToken,
      });
    } else {
      issues.push({
        severity: 'error',
        code: 'unsupported_sound_tag',
        message: `Sound tag '${fullToken}' is unsupported and will be read aloud. Allowed: [LAUGH], [CRY], [SIGH], [COUGH].`,
        token: fullToken,
      });
    }
  }

  // 3. Parenthetical stage directions & Markdown warnings
  for (const match of text.matchAll(STAGE_DIR_RE)) {
    issues.push({
      severity: 'warning',
      code: 'stage_direction_markup',
      message: `Parenthetical '${match[0]}' will be spoken aloud; use one of the 12 official tags instead.`,
      token: match[0],
    });
  }

  if (MARKDOWN_ANY_RE.test(text)) {
    issues.push({
      severity: 'warning',
      code: 'markdown_markup',
      message: 'Markdown formatting characters (**, __, `) should not be sent to Bulbul.',
    });
  }

  // 4. Per-sentence density check (ellipsis-safe)
  const textForSentences = text.replace(ELLIPSIS_RE, ' ');
  for (const sentence of textForSentences.split(SENTENCE_SPLIT_RE)) {
    if (!sentence.trim()) {
      continue;
    }
    let sentEmotionCount = 0;
    for (const m of sentence.matchAll(ANGLE_TAG_RE)) {
      if (!m[1] && !(m[3] ?? '').trim() && EMOTION_SET.has(m[2])) {
        sentEmotionCount += 1;
      }
    }
    let sentSoundCount = 0;
    for (const m of sentence.matchAll(BRACKET_TAG_RE)) {
      if (SOUND_SET.has(m[1].trim())) {
        sentSoundCount += 1;
      }
    }
    if (sentEmotionCount > 1) {
      issues.push({
        severity: 'warning',
        code: 'too_many_emotions_per_sentence',
        message: 'Use at most one emotion tag per sentence for reliable delivery.',
      });
    }
    if (sentSoundCount > 2) {
      issues.push({
        severity: 'warning',
        code: 'too_many_sounds_per_sentence',
        message: 'Use at most two sound tags per sentence.',
      });
    }
  }

  // 5. <whisper> multi-sentence fade warning (ellipsis-safe)
  const whisperIdx = text.indexOf('<whisper>');
  if (whisperIdx !== -1) {
    const afterWhisper = text.slice(whisperIdx + '<whisper>'.length);
    const closeIdx = afterWhisper.indexOf('</whisper>');
    const whisperSpan = closeIdx !== -1 ? afterWhisper.slice(0, closeIdx) : afterWhisper;
    const cleanedSpan = whisperSpan
      .replace(BRACKET_TAG_RE, '')
      .replace(ANGLE_TAG_RE, '')
      .replace(ELLIPSIS_RE, ' ');
    const whisperSentences = cleanedSpan
      .split(SENTENCE_SPLIT_RE)
      .map((s) => s.trim())
      .filter(Boolean);
    if (whisperSentences.length > 1) {
      issues.push({
        severity: 'warning',
        code: 'whisper_fade_risk',
        message:
          '<whisper> fades across multiple sentences; send one sentence per request for strongest whisper clarity.',
        token: '<whisper>',
      });
    }
  }

  // 6. Verify spoken words remain after stripping tags (tag-only text causes 400)
  const withoutTags = text.replace(ANGLE_TAG_RE, '').replace(BRACKET_TAG_RE, '');
  const spokenTextPresent = SPOKEN_WORD_RE.test(withoutTags);
  if (charCount > 0 && !spokenTextPresent) {
    issues.push({
      severity: 'error',
      code: 'no_spoken_text',
      message: 'Script contains only tags/punctuation with no spoken words.',
    });
  }

  const sanitizedText = sanitizeBulbulText(text, maxChars);
  const valid = !issues.some((issue) => issue.severity === 'error');

  return {
    valid,
    char_count: charCount,
    max_chars: maxChars,
    spoken_text_present: spokenTextPresent,
    emotion_tags_found: emotionTagsFound,
    sound_tags_found: soundTagsFound,
    issues,
    sanitized_text: sanitizedText,
  };
}
