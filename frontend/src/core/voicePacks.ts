/**
 * Verified Bulbul v4 Pro voice packs (pure TypeScript — zero DOM/CSS imports).
 * Every speaker ID is verified against BULBUL_PRO_SPEAKERS in types.ts / backend/app/schemas.py.
 */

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
  greeting: (lateNight: boolean) => ScriptVariant;
  calmPreview: (title: string, timeLabel?: string | null) => ScriptVariant;
  sarcasticNudge: (title: string) => ScriptVariant;
  roastPreview: (title: string, level: RoastLevelName) => ScriptVariant;
  carouselReply: (state: Exclude<CarouselState, 'ask' | 'why'>) => ScriptVariant;
}

export const VOICE_PACKS: Record<VoicePackId, VoicePackDefinition> = {
  deadpan_en: {
    id: 'deadpan_en',
    name: 'Deadpan English',
    languageCode: 'en-IN',
    languageTag: 'en-IN',
    description:
      'Sharp recovery delivery with <confused>, <angry>, [SIGH], and [LAUGH]; pivots cleanly to calm warmth.',
    primarySpeaker: 'dev_en_recovery',
    gentleSpeaker: 'simran_en_therapist',
    whisperSpeaker: 'neha_en_latenight',
    greeting: (lateNight) =>
      lateNight
        ? {
            ui: '11:47 pm. Still up.',
            tts: '<whisper>Eleven forty-seven pm, still awake, and your list is still waiting.',
          }
        : {
            ui: 'Three snoozes already. Bold.',
            tts: '<confused>Three snoozes already? [SIGH] Bold strategy for today.',
          },
    calmPreview: (title, timeLabel) => {
      const line = timeLabel ? `${title} is due at ${timeLabel}.` : `${title} is on your list.`;
      return { ui: line, tts: line };
    },
    sarcasticNudge: (title) => ({
      ui: `${title} again. Bold of you to treat deadlines as suggestions.`,
      tts: `<confused>${title} again? [SIGH] Bold of you to treat deadlines as suggestions.`,
    }),
    roastPreview: (title, level) => {
      if (level === 'gentle') {
        const line = `${title} is still waiting whenever you are ready.`;
        return { ui: line, tts: line };
      }
      if (level === 'brutal') {
        return {
          ui: `${title} again. Just admit you are not doing it.`,
          tts: `<angry>${title}... three snoozes! [SIGH]</angry> Just admit you are not doing it.`,
        };
      }
      return {
        ui: `${title}, three snoozes. Bold strategy.`,
        tts: `<confused>${title}, three snoozes. [LAUGH] Bold strategy, let's see how that works out.`,
      };
    },
    carouselReply: (state) => {
      switch (state) {
        case 'later':
          return {
            ui: 'Later. Your most reliable word. One hour, then I am back.',
            tts: "<confused>Later... [LAUGH] your most reliable word. Fine, one hour, then I'm back.",
          };
        case 'much':
          return {
            ui: 'Fair. It looks bigger from far away. Shrink it.',
            tts: "[SIGH] That's fair. It looks bigger from far away. Let's shrink it to one tiny step.",
          };
        case 'busy':
          return {
            ui: 'Fine. No roast. When are you free?',
            tts: 'Got it. No roast. When are you actually free?',
          };
        case 'gentle':
          return {
            ui: "That's okay. It can wait.",
            tts: "That's okay. Truly, it can wait. Nothing here matters more than tonight.",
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
      'Native Devanagari + English code-mix per Bulbul v4 Pro script rules (toggle Romanized to A/B test).',
    primarySpeaker: 'ritu_hi_social_lively',
    gentleSpeaker: 'ratan_hi_latenight_warm',
    whisperSpeaker: 'simran_hi_latenight',
    greeting: (lateNight) =>
      lateNight
        ? {
            ui: '11:47 pm. Abhi tak jaage ho.',
            tts: '<whisper>रात के ग्यारह सैंतालीस हो गए, अभी तक जागे हो और list बाकी है।',
            roman: '<whisper>Raat ke gyarah saintalis ho gaye, abhi tak jaage ho aur list baaki hai.',
          }
        : {
            ui: 'Teen snooze ho gaye. Waah.',
            tts: '<confused>तीन snooze हो गए! [LAUGH] वाह, क्या discipline है आज।',
            roman: '<confused>Teen snooze ho gaye! [LAUGH] Waah, kya discipline hai aaj.',
          },
    calmPreview: (title, timeLabel) => ({
      ui: timeLabel ? `${title} ka time ${timeLabel} hai. Kar lena.` : `${title} list mein hai.`,
      tts: timeLabel ? `${title} का time ${timeLabel} है। कर लेना।` : `${title} list में है।`,
      roman: timeLabel ? `${title} ka time ${timeLabel} hai. Kar lena.` : `${title} list mein hai.`,
    }),
    sarcasticNudge: (title) => ({
      ui: `${title} phir snooze? Waah, kya discipline hai.`,
      tts: `<confused>${title} फिर snooze? [LAUGH] वाह, क्या discipline है!`,
      roman: `<confused>${title} phir snooze? [LAUGH] Waah, kya discipline hai!`,
    }),
    roastPreview: (title, level) => {
      if (level === 'gentle') {
        return {
          ui: `${title} abhi bhi wait kar raha hai.`,
          tts: `${title} अभी भी wait कर रहा है, जब ready हो कर लेना।`,
          roman: `${title} abhi bhi wait kar raha hai, jab ready ho kar lena.`,
        };
      }
      if (level === 'brutal') {
        return {
          ui: `${title} teen baar snooze! Seedha bol do nahi karna.`,
          tts: `<angry>${title}... तीन बार snooze! [SIGH]</angry> सीधा बोल दो नहीं करना है।`,
          roman: `<angry>${title}... teen baar snooze! [SIGH]</angry> Seedha bol do nahi karna hai.`,
        };
      }
      return {
        ui: `${title}, teen snooze. Hero ban rahe ho kya?`,
        tts: `<confused>${title}, तीन snooze! [LAUGH] Hero बन रहे हो क्या?`,
        roman: `<confused>${title}, teen snooze! [LAUGH] Hero ban rahe ho kya?`,
      };
    },
    carouselReply: (state) => {
      switch (state) {
        case 'later':
          return {
            ui: 'Baad mein. Kal bhi yahi bola tha. Ek ghante mein milte hain.',
            tts: '<confused>बाद में... [LAUGH] कल भी यही बोला था। ठीक है, एक घंटे में मिलते हैं।',
            roman: '<confused>Baad mein... [LAUGH] Kal bhi yahi bola tha. Theek hai, ek ghante mein milte hain.',
          };
        case 'much':
          return {
            ui: 'Theek hai, bada lag raha hai. Chhota step lete hain.',
            tts: '[SIGH] ठीक है, बड़ा लग रहा है। चलो एक छोटा सा step लेते हैं।',
            roman: '[SIGH] Theek hai, bada lag raha hai. Chalo ek chhota sa step lete hain.',
          };
        case 'busy':
          return {
            ui: 'Samajh gaya, no roast. Kab free ho?',
            tts: 'समझ गया, no roast। कब free हो बताओ?',
            roman: 'Samajh gaya, no roast. Kab free ho batao?',
          };
        case 'gentle':
          return {
            ui: 'Koi baat nahi. Aaj rehne do, kal dekh lenge.',
            tts: 'कोई बात नहीं। आज रहने दो, आराम करो। कल देख लेंगे।',
            roman: 'Koi baat nahi. Aaj rehne do, aaram karo. Kal dekh lenge.',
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
      'Tamil-English code-switch written in Tamil script + English nouns per Bulbul v4 Pro docs.',
    primarySpeaker: 'aravind_ta_suspense',
    gentleSpeaker: 'gokul_ta_narration',
    whisperSpeaker: 'gokul_ta_narration',
    greeting: (lateNight) =>
      lateNight
        ? {
            ui: '11:47 pm. Innum thoongalaya?',
            tts: '<whisper>ராத்திரி பதினொன்னு நாப்பத்தேழு ஆச்சு, இன்னும் தூங்கலையா?',
            roman: '<whisper>Raathiri padhinonnu naappathezh aachu, innum thoongalaya?',
          }
        : {
            ui: 'Moonu snooze. Semma dedication.',
            tts: '<confused>மூணு snooze ஆயிடுச்சு! [LAUGH] செம்ம dedication டா.',
            roman: '<confused>Moonu snooze aayiduchu! [LAUGH] Semma dedication da.',
          },
    calmPreview: (title, timeLabel) => ({
      ui: timeLabel ? `${title}, ${timeLabel}-ku mudichidu.` : `${title} list-la irukku.`,
      tts: timeLabel ? `${title}, ${timeLabel}-க்கு முடிச்சிடு.` : `${title} list-ல இருக்கு.`,
      roman: timeLabel ? `${title}, ${timeLabel}-ku mudichidu.` : `${title} list-la irukku.`,
    }),
    sarcasticNudge: (title) => ({
      ui: `${title} marupadiyum snooze-aa? Semma dedication.`,
      tts: `<confused>${title} மறுபடியும் snooze-ஆ? [LAUGH] செம்ம dedication!`,
      roman: `<confused>${title} marupadiyum snooze-aa? [LAUGH] Semma dedication!`,
    }),
    roastPreview: (title, level) => {
      if (level === 'gentle') {
        return {
          ui: `${title} wait pannudhu, free aagumbodhu paaru.`,
          tts: `${title} wait பண்ணுது, free ஆகும்போது பாரு.`,
          roman: `${title} wait pannudhu, free aagumbodhu paaru.`,
        };
      }
      if (level === 'brutal') {
        return {
          ui: `${title} moonu vaati snooze! Panna maaten nu sollidu.`,
          tts: `<angry>${title}... மூணு வாட்டி snooze! [SIGH]</angry> பண்ண மாட்டேன்னு சொல்லிடு.`,
          roman: `<angry>${title}... moonu vaati snooze! [SIGH]</angry> Panna maaten nu sollidu.`,
        };
      }
      return {
        ui: `${title}, moonu snooze. Thaana mudiyuma?`,
        tts: `<confused>${title}, மூணு snooze! [LAUGH] தானா முடியுமா?`,
        roman: `<confused>${title}, moonu snooze! [LAUGH] Thaana mudiyuma?`,
      };
    },
    carouselReply: (state) => {
      switch (state) {
        case 'later':
          return {
            ui: 'Apram paakalam. Nethum idhe dialogue thaan. One hour.',
            tts: '<confused>அப்புறம் பாக்கலாம்... [LAUGH] நேத்தும் இதே dialogue தான். சரி, ஒரு மணி நேரம்.',
            roman: '<confused>Apram paakalam... [LAUGH] Nethum idhe dialogue thaan. Seri, oru mani neram.',
          };
        case 'much':
          return {
            ui: 'Seri, perusa theriyudhu. Oru chinna step eduppom.',
            tts: '[SIGH] சரி, பெருசா தெரியுது. ஒரு சின்ன step மட்டும் எடுப்போம்.',
            roman: '[SIGH] Seri, perusa theriyudhu. Oru chinna step mattum eduppom.',
          };
        case 'busy':
          return {
            ui: 'Puriyudhu, roast illa. Eppo free?',
            tts: 'புரியுது, no roast. எப்போ free-ன்னு சொல்லு?',
            roman: 'Puriyudhu, no roast. Eppo free-nu sollu?',
          };
        case 'gentle':
          return {
            ui: 'Parava illa. Innaiku vidu, naalaiku paathukalam.',
            tts: 'பரவாயில்ல. இன்னைக்கு விடு, கொஞ்சம் rest எடு. நாளைக்கு பாத்துக்கலாம்.',
            roman: 'Parava illa. Innaiku vidu, konjam rest edu. Naalaiku paathukalam.',
          };
      }
    },
  },

  gentle_only: {
    id: 'gentle_only',
    name: 'Gentle Only',
    languageCode: 'en-IN',
    languageTag: 'en-IN',
    description: 'Zero roasting. Benchmarks calm, warm companion and therapist voices.',
    primarySpeaker: 'simran_en_therapist',
    gentleSpeaker: 'aparna_en_companion',
    whisperSpeaker: 'neha_en_latenight',
    greeting: (lateNight) =>
      lateNight
        ? {
            ui: '11:47 pm. Take it easy tonight.',
            tts: '<whisper>Eleven forty-seven pm. Take it easy tonight, everything else can wait.',
          }
        : {
            ui: 'One small thing at a time.',
            tts: 'Good to see you. Let us take today one small step at a time.',
          },
    calmPreview: (title, timeLabel) => {
      const line = timeLabel
        ? `A small nudge: ${title} is around ${timeLabel}.`
        : `${title} is on your list when ready.`;
      return { ui: line, tts: line };
    },
    sarcasticNudge: (title) => ({
      ui: `Checking in on ${title}. Still okay to take it slow.`,
      tts: `Checking in on ${title}. Still totally okay to take it slow.`,
    }),
    roastPreview: (title) => ({
      ui: `${title} has waited a bit. Want to make it smaller?`,
      tts: `${title} has been waiting a bit. Want to shrink it to one tiny step?`,
    }),
    carouselReply: (state) => {
      switch (state) {
        case 'later':
          return {
            ui: "No rush. I'll check back gently in an hour.",
            tts: "No rush at all. I'll check back gently in an hour.",
          };
        case 'much':
          return {
            ui: "Totally fair. Let's make it tiny.",
            tts: "Totally fair. Let's shrink it down to something tiny.",
          };
        case 'busy':
          return {
            ui: 'Got it. Pick a calmer window.',
            tts: 'Got it. Pick a calmer window that works for you.',
          };
        case 'gentle':
          return {
            ui: "That's okay. Rest tonight—everything here can wait.",
            tts: "That's okay. Rest tonight. Everything here can wait.",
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
  pace: 1.0,
  pitch: 0.0,
  loudness: 1.0,
  nativeScript: true,
  autoSwapGentleSpeaker: false,
  defaultRoastLevel: 'medium',
  streamingPreferred: false,
};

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
    tts: '<angry>Hey, Priyan... [SIGH]</angry> We need to talk.',
  },
  {
    id: 'back_after_snooze',
    label: 'Back after snoozing',
    line1: 'Oh, hi.',
    bold: 'Oh.',
    grey: ' You’re back.',
    tone: 'tease',
    lateNight: false,
    tts: "<confused>Oh, hi. [LAUGH] Oh... you're back.",
  },
  {
    id: 'several_dodged',
    label: 'Several dodged',
    line1: 'Evening, Priyan.',
    bold: 'Three things',
    grey: ' are judging you.',
    tone: 'roast',
    lateNight: false,
    tts: '<fear>Evening, Priyan... three things are judging you.',
  },
  {
    id: 'late_night_whisper',
    label: 'Late night (<whisper>)',
    line1: 'Hey, Priyan.',
    bold: '11:47 pm.',
    grey: ' Still up.',
    tone: 'calm',
    lateNight: true,
    tts: '<whisper>Hey, Priyan... eleven forty seven PM. Still up?',
  },
  {
    id: 'morning',
    label: 'Morning',
    line1: 'Morning, Priyan.',
    bold: 'Fresh start.',
    grey: ' Same list.',
    tone: 'tease',
    lateNight: false,
    tts: '<happy>Morning, Priyan! Fresh start.</happy> [SIGH] Same list.',
  },
  {
    id: 'nothing_dodged',
    label: 'Nothing dodged',
    line1: 'Evening, Priyan.',
    bold: 'Suspiciously',
    grey: ' productive.',
    tone: 'calm',
    lateNight: false,
    tts: '<happy>Evening, Priyan. [LAUGH] Suspiciously productive today.',
  },
] as const;

export function buildDemoSeedTasks(now: Date = new Date()): TaskCreate[] {
  const offsetHours = (hours: number) =>
    new Date(now.getTime() + hours * 60 * 60 * 1000).toISOString();

  return [
    {
      title: 'Stats assignment',
      group_name: 'Assignments',
      due_at: offsetHours(48),
      important: true,
      roast_level: 'brutal',
      snooze_count: 3,
      notes: 'Dodged 3 times — carousel lead card.',
    },
    {
      title: 'Reply to landlord',
      group_name: 'People & admin',
      due_at: offsetHours(-52),
      important: false,
      roast_level: 'medium',
      snooze_count: 2,
      notes: 'Overdue by 2 days.',
    },
    {
      title: 'Reply to Mia',
      group_name: 'People & admin',
      due_at: offsetHours(-28),
      important: true,
      roast_level: 'medium',
      snooze_count: 2,
    },
    {
      title: 'Week 11 lecture notes',
      group_name: 'Assignments',
      due_at: offsetHours(3.5),
      important: false,
      roast_level: 'medium',
      snooze_count: 0,
    },
    {
      title: 'Class test',
      group_name: 'Assignments',
      due_at: offsetHours(15),
      important: true,
      roast_level: 'medium',
      snooze_count: 0,
    },
    {
      title: 'Call home',
      group_name: 'People & admin',
      due_at: offsetHours(3),
      important: false,
      roast_level: 'medium',
      snooze_count: 1,
    },
    {
      title: 'Take bins out',
      group_name: 'Chores',
      due_at: offsetHours(2),
      important: false,
      roast_level: 'medium',
      snooze_count: 2,
    },
    {
      title: 'Laundry',
      group_name: 'Chores',
      due_at: offsetHours(4.5),
      important: false,
      roast_level: 'gentle',
      snooze_count: 0,
    },
  ];
}
