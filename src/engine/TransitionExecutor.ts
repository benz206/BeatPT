import { AudioEngine } from './AudioEngine';
import { TransitionPlan, TransitionType, FADE_BEATS, MAX_FADE_S } from './TransitionStrategy';
import { EnergySegment } from './EnergyAnalyzer';
import { EchoOut } from './Effects';

export interface TransitionTrack {
  bpm: number;
  duration: number;
  beatPositions: number[];
  downbeatIndex: number;
  downbeats: number[];
  energySegments: EnergySegment[];
}

export interface TransitionContext {
  engine: AudioEngine;
  fromDeck: 'A' | 'B';
  toDeck: 'A' | 'B';
  fromTrack: TransitionTrack;
  toTrack: TransitionTrack;
  fromSpeed: number;
  toSpeed: number;
  plan: TransitionPlan;
  onComplete: () => void;
  onProgress: (confidence: number, message: string) => void;
  setCrossfaderPosition: (pos: number) => void;
  updateDeck: (
    deck: 'A' | 'B',
    updates: {
      isPlaying?: boolean;
      currentTime?: number;
      speed?: number;
      eq?: { low: number; mid: number; high: number };
    },
  ) => void;
}

const TICK_MS = 100;
const TICK_S = TICK_MS / 1000;

function ramp(signal: AbortSignal, durationS: number, onStep: (t: number) => void): Promise<void> {
  return new Promise((resolve) => {
    const steps = Math.max(1, Math.round((durationS * 1000) / TICK_MS));
    let step = 0;
    const id = setInterval(() => {
      step++;
      onStep(step / steps);
      if (step >= steps) {
        clearInterval(id);
        resolve();
      }
    }, TICK_MS);
    signal.addEventListener('abort', () => { clearInterval(id); resolve(); }, { once: true });
  });
}

// Abortable wait that resolves after durationS or as soon as the signal fires.
function sleep(signal: AbortSignal, durationS: number): Promise<void> {
  return new Promise((resolve) => {
    if (durationS <= 0) { resolve(); return; }
    const id = setTimeout(resolve, durationS * 1000);
    signal.addEventListener('abort', () => { clearTimeout(id); resolve(); }, { once: true });
  });
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}

// Full band kill for handoffs — deeper than the UI's -12 dB knob range.
const BAND_KILL = -26;

// EQ setter bound to a transition: writes the engine and mirrors the values
// into the store so the deck knobs animate with the mix.
function makeEQSetter(ctx: TransitionContext) {
  const { engine } = ctx;
  const cache: Record<'A' | 'B', { low: number; mid: number; high: number }> = {
    A: { low: engine.getEQ('A', 'low'), mid: engine.getEQ('A', 'mid'), high: engine.getEQ('A', 'high') },
    B: { low: engine.getEQ('B', 'low'), mid: engine.getEQ('B', 'mid'), high: engine.getEQ('B', 'high') },
  };
  return (deck: 'A' | 'B', band: 'low' | 'mid' | 'high', value: number, rampS?: number): void => {
    engine.setEQ(deck, band, value, rampS);
    cache[deck][band] = Math.max(-26, Math.min(12, value));
    ctx.updateDeck(deck, { eq: { ...cache[deck] } });
  };
}

// Rate that matches the incoming track's tempo to the outgoing deck's effective
// tempo, treating half/double BPM as equivalent so the correction stays small.
// Also used by the manual sync button.
export function computeMatchRate(fromBPM: number, fromSpeed: number, toBPM: number): number {
  const target = fromBPM * fromSpeed;
  let best = 1;
  let bestErr = Infinity;
  for (const mult of [0.5, 1, 2]) {
    const rate = target / (toBPM * mult);
    const err = Math.abs(Math.log(rate));
    if (err < bestErr) {
      bestErr = err;
      best = rate;
    }
  }
  return Math.max(0.5, Math.min(2, best));
}

// Average beat interval, used to extrapolate past the ends of the tracked grid.
function avgBeat(track: TransitionTrack): number {
  return 60 / track.bpm;
}

// Index of the first beat at or after `position`, via binary search. Returns
// beatPositions.length when `position` is past the last tracked beat.
function beatIndexAtOrAfter(beats: number[], position: number): number {
  let lo = 0;
  let hi = beats.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (beats[mid] < position) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Time of the last beat at or before `position`. Beyond the array ends the grid
// is extrapolated with the average beat interval.
function beatBefore(track: TransitionTrack, position: number): number {
  const beats = track.beatPositions;
  if (beats.length === 0) return position;
  const i = beatIndexAtOrAfter(beats, position);
  if (i === 0) {
    const dt = beats[0] - position;
    return beats[0] - Math.ceil(dt / avgBeat(track)) * avgBeat(track);
  }
  if (beats[i] === position) return position;
  if (i >= beats.length) {
    const last = beats[beats.length - 1];
    return last + Math.floor((position - last) / avgBeat(track)) * avgBeat(track);
  }
  return beats[i - 1];
}

// Time of the first beat strictly after `position`. Extrapolated past the ends.
function beatAfter(track: TransitionTrack, position: number): number {
  const beats = track.beatPositions;
  if (beats.length === 0) return position + avgBeat(track);
  const i = beatIndexAtOrAfter(beats, position);
  if (i < beats.length && beats[i] > position) return beats[i];
  if (i >= beats.length) {
    const last = beats[beats.length - 1];
    return last + (Math.floor((position - last) / avgBeat(track)) + 1) * avgBeat(track);
  }
  // beats[i] === position: take the next one (extrapolating if it's the last)
  if (i + 1 < beats.length) return beats[i + 1];
  return beats[i] + avgBeat(track);
}

// Time of the next bar boundary: a beat whose array index ≡ downbeatIndex (mod 4)
// and that lands more than 50 ms ahead. Falls back to the next beat when there
// aren't enough tracked beats to know where bars sit.
function nextBarTime(track: TransitionTrack, position: number): number {
  const beats = track.beatPositions;
  if (beats.length < 4) return beatAfter(track, position);
  const { downbeats } = track;
  if (downbeats.length > 0) {
    for (const i of downbeats) {
      if (beats[i] > position + 0.05) return beats[i];
    }
    const lastDownbeat = beats[downbeats[downbeats.length - 1]];
    const bar = 4 * avgBeat(track);
    return lastDownbeat + (Math.floor((position + 0.05 - lastDownbeat) / bar) + 1) * bar;
  }
  const target = ((track.downbeatIndex % 4) + 4) % 4;
  const start = beatIndexAtOrAfter(beats, position + 0.05);
  for (let i = start; i < beats.length; i++) {
    if (i % 4 === target && beats[i] > position + 0.05) return beats[i];
  }
  // Past the last bar: extrapolate one bar at a time from the last bar beat.
  let lastBar = -1;
  for (let i = beats.length - 1; i >= 0; i--) {
    if (i % 4 === target) { lastBar = beats[i]; break; }
  }
  if (lastBar < 0) return beatAfter(track, position);
  const bar = 4 * avgBeat(track);
  return lastBar + (Math.floor((position + 0.05 - lastBar) / bar) + 1) * bar;
}

// Map a phase difference to [-0.5, 0.5) so corrections always take the short way.
function wrapPhase(e: number): number {
  return e - Math.round(e);
}

// Continuous beat coordinate (beat index + intra-beat fraction) at a position,
// extrapolated past the tracked grid with the average interval. Comparing these
// (scaled by the tempo multiple) keeps phase error well-defined even when the
// decks are matched at half/double time.
function continuousBeatAt(track: TransitionTrack, position: number): number {
  const beats = track.beatPositions;
  if (beats.length === 0) return position / avgBeat(track);
  const prev = beatBefore(track, position);
  const next = beatAfter(track, position);
  const span = next - prev;
  const frac = span > 0 ? (position - prev) / span : 0;
  let idx: number;
  if (prev < beats[0]) {
    idx = Math.round((prev - beats[0]) / avgBeat(track));
  } else if (prev > beats[beats.length - 1]) {
    idx = beats.length - 1 + Math.round((prev - beats[beats.length - 1]) / avgBeat(track));
  } else {
    idx = beatIndexAtOrAfter(beats, prev);
  }
  return idx + frac;
}

// Start the incoming deck at its phrase-aligned mix-in point, scheduled on the
// AudioContext clock so it lands exactly on the outgoing deck's next bar (or beat
// for the snappy echo cut). Returns the wall-clock delay until it sounds.
function scheduleIncoming(ctx: TransitionContext, rate: number, alignToBar: boolean): number {
  const { engine, fromDeck, toDeck, fromTrack, fromSpeed } = ctx;

  const mixIn = ctx.plan.mixInTime;
  const fromPos = engine.getPlaybackPosition(fromDeck);
  const target = alignToBar ? nextBarTime(fromTrack, fromPos) : beatAfter(fromTrack, fromPos);
  const dtWall = Math.max(0, (target - fromPos) / fromSpeed);

  engine.setPlaybackRate(toDeck, rate);
  engine.playAt(toDeck, mixIn, engine.getContext().currentTime + dtWall);
  ctx.updateDeck(toDeck, { isPlaying: true, currentTime: mixIn, speed: rate });
  return dtWall;
}

// Move the crossfader fully onto the outgoing deck before the new track starts
async function parkCrossfader(ctx: TransitionContext, signal: AbortSignal, fromSide: number): Promise<void> {
  const { engine } = ctx;
  const start = engine.getCrossfaderValue();
  if (Math.abs(start - fromSide) <= 0.01) return;
  await ramp(signal, 0.8, (t) => {
    const pos = start + (fromSide - start) * t;
    engine.setCrossfader(pos, TICK_S);
    ctx.setCrossfaderPosition(pos);
  });
}

interface BlendOpts {
  tempoMatch: boolean;
  inHighCut: number;  // dB the incoming highs start below their setting until the high handoff
  inMidCut: number;   // same for the incoming mids
}

const BLEND_OPTS: Record<Exclude<TransitionType, 'echo-drop'>, BlendOpts> = {
  'long-blend': { tempoMatch: true, inHighCut: 4, inMidCut: 3 },
  'tempo-ramp': { tempoMatch: true, inHighCut: 4, inMidCut: 3 },
  'filter-sweep': { tempoMatch: true, inHighCut: 8, inMidCut: 4 },
  'breakdown-bridge': { tempoMatch: false, inHighCut: 4, inMidCut: 6 },
};

export function executeTransition(ctx: TransitionContext): AbortController {
  const controller = new AbortController();
  if (ctx.plan.type === 'echo-drop') {
    runEchoCut(ctx, controller.signal);
  } else {
    runBlend(ctx, controller.signal, BLEND_OPTS[ctx.plan.type]);
  }
  return controller;
}

async function runBlend(ctx: TransitionContext, signal: AbortSignal, opts: BlendOpts): Promise<void> {
  const { engine, fromDeck, toDeck, fromTrack, toTrack, fromSpeed, toSpeed } = ctx;

  const rate = opts.tempoMatch ? computeMatchRate(fromTrack.bpm, fromSpeed, toTrack.bpm) : toSpeed;
  const wallBeat = 60 / (fromTrack.bpm * fromSpeed);
  const tempoRamp = ctx.plan.type === 'tempo-ramp';
  const plannedS = (ctx.plan.fadeBeats ?? FADE_BEATS[ctx.plan.type]) * wallBeat
    * (tempoRamp ? 2 * rate / (rate + toSpeed) : 1);
  const fadeS = Math.min(ctx.plan.fadeBeats ? MAX_FADE_S : 24, Math.max(5, plannedS));

  const savedFromLow = engine.getEQ(fromDeck, 'low');
  const savedFromMid = engine.getEQ(fromDeck, 'mid');
  const savedFromHigh = engine.getEQ(fromDeck, 'high');
  const savedToLow = engine.getEQ(toDeck, 'low');
  const savedToMid = engine.getEQ(toDeck, 'mid');
  const savedToHigh = engine.getEQ(toDeck, 'high');

  const setEQ = makeEQSetter(ctx);

  // Single idempotent teardown: restore both decks' EQs and leave the rates sane.
  // `withRate` is false when the caller already brought toDeck to toSpeed itself.
  let restored = false;
  const restore = (withRate: boolean): void => {
    if (restored) return;
    restored = true;
    setEQ(fromDeck, 'low', savedFromLow, 0.25);
    setEQ(fromDeck, 'mid', savedFromMid, 0.25);
    setEQ(fromDeck, 'high', savedFromHigh, 0.25);
    setEQ(toDeck, 'low', savedToLow, 0.25);
    setEQ(toDeck, 'mid', savedToMid, 0.25);
    setEQ(toDeck, 'high', savedToHigh, 0.25);
    if (withRate) {
      if (Math.abs(engine.getPlaybackRate(toDeck) - toSpeed) > 0.002) {
        engine.setPlaybackRate(toDeck, toSpeed, 2);
      }
      engine.setPlaybackRate(fromDeck, fromSpeed);
      ctx.updateDeck(toDeck, { speed: toSpeed });
    }
  };

  const fromSide = fromDeck === 'A' ? -1 : 1;
  const toSide = -fromSide;
  await parkCrossfader(ctx, signal, fromSide);
  if (signal.aborted) { restore(true); return; }

  // Incoming starts beat-aligned and tempo-matched, with its bass out of the
  // way and its mids/highs pulled back so it eases in rather than slamming in
  const inMidStart = Math.max(-12, savedToMid - opts.inMidCut);
  const inHighStart = Math.max(-12, savedToHigh - opts.inHighCut);
  setEQ(toDeck, 'low', BAND_KILL);
  setEQ(toDeck, 'mid', inMidStart);
  setEQ(toDeck, 'high', inHighStart);
  const dtWall = scheduleIncoming(ctx, rate, true);
  ctx.onProgress(86, 'Beatmatched...');

  // Hold the fade until the scheduled incoming deck actually sounds.
  await sleep(signal, dtWall);
  if (signal.aborted) { restore(true); return; }

  // For tempo-ramp the matched start rate glides to the incoming track's own
  // tempo across the fade; every other type holds a constant matched rate.
  const rate0 = rate;
  const baseRate = (t: number): number =>
    tempoRamp ? rate0 + (toSpeed - rate0) * smoothstep(t) : rate;

  // Tempo multiple the match chose (0.5/1/2): scales the incoming deck's beat
  // count so half/double-time blends compare like-for-like beats.
  const nominalMult = (fromTrack.bpm * fromSpeed) / (toTrack.bpm * rate);
  const syncMult = [0.5, 1, 2].reduce((a, b) =>
    Math.abs(Math.log(nominalMult / b)) < Math.abs(Math.log(nominalMult / a)) ? b : a);

  // Bass swaps in one quick move on the bar nearest mid-fade, where the
  // equal-power crossfader holds both decks at matched gain — the low end
  // hands over at constant level instead of sagging through a slow crossfade,
  // and the two basslines never stack. The fade starts on a bar boundary, so
  // whole bars from the fade start land on bars.
  const barS = 4 * wallBeat;
  const swapStartS = Math.min(0.7 * fadeS, Math.max(0.3 * fadeS, Math.round(fadeS / 2 / barS) * barS));
  const swapDurS = Math.min(0.5, Math.max(0.15, 0.5 * wallBeat));

  await ramp(signal, fadeS, (t) => {
    const pos = fromSide + (toSide - fromSide) * smoothstep(t);
    engine.setCrossfader(pos, TICK_S);
    ctx.setCrossfaderPosition(pos);

    // Mids/highs ride the equal-power crossfader itself, which keeps each
    // band's total level constant; EQ only shapes the edges. Crossfading the
    // EQs against each other mid-fade multiplied with the fader attenuation
    // and dropped each band ~10 dB at the midpoint of its swap window.
    // Incoming: release the ease-in trim early, while the outgoing deck
    // still dominates the fader.
    const rel = smoothstep(clamp01((t - 0.05) / 0.4));
    setEQ(toDeck, 'high', inHighStart + (savedToHigh - inHighStart) * rel, TICK_S);
    setEQ(toDeck, 'mid', inMidStart + (savedToMid - inMidStart) * rel, TICK_S);

    // Outgoing: highs then mids wash out only late, once the fader has
    // already pulled the deck down and the kill costs under 1 dB.
    const hiOut = smoothstep(clamp01((t - 0.6) / 0.3));
    const midOut = smoothstep(clamp01((t - 0.7) / 0.3));
    setEQ(fromDeck, 'high', savedFromHigh + (BAND_KILL - savedFromHigh) * hiOut, TICK_S);
    setEQ(fromDeck, 'mid', savedFromMid + (BAND_KILL - savedFromMid) * midOut, TICK_S);

    // Bass: fast equal-power swap (sin/cos in linear gain, not dB-linear).
    const w = clamp01((t * fadeS - swapStartS) / swapDurS);
    const inLow = w <= 0 ? BAND_KILL
      : Math.max(BAND_KILL, savedToLow + 20 * Math.log10(Math.sin(w * Math.PI / 2)));
    const outLow = w >= 1 ? BAND_KILL
      : Math.max(BAND_KILL, savedFromLow + 20 * Math.log10(Math.cos(w * Math.PI / 2)));
    setEQ(toDeck, 'low', inLow, TICK_S);
    setEQ(fromDeck, 'low', outLow, TICK_S);

    const target = baseRate(t);
    if (tempoRamp) {
      // Glide the outgoing deck with the incoming one so they stay matched while
      // the matched tempo bends toward the incoming track's own tempo.
      engine.setPlaybackRate(fromDeck, fromSpeed * target / rate0, TICK_S);
      engine.setPlaybackRate(toDeck, target, TICK_S);
    } else if (opts.tempoMatch) {
      // Phase-lock: ride the incoming pitch by up to ±0.4% to pull its beat grid
      // back into alignment with the outgoing deck's.
      const phaseErr = wrapPhase(
        continuousBeatAt(fromTrack, engine.getPlaybackPosition(fromDeck)) -
        continuousBeatAt(toTrack, engine.getPlaybackPosition(toDeck)) * syncMult
      );
      const correction = Math.max(-0.004, Math.min(0.004, 0.08 * phaseErr));
      engine.setPlaybackRate(toDeck, target * (1 + correction), TICK_S);
    }

    ctx.onProgress(Math.round(86 + t * 9), 'Blending...');
  });
  if (signal.aborted) { restore(true); return; }

  engine.stop(fromDeck);
  ctx.updateDeck(fromDeck, { isPlaying: false, currentTime: 0 });

  if (tempoRamp) {
    // The incoming deck has already glided to ~toSpeed; snap off any residual
    // sync correction and reset the stopped outgoing deck. No post-blend ease.
    engine.setPlaybackRate(toDeck, toSpeed);
    engine.setPlaybackRate(fromDeck, fromSpeed);
    restore(false);
    ctx.updateDeck(toDeck, { speed: toSpeed });
  } else if (Math.abs(engine.getPlaybackRate(toDeck) - toSpeed) > 0.002) {
    // Ease the new track back to its own tempo, slowly enough not to hear the
    // bend. Start from where phase-locking left the rate, not the nominal match.
    const from = engine.getPlaybackRate(toDeck);
    await ramp(signal, 12, (t) => {
      const s = from + (toSpeed - from) * smoothstep(t);
      engine.setPlaybackRate(toDeck, s, TICK_S);
      ctx.updateDeck(toDeck, { speed: s });
    });
    if (signal.aborted) { restore(true); return; }
    engine.setPlaybackRate(toDeck, toSpeed);
    engine.setPlaybackRate(fromDeck, fromSpeed);
    restore(false);
    ctx.updateDeck(toDeck, { speed: toSpeed });
  } else {
    // Within tolerance of toSpeed already — snap off any residual sync correction.
    engine.setPlaybackRate(toDeck, toSpeed);
    engine.setPlaybackRate(fromDeck, fromSpeed);
    restore(false);
    ctx.updateDeck(toDeck, { speed: toSpeed });
  }
  ctx.onComplete();
}

// Quick cut: echo tail on the outgoing deck while the new track slams in on the
// next beat at its own tempo. No tempo match — used for large BPM gaps.
async function runEchoCut(ctx: TransitionContext, signal: AbortSignal): Promise<void> {
  const { engine, fromDeck, toDeck, fromTrack, fromSpeed, toSpeed } = ctx;

  const wallBeat = 60 / (fromTrack.bpm * fromSpeed);
  const fadeS = Math.min(4, Math.max(1.5, FADE_BEATS['echo-drop'] * wallBeat));

  const setEQ = makeEQSetter(ctx);
  const savedLow = engine.getEQ(fromDeck, 'low');
  const savedHigh = engine.getEQ(fromDeck, 'high');
  const restoreEQ = (): void => {
    setEQ(fromDeck, 'low', savedLow, 0.25);
    setEQ(fromDeck, 'high', savedHigh, 0.25);
  };

  const fromSide = fromDeck === 'A' ? -1 : 1;
  const toSide = -fromSide;
  await parkCrossfader(ctx, signal, fromSide);
  if (signal.aborted) return;

  // The echo's wet path joins after the crossfader (effects bus), so its tail
  // rings out while the fader moves to the incoming deck. Delay time tracks
  // the audible tempo, not the file's nominal BPM.
  const echo = new EchoOut();
  echo.apply(engine.getDeckOutputNode(fromDeck), fromTrack.bpm * fromSpeed, engine.getContext(), engine.getEffectsBus());
  signal.addEventListener('abort', () => echo.remove(), { once: true });

  // Snappy cut: align to the next beat, not the next bar.
  const dtWall = scheduleIncoming(ctx, toSpeed, false);
  ctx.onProgress(88, 'Echo out...');

  // Start the fade exactly when the incoming deck sounds.
  await sleep(signal, dtWall);
  if (signal.aborted) return;

  await ramp(signal, fadeS, (t) => {
    const pos = fromSide + (toSide - fromSide) * smoothstep(t);
    engine.setCrossfader(pos, TICK_S);
    ctx.setCrossfaderPosition(pos);

    // Outgoing dry bass ducks out fast so it never stacks with the incoming
    // drop; highs roll off across the fade. The echo tail taps pre-EQ, so it
    // keeps ringing at full bandwidth.
    setEQ(fromDeck, 'low', savedLow + (BAND_KILL - savedLow) * smoothstep(Math.min(1, t / 0.5)), TICK_S);
    setEQ(fromDeck, 'high', savedHigh + (BAND_KILL - savedHigh) * smoothstep(t), TICK_S);

    ctx.onProgress(Math.round(88 + t * 7), 'Echo drop...');
  });
  if (signal.aborted) { restoreEQ(); return; }

  engine.stop(fromDeck);
  restoreEQ();
  ctx.updateDeck(fromDeck, { isPlaying: false, currentTime: 0 });
  ctx.onComplete();
}
