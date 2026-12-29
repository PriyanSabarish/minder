/**
 * Verified Bulbul v4 Pro voice packs (pure TypeScript — zero DOM/CSS imports).
 * Every speaker ID is verified against BULBUL_PRO_SPEAKERS in types.ts / backend/app/schemas.py.
 */

import {
  addLocalDays,
  buildLocalIso,
  formatUtcMsAsLocalIso,
  utcMsToLocalParts,
} from './timeMapping';
import type {
  BulbulLanguageCode,
  BulbulProSpeaker,
  CarouselState,
  GreetingScenario,
  RoastLevelName,
  TaskCreate,
  ToneMode,
  VoicePackId,
  VoiceSettings,
} from './types';

export interface ScriptVariant {
  /** Plain display headline for the UI card (no Bulbul tags). */
  ui: string;
  /** Native-script Bulbul v4 Pro script (recommended by Sarvam docs). */
  tts: string;
  /** Optional Romanized fallback for A/B script pronunciation testing. */
  roman?: string;
}

export interface VoicePackDefinition {
  id: VoicePackId;
  name: string;
  languageCode: BulbulLanguageCode;
  languageTag: string;
  description: string;
  primarySpeaker: BulbulProSpeaker;
  gentleSpeaker: BulbulProSpeaker;
  whisperSpeaker: BulbulProSpeaker;
  defaultPace: number;
  defaultLoudness: number;
  greeting: (lateNight: boolean) => ScriptVariant;
  calmPreview: (title: string, timeLabel?: string | null) => ScriptVariant;
  sarcasticNudge: (title: string) => ScriptVariant;
  roastPreview: (title: string, level: RoastLevelName) => ScriptVariant;
  carouselReply: (state: Exclude<CarouselState, 'ask' | 'why' | 'muted'>) => ScriptVariant;
}

export const VOICE_PACKS: Record<VoicePackId, VoicePackDefinition> = {
  deadpan_en: {
    id: 'deadpan_en',
    name: 'Deadpan English',
    languageCode: 'en-IN',
    languageTag: 'en-IN',
    description:
      'Dry flatmate, fed-up app, and absurd-logic banter with <confused>, <angry>, [SIGH], and [LAUGH]; zero jokes in Gentle mode.',
    primarySpeaker: 'dev_en_recovery',
    gentleSpeaker: 'simran_en_therapist',
    whisperSpeaker: 'neha_en_latenight',
    defaultPace: 1.0,
    defaultLoudness: 1.0,
    greeting: (lateNight) =>
      lateNight
        ? {
            ui: '11:47 pm. Still up.',
            tts: '<whisper>Eleven forty-seven pm... still scrolling, and your list is still waiting on you.',
          }
        : {
            ui: 'Three snoozes already. Overtime.',
            tts: '<confused>Three snoozes already... [LAUGH] Even my snooze button is asking for overtime.',
          },
    calmPreview: (title, timeLabel) => {
      const line = timeLabel
        ? `${title} is up at ${timeLabel}. Quick nudge, zero drama.`
        : `${title} is on the board. Quick nudge, zero drama.`;
      return { ui: line, tts: line };
    },
    sarcasticNudge: (title) => ({
      ui: `${title} snoozed twice. Your loyalty to ignoring it is almost impressive.`,
      tts: `<confused>${title} snoozed twice... [LAUGH] Honestly, your loyalty to ignoring it is kind of impressive.`,
    }),
    roastPreview: (title, level) => {
      if (level === 'gentle') {
        return {
          ui: `Leave ${title} for now. Rest up, it can wait till you are ready.`,
          tts: `Hey, leave ${title} for now. Rest up, it can wait till tomorrow.`,
        };
      }
      if (level === 'brutal') {
        return {
          ui: `${title}, three snoozes! Even my snooze button applied for overtime.`,
          tts: `<angry>Three snoozes on ${title}! [SIGH]</angry> Even my snooze button just applied for overtime pay.`,
        };
      }
      return {
        ui: `${title}, three snoozes. One more delay and it starts charging rent.`,
        tts: `<confused>Three snoozes on ${title}... [SIGH] One more delay and this reminder starts charging you rent.`,
      };
    },
    carouselReply: (state) => {
      switch (state) {
        case 'later':
          return {
            ui: 'Later. You already used that one. One hour, then I am back.',
            tts: "<confused>Later... [LAUGH] you already used that excuse twice. Fine, one hour, then I'm back.",
          };
        case 'much':
          return {
            ui: 'Fair. Looks huge from far away. Let us shrink it.',
            tts: "[SIGH] Fair enough. It looks huge from far away. Let's shrink it to one sixty-second step.",
          };
        case 'busy':
          return {
            ui: 'Fair, no roast. Drop a time when the chaos clears.',
            tts: 'Got it, no roast. Tell me when the chaos actually clears.',
          };
        case 'gentle':
          return {
            ui: "That's okay. Rest tonight—it can wait.",
            tts: "Hey, that's okay. Rest tonight, nothing on this list matters more than you.",
          };
      }
    },
  },

  hinglish_drama: {
    id: 'hinglish_drama',
    name: 'Dramatic Hinglish',
    languageCode: 'hi-IN',
    languageTag: 'hi-IN',
    description:
      'Casual hostel-friend Hinglish (flatmate, fed-up app, absurd logic) in Devanagari + English (toggle Romanized to A/B test).',
    primarySpeaker: 'ritu_hi_social_lively',
    gentleSpeaker: 'ratan_hi_latenight_warm',
    whisperSpeaker: 'simran_hi_latenight',
    defaultPace: 1.0,
    defaultLoudness: 1.0,
    greeting: (lateNight) =>
      lateNight
        ? {
            ui: '11:47 pm. Abhi tak jaage ho.',
            tts: '<whisper>रात के ग्यारह सैंतालीस हो गए... अभी तक जागे हो और list अब भी wait कर रही है।',
            roman:
              '<whisper>Raat ke gyarah saintalis ho gaye... abhi tak jaage ho aur list ab bhi wait kar rahi hai.',
          }
        : {
            ui: 'Teen snooze ho gaye. Battery down ho rahi hai.',
            tts: '<confused>तीन snooze हो गए... [LAUGH] भाई, तुम्हारे excuses से पहले मेरी battery खत्म हो जाएगी।',
            roman:
              '<confused>Teen snooze ho gaye... [LAUGH] Bhai, tumhare excuses se pehle meri battery khatam ho jayegi.',
          },
    calmPreview: (title, timeLabel) => ({
      ui: timeLabel
        ? `${title} ${timeLabel} pe hai. Bas nipta do, koi drama nahi.`
        : `${title} list pe hai. Bas nipta do, koi drama nahi.`,
      tts: timeLabel
        ? `${title} ${timeLabel} पे है। बस निपटा दो, कोई drama नहीं।`
        : `${title} list पे है। बस निपटा दो, कोई drama नहीं।`,
      roman: timeLabel
        ? `${title} ${timeLabel} pe hai. Bas nipta do, koi drama nahi.`
        : `${title} list pe hai. Bas nipta do, koi drama nahi.`,
    }),
    sarcasticNudge: (title) => ({
      ui: `${title} phir snooze? Bhai, itni loyalty toh dosti mein bhi nahi dikhai.`,
      tts: `<confused>${title} फिर snooze? [LAUGH] भाई, इतनी loyalty तो दोस्ती में भी नहीं दिखाई।`,
      roman: `<confused>${title} phir snooze? [LAUGH] Bhai, itni loyalty toh dosti mein bhi nahi dikhai.`,
    }),
    roastPreview: (title, level) => {
      if (level === 'gentle') {
        return {
          ui: `Aaj ${title} rehne do. Aaram karo, kal dekh lenge.`,
          tts: `अरे, आज ${title} रहने दो। आराम करो, कल देख लेंगे।`,
          roman: `Arey, aaj ${title} rehne do. Aaram karo, kal dekh lenge.`,
        };
      }
      if (level === 'brutal') {
        return {
          ui: `${title} pe teen snooze! Mera snooze button bhi overtime maang raha hai.`,
          tts: `<angry>${title} पे तीन snooze! [SIGH]</angry> मेरा snooze button भी अब overtime माँग रहा है, बस अब निपटा दो।`,
          roman: `<angry>${title} pe teen snooze! [SIGH]</angry> Mera snooze button bhi ab overtime maang raha hai, bas ab nipta do.`,
        };
      }
      return {
        ui: `${title}, teen snooze. Ek din aur ruke toh ye rent maangega.`,
        tts: `<confused>${title} पे तीन snooze... [LAUGH] एक दिन और रुके तो ये reminder तुमसे rent माँगेगा।`,
        roman: `<confused>${title} pe teen snooze... [LAUGH] Ek din aur ruke toh ye reminder tumse rent maangega.`,
      };
    },
    carouselReply: (state) => {
      switch (state) {
        case 'later':
          return {
            ui: 'Baad mein. Kal bhi yahi bola tha. Ek ghante mein phir milte hain.',
            tts: '<confused>बाद में... [LAUGH] कल भी यही बोला था। ठीक है, एक घंटे में फिर मिलते हैं।',
            roman:
              '<confused>Baad mein... [LAUGH] Kal bhi yahi bola tha. Theek hai, ek ghante mein phir milte hain.',
          };
        case 'much':
          return {
            ui: 'Fair hai, bada lag raha hai. Chalo ek chhota step lete hain.',
            tts: '[SIGH] Fair है, दूर से बड़ा लग रहा है। चलो बस एक साठ second का step लेते हैं।',
            roman:
              '[SIGH] Fair hai, door se bada lag raha hai. Chalo bas ek saath second ka step lete hain.',
          };
        case 'busy':
          return {
            ui: 'Samajh gaya, no roast. Kab free ho batao?',
            tts: 'समझ गया, no roast। कब free हो बताओ?',
            roman: 'Samajh gaya, no roast. Kab free ho batao?',
          };
        case 'gentle':
          return {
            ui: 'Koi baat nahi. Aaj aaram karo, kal dekh lenge.',
            tts: 'कोई बात नहीं। आज आराम करो, कल देख लेंगे।',
            roman: 'Koi baat nahi. Aaj aaram karo, kal dekh lenge.',
          };
      }
    },
  },

  tanglish_banter: {
    id: 'tanglish_banter',
    name: 'Tanglish Banter',
    languageCode: 'ta-IN',
    languageTag: 'ta-IN',
    description:
      'Relaxed Chennai Pechu Tamil voice for Bulbul (Gokul narration · 1.20× pace · 1.70 loudness) with Romanized Tanglish on screen.',
    primarySpeaker: 'gokul_ta_narration',
    gentleSpeaker: 'gokul_ta_narration',
    whisperSpeaker: 'gokul_ta_narration',
    defaultPace: 1.2,
    defaultLoudness: 1.7,
    greeting: (lateNight) =>
      lateNight
        ? {
            ui: '11:47 pm. Innum thoongalaya?',
            tts: '<whisper>ராத்திரி பதினொன்னு நாப்பத்தேழு ஆச்சு... இன்னும் scroll பண்ணிட்டே இருக்கியா, list wait பண்ணுது.',
          }
        : {
            ui: 'Moonu snooze aachu. En battery vera down aagudhu.',
            tts: '<confused>மூணு snooze ஆச்சு... [LAUGH] உன்ன remind பண்ணி என் battery வேற already down ஆகுது பாரு.',
          },
    calmPreview: (title, timeLabel) => ({
      ui: timeLabel
        ? `${title} ${timeLabel} ku irukku. Marakkaama ippo mudichittu vaa.`
        : `${title} list la irukku. Marakkaama mudichittu vaa.`,
      tts: timeLabel
        ? `${title} ${timeLabel} கு இருக்கு. மறக்காம இப்போ முடிச்சுட்டு வா.`
        : `${title} list ல இருக்கு. மறக்காம முடிச்சுட்டு வா.`,
    }),
    sarcasticNudge: (title) => ({
      ui: `${title} marubadi snooze aa? Apparam network illa nu pazhaya uruttu podaadha.`,
      tts: `<confused>${title} மறுபடி snooze ஆ? [LAUGH] அப்புறம் network இல்ல ன்னு அதே பழைய உருட்டு போடாத.`,
    }),
    roastPreview: (title, level) => {
      if (level === 'gentle') {
        return {
          ui: `Innaiku ${title} vidu. Chill panni rest edu, naalaiku paathukalam.`,
          tts: `இன்னைக்கு ${title} விடு. Chill பண்ணி rest எடு, நாளைக்கு பாத்துக்கலாம்.`,
        };
      }
      if (level === 'brutal') {
        return {
          ui: `${title}... moonu vaati snooze aachu! En snooze button kooda overtime kekudhu paaru.`,
          tts: `<angry>${title}... மூணு வாட்டி snooze ஆச்சு! [SIGH]</angry> என் snooze button கூட overtime கேக்குது பாரு, இப்போ போய் முடி.`,
        };
      }
      return {
        ui: `${title}, moonu snooze aachu. Ivlo late aa vachirundhaa rent kudukkanum paaru.`,
        tts: `<confused>${title}, மூணு snooze ஆச்சு... [LAUGH] இவ்ளோ late ஆ வச்சிருந்தா அதுக்கு rent குடுக்கணும் பாரு.`,
      };
    },
    carouselReply: (state) => {
      switch (state) {
        case 'later':
          return {
            ui: 'Apram paakalam. Nethum idhe plan thaan. Oru hour kazhichu thirumba varen.',
            tts: '<confused>அப்புறம் பாக்கலாம்... [LAUGH] நேத்தும் இதே plan தான். சரி, ஒரு hour கழிச்சு திரும்ப வரேன்.',
          };
        case 'much':
          return {
            ui: 'Seri, perusa theriyudhu. Oru chinna step mattum eduppom.',
            tts: '[SIGH] சரி, தூரத்துல இருந்து பெருசா தெரியுது. ஒரு சின்ன step மட்டும் எடுப்போம்.',
          };
        case 'busy':
          return {
            ui: 'Puriyudhu, roast illa. Eppo free nu sollu.',
            tts: 'புரியுது, எந்த roast உம் இல்ல. எப்போ free ன்னு சொல்லு?',
          };
        case 'gentle':
          return {
            ui: 'Parava illa. Innaiku chill panni rest edu, naalaiku paathukalam.',
            tts: 'பரவாயில்ல. இன்னைக்கு chill பண்ணி rest எடு, நாளைக்கு பாத்துக்கலாம்.',
          };
      }
    },
  },

  gentle_only: {
    id: 'gentle_only',
    name: 'Gentle Only',
    languageCode: 'en-IN',
    languageTag: 'en-IN',
    description:
      'Zero jokes or roasting. Warm, grounded companion and therapist voices.',
    primarySpeaker: 'simran_en_therapist',
    gentleSpeaker: 'aparna_en_companion',
    whisperSpeaker: 'neha_en_latenight',
    defaultPace: 1.0,
    defaultLoudness: 1.0,
    greeting: (lateNight) =>
      lateNight
        ? {
            ui: '11:47 pm. Take it easy tonight.',
            tts: '<whisper>Eleven forty-seven pm... take it easy tonight, everything on this list can wait.',
          }
        : {
            ui: 'One small thing at a time.',
            tts: 'Hey, good to see you. Let us take today one calm step at a time.',
          },
    calmPreview: (title, timeLabel) => {
      const line = timeLabel
        ? `A calm check-in: ${title} is around ${timeLabel}.`
        : `${title} is waiting on your list whenever you are ready.`;
      return { ui: line, tts: line };
    },
    sarcasticNudge: (title) => ({
      ui: `Checking in on ${title}. Zero rush—take it at your own pace.`,
      tts: `Checking in on ${title}. Zero rush—take it at your own pace.`,
    }),
    roastPreview: (title) => ({
      ui: `Leave ${title} if tonight feels heavy. Or we can shrink it to one small step.`,
      tts: `Leave ${title} if tonight feels heavy. Whenever you feel up to it, we can shrink it to one small step.`,
    }),
    carouselReply: (state) => {
      switch (state) {
        case 'later':
          return {
            ui: "No rush at all. I'll check back gently in an hour.",
            tts: "No rush at all. I'll check back gently in an hour.",
          };
        case 'much':
          return {
            ui: "Totally fair. Let's shrink it to one calm step.",
            tts: "Totally fair. Let's shrink it down to one calm step.",
          };
        case 'busy':
          return {
            ui: 'Got it. Pick a calmer window that works for you.',
            tts: 'Got it. Pick a calmer window that works for you.',
          };
        case 'gentle':
          return {
            ui: "That's okay. Rest tonight—everything here can wait.",
            tts: "That's okay. Rest tonight—nothing on this list matters more than how you feel.",
          };
      }
    },
  },
};

export const VOICE_PACK_LIST: readonly VoicePackDefinition[] = [
  VOICE_PACKS.deadpan_en,
  VOICE_PACKS.hinglish_drama,
  VOICE_PACKS.tanglish_banter,
  VOICE_PACKS.gentle_only,
];

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  packId: 'deadpan_en',
  speaker: VOICE_PACKS.deadpan_en.primarySpeaker,
  pace: VOICE_PACKS.deadpan_en.defaultPace,
  pitch: 0.0,
  loudness: VOICE_PACKS.deadpan_en.defaultLoudness,
  nativeScript: true,
  autoSwapGentleSpeaker: false,
  defaultRoastLevel: 'medium',
  streamingPreferred: false,
  handsFreeReply: true,
};

/**
 * Exact-match migration for persisted Tanglish settings saved under the previous
 * defaults (`aravind_ta_suspense` / pace `1.06` / loudness `1.0`). Leaves any
 * user-customized speaker, pace, or loudness untouched.
 */
export function migrateLegacyVoiceSettings(
  settings: Partial<VoiceSettings>,
): Partial<VoiceSettings> {
  if (
    settings.packId === 'tanglish_banter' &&
    settings.speaker === 'aravind_ta_suspense' &&
    typeof settings.pace === 'number' &&
    Math.abs(settings.pace - 1.06) < 0.001 &&
    typeof settings.loudness === 'number' &&
    Math.abs(settings.loudness - 1.0) < 0.001
  ) {
    const pack = VOICE_PACKS.tanglish_banter;
    return {
      ...settings,
      speaker: pack.primarySpeaker,
      pace: pack.defaultPace,
      loudness: pack.defaultLoudness,
    };
  }
  return settings;
}

export function getVoicePack(packId: VoicePackId): VoicePackDefinition {
  return VOICE_PACKS[packId] ?? VOICE_PACKS.deadpan_en;
}

export function selectScriptText(variant: ScriptVariant, nativeScript: boolean): string {
  if (!nativeScript && variant.roman) {
    return variant.roman;
  }
  return variant.tts;
}

export function resolveSpeakerForTone(
  settings: VoiceSettings,
  toneMode: ToneMode,
  options?: { lateNight?: boolean; overrideSpeaker?: BulbulProSpeaker },
): BulbulProSpeaker {
  if (options?.overrideSpeaker) {
    return options.overrideSpeaker;
  }
  const pack = getVoicePack(settings.packId);
  if (options?.lateNight) {
    return pack.whisperSpeaker;
  }
  if (toneMode === 'gentle' && settings.autoSwapGentleSpeaker) {
    return pack.gentleSpeaker;
  }
  return settings.speaker;
}

export const GREETING_SCENARIOS: readonly GreetingScenario[] = [
  {
    id: 'overdue',
    label: 'Overdue task',
    line1: 'Hey, Priyan.',
    bold: 'We need',
    grey: ' to talk.',
    tone: 'roast',
    lateNight: false,
    tts: '<angry>Hey, Priyan... [SIGH]</angry> Your overdue tasks just formed a union and started demanding rent.',
  },
  {
    id: 'back_after_snooze',
    label: 'Back after snoozing',
    line1: 'Oh, hi.',
    bold: 'Oh.',
    grey: ' You’re back.',
    tone: 'tease',
    lateNight: false,
    tts: '<confused>Oh, hi... [LAUGH] Back already, or did you just come to snooze me again?',
  },
  {
    id: 'several_dodged',
    label: 'Several dodged',
    line1: 'Evening, Priyan.',
    bold: 'Three things',
    grey: ' are judging you.',
    tone: 'roast',
    lateNight: false,
    tts: '<angry>Three dodged tasks in one evening! [SIGH]</angry> Honestly, even my snooze button wants a transfer.',
  },
  {
    id: 'late_night_whisper',
    label: 'Late night (<whisper>)',
    line1: 'Hey, Priyan.',
    bold: '11:47 pm.',
    grey: ' Still up.',
    tone: 'calm',
    lateNight: true,
    tts: '<whisper>Hey, Priyan... eleven forty-seven pm, still awake, and your list is still waiting.',
  },
  {
    id: 'morning',
    label: 'Morning',
    line1: 'Morning, Priyan.',
    bold: 'Fresh start.',
    grey: ' Same list.',
    tone: 'tease',
    lateNight: false,
    tts: '<happy>Morning, Priyan, fresh start!</happy> [SIGH] Exact same list from yesterday, still sitting right here.',
  },
  {
    id: 'nothing_dodged',
    label: 'Nothing dodged',
    line1: 'Evening, Priyan.',
    bold: 'Suspiciously',
    grey: ' productive.',
    tone: 'calm',
    lateNight: false,
    tts: '<happy>Evening, Priyan... [LAUGH] Nothing dodged today—who are you and what did you do with the real Priyan?',
  },
] as const;

export function buildDemoSeedTasks(
  now: Date = new Date(),
  tzOffsetMinutes?: number,
): TaskCreate[] {
  const nowMs = now.getTime();
  const tz = tzOffsetMinutes ?? -now.getTimezoneOffset();
  const offsetMin = (minutes: number) =>
    formatUtcMsAsLocalIso(nowMs + minutes * 60_000, tz);
  const offsetHours = (hours: number) =>
    formatUtcMsAsLocalIso(nowMs + hours * 3_600_000, tz);

  const localNow = utcMsToLocalParts(nowMs, tz);
  const tomorrow = addLocalDays(localNow, 1);
  const tomorrowAt = (hour12: number, minute: number, period: 'AM' | 'PM') =>
    buildLocalIso(
      {
        year: tomorrow.year,
        month: tomorrow.month,
        day: tomorrow.day,
        hour12,
        minute,
        period,
        second: 0,
      },
      tz,
    );

  return [
    // Exactly 2 heavily-snoozed overdue carousel tasks
    {
      title: 'Bring parcel inside from front door',
      group_name: 'Chores',
      due_at: offsetMin(-35),
      important: true,
      roast_level: 'brutal',
      snooze_count: 4,
      notes: 'Overdue by 35m — carousel lead card.',
      first_nudge_minutes: 15,
    },
    {
      title: 'Reply to landlord about lease',
      group_name: 'People & Admin',
      due_at: offsetHours(-2),
      important: true,
      roast_level: 'medium',
      snooze_count: 3,
      notes: 'Overdue by 2 hours.',
      first_nudge_minutes: 30,
    },
    // Group 1 — People & Admin (2 upcoming tasks, snooze_count: 0)
    {
      title: 'Call home',
      group_name: 'People & Admin',
      due_at: offsetMin(90),
      important: false,
      roast_level: 'medium',
      snooze_count: 0,
      first_nudge_minutes: 15,
    },
    {
      title: 'Renew transit card',
      group_name: 'People & Admin',
      due_at: tomorrowAt(10, 0, 'AM'),
      important: false,
      roast_level: 'medium',
      snooze_count: 0,
      first_nudge_minutes: 30,
    },
    // Group 2 — Chores (2 upcoming tasks, snooze_count: 0)
    {
      title: 'Put laundry on',
      group_name: 'Chores',
      due_at: offsetMin(50),
      important: false,
      roast_level: 'medium',
      snooze_count: 0,
      first_nudge_minutes: 15,
    },
    {
      title: 'Take bins out',
      group_name: 'Chores',
      due_at: tomorrowAt(7, 30, 'AM'),
      important: false,
      roast_level: 'medium',
      snooze_count: 0,
      first_nudge_minutes: 15,
    },
    // Group 3 — Assignments (2 upcoming tasks, snooze_count: 0)
    {
      title: 'Review lecture slides',
      group_name: 'Assignments',
      due_at: offsetMin(150),
      important: true,
      roast_level: 'medium',
      snooze_count: 0,
      first_nudge_minutes: 30,
    },
    {
      title: 'Submit lab report draft',
      group_name: 'Assignments',
      due_at: tomorrowAt(5, 0, 'PM'),
      important: true,
      roast_level: 'medium',
      snooze_count: 0,
      first_nudge_minutes: 60,
    },
    // Group 4 — Personal (2 upcoming tasks, snooze_count: 0)
    {
      title: 'Take vitamin D',
      group_name: 'Personal',
      due_at: offsetMin(45),
      important: false,
      roast_level: 'gentle',
      snooze_count: 0,
      first_nudge_minutes: 15,
    },
    {
      title: 'Book dentist check-up',
      group_name: 'Personal',
      due_at: tomorrowAt(2, 0, 'PM'),
      important: false,
      roast_level: 'medium',
      snooze_count: 0,
      first_nudge_minutes: 30,
    },
  ];
}
