/**
 * Pure TypeScript Hybrid Flatmate Greeting Deck engine (zero DOM/browser/CSS imports).
 * Provides Frame-0 / offline local greeting pairs + spoken briefing, deterministic
 * session cache keys, and non-repeating tap cycling for `.greet`.
 */

import { parseIsoTimestamp, partitionTodayTasks } from './ordering';
import {
  collapseRepeatedEllipses,
  lintBulbulScript,
  stripBulbulTags,
} from './tagLinter';
import { isSameLocalDate, utcMsToLocalParts } from './timeMapping';
import {
  BRIEFING_MAX_CHARS,
  type BriefingCarouselTask,
  type BriefingRequest,
  type BriefingResponse,
  type GreetingPair,
  type HabitRecord,
  type InsightsSummary,
  type TaskRecord,
  type VoiceSettings,
} from './types';
import { getVoicePack } from './voicePacks';

export type BriefingTimeBucket = 'morning' | 'afternoon' | 'evening' | 'late_night';

export function getBriefingTimeBucket(localHour: number): BriefingTimeBucket {
  const h = ((Math.trunc(localHour) % 24) + 24) % 24;
  if (h >= 5 && h < 12) {
    return 'morning';
  }
  if (h >= 12 && h < 17) {
    return 'afternoon';
  }
  if (h >= 17 && h < 22) {
    return 'evening';
  }
  return 'late_night';
}

function cleanPair(lead: string, tail: string): GreetingPair {
  const cleanLead = collapseRepeatedEllipses(stripBulbulTags(lead)).trim();
  const cleanTailRaw = collapseRepeatedEllipses(stripBulbulTags(tail)).trim();
  const cleanTail = cleanTailRaw
    ? /^[\.,!\?;:\'’”\)\]\-—…]/.test(cleanTailRaw)
      ? cleanTailRaw
      : ` ${cleanTailRaw}`
    : '';
  return { lead: cleanLead, tail: cleanTail };
}

function dedupePairs(pairs: readonly GreetingPair[]): GreetingPair[] {
  const out: GreetingPair[] = [];
  const seen = new Set<string>();
  for (const p of pairs) {
    if (!p.lead) {
      continue;
    }
    const key = `${p.lead}${p.tail}`.trim().toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(p);
  }
  return out;
}

function shortTaskNoun(title: string): string {
  const cleaned = title
    .replace(/^(return|bring|pay|reply to|call|submit|review|put|take|book|renew|finish|clean|send|check)\s+/i, '')
    .replace(/\s+(inside|outside|from|about|for|to|at|on|in|out|up|down|back|away)\b.*$/i, '')
    .trim();
  const words = (cleaned || title).split(/\s+/).filter(Boolean);
  const candidate = words[0] ? words[0][0].toUpperCase() + words[0].slice(1) : '';
  return candidate.length <= 10 ? candidate : candidate.slice(0, 10);
}

function pickHabitLine(req: BriefingRequest): GreetingPair | null {
  const habits = req.habits ?? [];
  if (habits.length === 0) {
    return null;
  }
  const behind = habits.find((h) => h.done < h.target);
  const hit = habits.find((h) => h.done >= h.target);

  if (req.gentle_mode || req.voice_pack === 'gentle_only') {
    if (hit) {
      return cleanPair(`${hit.name} done.`, 'Nice.');
    }
    if (behind) {
      return cleanPair(`${behind.name}:`, `${behind.done}/${behind.target} so far.`);
    }
    return null;
  }

  if (hit) {
    return cleanPair(`${hit.name} hit.`, 'Show-off.');
  }
  if (behind && behind.name.length <= 10) {
    return cleanPair(`${behind.name} ${behind.done}/${behind.target}.`, 'Hydrate?');
  }
  return null;
}

/**
 * Instant Frame-0 & offline local briefing generator.
 * Always produces 3–5 varied `{lead, tail}` pairs and a cohesive `spoken_briefing`
 * opening directly with `greetings[0]`, obeying `GENTLE` tag-free/zero-snooze rules
 * and `<= 320` char Bulbul lint hygiene.
 */
export function buildLocalBriefing(req: BriefingRequest): BriefingResponse {
  const isGentle = req.gentle_mode || req.voice_pack === 'gentle_only';
  const isTanglish =
    req.voice_pack === 'tanglish_banter' || req.language_code === 'ta-IN';
  const bucket = getBriefingTimeBucket(req.local_hour);
  const tasks = req.carousel_tasks ?? [];
  const allZeroSnooze = tasks.length > 0 && tasks.every((t) => t.snooze_count === 0);
  const topTask = tasks[0] ?? null;
  const secondTask = tasks[1] ?? null;
  const pack = req.voice_pack;
  const native = req.native_script;
  const habitPair = pickHabitLine(req);

  let pairs: GreetingPair[] = [];
  let spoken = '';
  let spokenUi: string | null = null;

  if (isGentle) {
    if (isTanglish) {
      pairs = [
        cleanPair('Medhuvaa', 'paathukalam.'),
        cleanPair('Innaiku', 'no rush.'),
        cleanPair('Oru step', 'podhum.'),
        cleanPair('Parava illa,', 'rest edu.'),
      ];
      spoken =
        'மெதுவா பாத்துக்கலாம். இன்னைக்கு எந்த அவசரமும் இல்ல, முடிஞ்சப்போ ஒன்னு மட்டும் பாரு, மீதி அப்புறம் இருக்கட்டும்.';
      spokenUi = `${pairs[0].lead}${pairs[0].tail} Innaiku endha avasaramum illa, mudinjappo onnu mattum paaru, meedhi apram irukkattum.`;
    } else if (pack === 'hinglish_drama') {
      pairs = native
        ? [
            cleanPair('आराम से,', 'जल्दी नहीं.'),
            cleanPair('एक कदम', 'काफी है.'),
            cleanPair('आज हल्के', 'चलते हैं.'),
            cleanPair('सब ठीक,', 'साँस लो.'),
          ]
        : [
            cleanPair('Aaram se,', 'no rush.'),
            cleanPair('Ek step', 'kaafi hai.'),
            cleanPair('Aaj easy', 'chalte hain.'),
            cleanPair('Sab theek,', 'breathe.'),
          ];
      spoken = native
        ? `${pairs[0].lead}${pairs[0].tail} आज बस एक छोटा कदम काफी है, बाकी सब जब ठीक लगे तब देख लेंगे।`
        : `${pairs[0].lead}${pairs[0].tail} Aaj bas ek chhota step kaafi hai, baaki sab jab theek lage tab dekh lenge.`;
    } else {
      const first =
        bucket === 'late_night'
          ? cleanPair('Late night.', 'Rest up.')
          : req.done_today > 0
            ? cleanPair(`${req.done_today} done.`, 'Easy pace.')
            : cleanPair('Easy pace', 'today.');
      pairs = [
        first,
        cleanPair('One thing', 'at a time.'),
        cleanPair('No rush', 'right now.'),
        ...(habitPair ? [habitPair] : []),
        cleanPair('Take a breath', 'first.'),
      ];
      spoken =
        bucket === 'late_night'
          ? `${first.lead}${first.tail} Everything on your list can wait until tomorrow.`
          : `${first.lead}${first.tail} Take a breath and pick just one small thing whenever you feel ready.`;
    }
  } else if (tasks.length === 0) {
    // All clear — sarcastic flatmate disbelief
    if (isTanglish) {
      pairs = [
        cleanPair('All clear?', 'Nijamaa?'),
        cleanPair('List kaali.', 'Sus.'),
        cleanPair('Yaar nee?', 'Semma.'),
        cleanPair('Zero pending.', 'Shock.'),
      ];
      spoken =
        'எல்லாம் முடிச்சியா? நிஜமா? ஒரு task கூட pending இல்ல, நீ தானா இது இல்ல வேற யாராவது phone எடுத்தாங்களா.';
      spokenUi = `${pairs[0].lead}${pairs[0].tail} Oru task kooda pending illa, nee dhaanaa idhu illa vera yaaravadhu phone eduthaangalaa.`;
    } else if (pack === 'hinglish_drama') {
      pairs = native
        ? [
            cleanPair('सब क्लियर?', 'सच में?'),
            cleanPair('List खाली.', 'शक है.'),
            cleanPair('आज क्या', 'खाया भाई?'),
            cleanPair('Zero pending.', 'कमाल.'),
          ]
        : [
            cleanPair('Sab clear?', 'Sach mein?'),
            cleanPair('List khaali.', 'Sus hai.'),
            cleanPair('Aaj kya', 'khaaya?'),
            cleanPair('Zero pending.', 'Kamaal.'),
          ];
      spoken = native
        ? `${pairs[0].lead}${pairs[0].tail} एक भी reminder बाकी नहीं है, आज सच में काम किया या सब mute करके बैठे हो.`
        : `${pairs[0].lead}${pairs[0].tail} Ek bhi reminder baaki nahi hai, aaj sach mein kaam kiya ya sab mute karke baithe ho.`;
    } else {
      pairs = [
        cleanPair('All clear?', 'Suspicious.'),
        req.done_today > 0
          ? cleanPair(`${req.done_today} done.`, 'Show-off.')
          : cleanPair('Empty deck.', 'Who are you?'),
        ...(habitPair ? [habitPair] : []),
        cleanPair('Zero pending.', 'Impressive.'),
        cleanPair('No fires', 'for once.'),
      ];
      spoken = `${pairs[0].lead}${pairs[0].tail} Not a single overdue task staring back at you—who are you and what did you do with my flatmate?`;
    }
  } else if (allZeroSnooze && topTask) {
    // Non-empty carousel with zero snoozes — calm, tag-free check-in
    if (isTanglish) {
      pairs = [
        cleanPair('Ippo time', 'aachu.'),
        cleanPair('Chinna check-in', 'dhaan.'),
        cleanPair('Idha mudikkalaam', 'vaa.'),
        cleanPair('On time', 'nudge.'),
      ];
      spoken = `இப்போ time ஆச்சு. ${topTask.title} இப்போ இருக்கு, drama இல்லாம அப்படியே முடிச்சு விட்டுடு.`;
      spokenUi = `${pairs[0].lead}${pairs[0].tail} ${topTask.title} ippo irukku, drama illaama appadiye mudichu vittudu.`;
    } else if (pack === 'hinglish_drama') {
      pairs = native
        ? [
            cleanPair('टाइम हो गया.', 'निपटा दो.'),
            cleanPair('सीधा check-in.', 'नो ड्रामा.'),
            cleanPair('अभी आसान है.', 'कर लो.'),
            cleanPair('लिस्ट ready है.', 'चलो.'),
          ]
        : [
            cleanPair('Time ho gaya.', 'Nipta do.'),
            cleanPair('Quick check-in.', 'No drama.'),
            cleanPair('Abhi easy hai.', 'Kar lo.'),
            cleanPair('List ready.', 'Chalo.'),
          ];
      spoken = native
        ? `${pairs[0].lead}${pairs[0].tail} ${topTask.title} अभी due है, बस आराम से निपटा लो।`
        : `${pairs[0].lead}${pairs[0].tail} ${topTask.title} abhi due hai, bas aaram se nipta lo.`;
    } else {
      pairs = [
        cleanPair('Right on cue.', 'Quick nudge.'),
        cleanPair('Up now.', 'Zero drama.'),
        ...(habitPair ? [habitPair] : []),
        cleanPair('Fresh card.', 'Easy win.'),
        cleanPair('Good timing.', 'Ready?'),
      ];
      spoken = `${pairs[0].lead}${pairs[0].tail} ${topTask.title} is up now—knock it out before it turns into a whole thing.`;
    }
  } else if (topTask) {
    // Active overdue / snoozed carousel — sarcastic flatmate check-in
    const noun = shortTaskNoun(topTask.title);
    if (isTanglish) {
      pairs = [
        cleanPair('Vandhuttiyaa?', 'List paaru.'),
        cleanPair('Innum', 'appadiye irukku.'),
        cleanPair('Seri, ippo', 'enna kadhai?'),
        cleanPair('Wait pannudhu', 'paaru.'),
      ];
      const extraTts = secondTask ? `, அப்புறம் ${secondTask.title} வேற` : '';
      const extraUi = secondTask ? `, apram ${secondTask.title} vera` : '';
      spoken = `வந்துட்டியா? List பாரு. ${topTask.title}${extraTts} இன்னும் அப்படியே உனக்காக wait பண்ணுது, இப்போவாவது முடிச்சுட்டு போ.`;
      spokenUi = `${pairs[0].lead}${pairs[0].tail} ${topTask.title}${extraUi} innum appadiye unakkaaga wait pannudhu, ippovaavadhu mudichuttu po.`;
    } else if (pack === 'hinglish_drama') {
      pairs = native
        ? [
            cleanPair('आ गए वापस?', 'बढ़िया.'),
            cleanPair('लिस्ट अभी भी', 'यहीं है.'),
            cleanPair('अब नया', 'बहाना क्या?'),
            cleanPair('सब इंतजार', 'कर रहे हैं.'),
          ]
        : [
            cleanPair('Aa gaye?', 'Badhiya.'),
            cleanPair('List abhi bhi', 'yahin hai.'),
            cleanPair('Ab naya', 'bahaana kya?'),
            cleanPair('Sab wait', 'kar rahe.'),
          ];
      const extra = secondTask
        ? native
          ? ` और साथ में ${secondTask.title} भी`
          : ` aur saath mein ${secondTask.title} bhi`
        : '';
      spoken = native
        ? `${pairs[0].lead}${pairs[0].tail} ${topTask.title}${extra} अभी भी यहीं इंतज़ार कर रहा है, कम से कम एक तो आज निपटा दो।`
        : `${pairs[0].lead}${pairs[0].tail} ${topTask.title}${extra} abhi bhi yahin wait kar raha hai, kam se kam ek toh aaj nipta do.`;
    } else {
      const timeOpen: Record<BriefingTimeBucket, GreetingPair> = {
        morning: cleanPair('Morning.', 'Same stand-off.'),
        afternoon: cleanPair('Afternoon.', 'Still dodging?'),
        evening: cleanPair('Evening.', 'Still waiting.'),
        late_night: cleanPair('Still up?', 'So is this.'),
      };
      const taskPair =
        noun && noun.length <= 10
          ? cleanPair(`${noun}?`, 'Still waiting.')
          : cleanPair('Still sitting', 'right there.');
      const winOrExcusePair =
        req.done_today > 0
          ? cleanPair(`${req.done_today} done.`, 'Keep rolling.')
          : req.top_excuse
            ? cleanPair('Same excuse?', 'Bold move.')
            : cleanPair('Fresh excuse?', "Let's hear it.");
      const countPair =
        tasks.length > 1
          ? cleanPair(`${tasks.length} cards.`, 'Staring back.')
          : cleanPair('One left.', 'Looking at you.');
      pairs = [
        timeOpen[bucket],
        taskPair,
        winOrExcusePair,
        ...(habitPair ? [habitPair] : []),
        countPair,
      ];
      const extra = secondTask ? ` plus ${secondTask.title}` : '';
      spoken = `${pairs[0].lead}${pairs[0].tail} ${topTask.title}${extra} is still sitting right there waiting on you—pick one and end the stare-down.`;
    }
  }

  const finalPairs = dedupePairs(pairs).slice(0, 5);
  const cleanSpoken = collapseRepeatedEllipses(
    isGentle || allZeroSnooze ? stripBulbulTags(spoken) : spoken,
  )
    .trim()
    .slice(0, BRIEFING_MAX_CHARS)
    .trim();
  const cleanSpokenUi = collapseRepeatedEllipses(
    stripBulbulTags(spokenUi ?? cleanSpoken),
  )
    .trim()
    .slice(0, BRIEFING_MAX_CHARS)
    .trim();
  const lint = lintBulbulScript(cleanSpoken, BRIEFING_MAX_CHARS);

  return {
    greetings: finalPairs,
    spoken_briefing: cleanSpoken,
    spoken_briefing_ui: cleanSpokenUi,
    model: 'local-fallback',
    source: 'fallback',
    fallback_reason: 'client_local_fallback',
    lint,
    latency_ms: 0,
    usage: {},
  };
}

export interface BriefingContextSource {
  tasks: readonly TaskRecord[];
  habits: readonly HabitRecord[];
  insights: InsightsSummary | null;
  voiceSettings: VoiceSettings;
  nowMs: number;
  tzOffsetMinutes: number;
  pinnedId?: string | null;
  lateNightMode?: boolean;
}

export function buildBriefingRequestFromState(
  source: BriefingContextSource,
): BriefingRequest {
  const {
    tasks,
    habits,
    insights,
    voiceSettings,
    nowMs,
    tzOffsetMinutes,
    pinnedId,
    lateNightMode,
  } = source;

  const pack = getVoicePack(voiceSettings.packId);
  const nowLocal = utcMsToLocalParts(nowMs, tzOffsetMinutes);
  const localHour = lateNightMode ? 23 : nowLocal.hour24;

  const partitioned = partitionTodayTasks(tasks, nowMs, 4, pinnedId);

  let doneToday = 0;
  let snoozesToday = 0;
  for (const task of tasks) {
    if (task.status === 'done') {
      const doneMs = parseIsoTimestamp(task.completed_at ?? task.updated_at);
      if (doneMs !== null) {
        const doneLocal = utcMsToLocalParts(doneMs, tzOffsetMinutes);
        if (isSameLocalDate(doneLocal, nowLocal)) {
          doneToday += 1;
        }
      }
    } else if (task.status === 'open') {
      snoozesToday += task.snooze_count;
    }
  }

  let topExcuse: string | null = null;
  if (insights?.recent_events && insights.recent_events.length > 0) {
    const counts = new Map<string, number>();
    for (const ev of insights.recent_events) {
      if (ev.excuse_bucket === 'not_okay') {
        continue;
      }
      const txt = (ev.excuse_text ?? '').trim();
      if (!txt) {
        continue;
      }
      counts.set(txt, (counts.get(txt) ?? 0) + 1);
    }
    let bestCount = 0;
    for (const [label, count] of counts.entries()) {
      if (count >= bestCount) {
        bestCount = count;
        topExcuse = label;
      }
    }
  }

  const carouselTasks: BriefingCarouselTask[] = partitioned.carousel.map((t) => {
    const dueMs = parseIsoTimestamp(t.due_at);
    const minutesOverdue =
      dueMs !== null && dueMs < nowMs
        ? Math.max(0, Math.floor((nowMs - dueMs) / 60_000))
        : 0;
    return {
      id: t.id,
      title: t.title,
      snooze_count: t.snooze_count,
      minutes_overdue: minutesOverdue,
      group_name: t.group_name,
      gentle_mode: t.gentle_mode,
    };
  });

  const gentleMode =
    voiceSettings.packId === 'gentle_only' ||
    (carouselTasks.length > 0 && carouselTasks.every((t) => t.gentle_mode));

  return {
    voice_pack: voiceSettings.packId,
    language_code: pack.languageCode,
    native_script: voiceSettings.nativeScript,
    local_hour: localHour,
    done_today: doneToday,
    snoozes_today: snoozesToday,
    top_excuse: gentleMode ? null : topExcuse,
    gentle_mode: gentleMode,
    habits: habits.map((h) => ({
      name: h.title,
      done: h.count,
      target: h.target,
    })),
    carousel_tasks: carouselTasks,
  };
}

/**
 * Deterministic session cache key across (voice_pack, native_script, gentle_mode,
 * carousel signature, done_today, local_hour) so tab switches never re-fetch.
 */
export function buildBriefingCacheKey(req: BriefingRequest): string {
  const carouselSig = req.carousel_tasks
    .map((t) => `${t.id}:${t.snooze_count}:${t.gentle_mode ? 1 : 0}`)
    .join(',');
  return [
    req.voice_pack,
    req.native_script ? 'native' : 'roman',
    req.gentle_mode ? 'gentle' : 'std',
    `h${req.local_hour}`,
    `d${req.done_today}`,
    carouselSig || 'empty',
  ].join('|');
}

/**
 * Advance greeting deck index without repeating back-to-back.
 */
export function pickNextGreetingIndex(
  currentIndex: number,
  total: number,
): number {
  if (total <= 1) {
    return 0;
  }
  const normalized = ((Math.trunc(currentIndex) % total) + total) % total;
  return (normalized + 1) % total;
}
