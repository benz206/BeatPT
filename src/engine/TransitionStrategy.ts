import { TrackKey } from './KeyDetector';
import { keyCompatibility } from './KeyDetector';
import { MixTrackInfo, findDropBeat, findMixInPoint, findOutroStart } from './MixPointFinder';

export type BPMRelationship = 'same' | 'small-gap' | 'large-gap' | 'half-double';
export type TransitionType = 'long-blend' | 'tempo-ramp' | 'filter-sweep' | 'echo-drop' | 'breakdown-bridge';

export interface TransitionPlan {
  type: TransitionType;
  relationship: BPMRelationship;
  bpmGap: number;
  estimatedDuration: number;
  fadeBeats?: number;
  mixInTime: number;
  description: string;
}

export function classifyBPMRelationship(fromBPM: number, toBPM: number): BPMRelationship {
  const ratio = Math.max(fromBPM, toBPM) / Math.min(fromBPM, toBPM);
  if (ratio >= 1.8 && ratio <= 2.2) return 'half-double';
  // Classify by the pitch adjustment a tempo match would need, not absolute BPM gap
  if (ratio <= 1.04) return 'same';
  if (ratio <= 1.1) return 'small-gap';
  return 'large-gap';
}

// Crossfade length per transition type, in beats of the outgoing track
export const FADE_BEATS: Record<TransitionType, number> = {
  'long-blend': 32,
  'tempo-ramp': 24,
  'filter-sweep': 24,
  'breakdown-bridge': 12,
  'echo-drop': 4,
};

const DROP_ALIGN_MAX_BEATS: Partial<Record<TransitionType, number>> = {
  'long-blend': 64,
  'tempo-ramp': 32,
  'filter-sweep': 32,
};

const OUTRO_GUARD_S = 4;
export const MAX_FADE_S = 60;

function tempoMultiple(fromBPM: number, toBPM: number): number {
  const ratio = fromBPM / toBPM;
  return [0.5, 1, 2].reduce((a, b) =>
    Math.abs(Math.log(ratio / b)) < Math.abs(Math.log(ratio / a)) ? b : a);
}

function outroBeats(track: MixTrackInfo): number {
  const start = findOutroStart(track);
  if (start === null) return 0;
  return track.beatPositions.filter((t) => t >= start && t < track.duration - OUTRO_GUARD_S).length;
}

function introBeats(from: MixTrackInfo, to: MixTrackInfo): number {
  const drop = findDropBeat(to);
  if (drop === null) return 0;
  const di = to.downbeats[0] ?? Math.max(0, Math.min(to.downbeatIndex, to.beatPositions.length - 1));
  return (drop - di) * tempoMultiple(from.bpm, to.bpm);
}

function planDropAlignment(
  type: TransitionType,
  from: MixTrackInfo,
  to: MixTrackInfo,
): { fadeBeats: number; mixInTime: number } | null {
  const cap = DROP_ALIGN_MAX_BEATS[type];
  const drop = findDropBeat(to);
  if (!cap || drop === null) return null;
  const intro = introBeats(from, to);
  const outro = outroBeats(from);
  const beat = 60 / from.bpm;
  const fadeBeats = [64, 32, 16].find((b) =>
    b <= cap && b <= intro && b <= outro && b * beat <= MAX_FADE_S);
  if (!fadeBeats) return null;
  return {
    fadeBeats,
    mixInTime: to.beatPositions[drop - fadeBeats / tempoMultiple(from.bpm, to.bpm)],
  };
}

const DESCRIPTIONS: Record<TransitionType, (from: number, to: number) => string> = {
  'long-blend':        (f, t) => `Long Blend — syncing ${Math.round(f)}→${Math.round(t)} BPM`,
  'tempo-ramp':        (f, t) => `Tempo Ramp — ramping ${Math.round(f)}→${Math.round(t)} BPM`,
  'filter-sweep':      (f, t) => `Filter Sweep — blending ${Math.round(f)}→${Math.round(t)} BPM`,
  'echo-drop':         (f, t) => `Echo Drop — cutting from ${Math.round(f)} to ${Math.round(t)} BPM`,
  'breakdown-bridge':  (f, t) => `Breakdown Bridge — bridging ${Math.round(f)} to ${Math.round(t)} BPM`,
};

export function selectTransition(
  fromTrack: MixTrackInfo & { key?: TrackKey | null },
  toTrack: MixTrackInfo & { key?: TrackKey | null },
): TransitionPlan {
  const relationship = classifyBPMRelationship(fromTrack.bpm, toTrack.bpm);
  const bpmGap = Math.abs(fromTrack.bpm - toTrack.bpm);
  const compat = keyCompatibility(fromTrack.key, toTrack.key);
  const hasIntro = introBeats(fromTrack, toTrack) >= 16;

  let type: TransitionType;

  switch (relationship) {
    case 'same':
    case 'half-double':
      type = compat >= 0.5 ? 'long-blend' : 'filter-sweep';
      break;
    case 'small-gap':
      if (compat >= 0.5) {
        type = hasIntro ? 'tempo-ramp' : 'filter-sweep';
      } else {
        type = hasIntro ? 'filter-sweep' : 'echo-drop';
      }
      break;
    case 'large-gap':
      type = outroBeats(fromTrack) >= 16 ? 'breakdown-bridge' : 'echo-drop';
      break;
  }

  const aligned = planDropAlignment(type, fromTrack, toTrack);
  const beat = 60 / fromTrack.bpm;
  const estimatedDuration = (aligned?.fadeBeats ?? FADE_BEATS[type]) * beat + (type === 'echo-drop' ? 4 : 2);

  const baseDescription = DESCRIPTIONS[type](fromTrack.bpm, toTrack.bpm);
  const bothKeysPresent = fromTrack.key != null && toTrack.key != null;
  const keySuffix = bothKeysPresent
    ? compat >= 0.9
      ? ' · in key'
      : compat < 0.5
        ? ' · key clash'
        : ''
    : '';

  return {
    type,
    relationship,
    bpmGap,
    estimatedDuration,
    fadeBeats: aligned?.fadeBeats,
    mixInTime: aligned?.mixInTime ?? findMixInPoint(toTrack),
    description: baseDescription + keySuffix,
  };
}
