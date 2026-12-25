/**
 * Pure TypeScript domain contracts (zero DOM/browser/CSS imports).
 * Expanded in Phase 2 to match backend/app/schemas.py.
 */

export type BulbulEmotionTag =
  | '<happy>'
  | '<sad>'
  | '<angry>'
  | '<fear>'
  | '<confused>'
  | '<lust>'
  | '<whisper>'
  | '<shout>';

export type BulbulSoundTag = '[LAUGH]' | '[CRY]' | '[SIGH]' | '[COUGH]';

export type ToneMode = 'gentle' | 'calm' | 'tease' | 'roast';

export interface ReminderPlaceholder {
  id: string;
  title: string;
  snoozeCount: number;
  toneMode: ToneMode;
}
