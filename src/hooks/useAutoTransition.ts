import { useEffect, useRef } from 'react';
import { AudioEngine } from '../engine/AudioEngine';
import { useAppStore } from '../stores/useAppStore';
import { selectTransition } from '../engine/TransitionStrategy';
import { findBestMixPoint, findMixInPoint, MixPoint } from '../engine/MixPointFinder';
import { executeTransition } from '../engine/TransitionExecutor';
import { pickNextTrack } from '../engine/TrackSelector';

export function useAutoTransition() {
  const transitioningRef = useRef(false);
  const lastConfidenceRef = useRef(0);
  const mixPointRef = useRef<MixPoint | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const planCacheRef = useRef<{ key: string; plan: ReturnType<typeof selectTransition> } | null>(null);
  const autoQueuedForRef = useRef<string | null>(null);
  const playedRef = useRef<Set<string>>(new Set());
  const justMixedOutRef = useRef<string | null>(null);

  useEffect(() => {
    function tick() {
      const engine = AudioEngine.getInstance();
      const state = useAppStore.getState();
      const now = performance.now();

      if (!transitioningRef.current) {
        for (const deckId of ['A', 'B'] as const) {
          const otherDeck = deckId === 'A' ? 'B' : 'A';
          const deckState = deckId === 'A' ? state.deckA : state.deckB;
          const otherState = otherDeck === 'A' ? state.deckA : state.deckB;

          if (!engine.isPlaying(deckId) || !deckState.track) continue;
          if (engine.isPlaying(otherDeck)) continue;

          const position = engine.getPlaybackPosition(deckId);
          const remaining = deckState.track.duration - position;

          // AI track pick: when the idle deck is empty, queue the most
          // compatible library track before the mix-out point approaches.
          if (!otherState.track || otherState.track.id === justMixedOutRef.current) {
            if (remaining < 90 && autoQueuedForRef.current !== deckState.track.id) {
              playedRef.current.add(deckState.track.id);
              let next = pickNextTrack(deckState.track, state.library, playedRef.current);
              if (next && playedRef.current.has(next.id)) {
                playedRef.current = new Set([deckState.track.id]);
                if (justMixedOutRef.current) playedRef.current.add(justMixedOutRef.current);
                next = pickNextTrack(deckState.track, state.library, playedRef.current);
              }
              if (next?.audioBuffer) {
                autoQueuedForRef.current = deckState.track.id;
                justMixedOutRef.current = null;
                engine.loadTrack(otherDeck, next.audioBuffer, next.gain);
                state.loadTrackToDeck(otherDeck, next);
              }
            }
            if (state.mixMarkers.A !== null || state.mixMarkers.B !== null) {
              state.setMixMarkers({ A: null, B: null });
            }
            continue;
          }

          // Key on both track ids so swapping either deck's track re-plans
          const planKey = `${deckId}:${deckState.track.id}:${otherState.track.id}`;
          if (!planCacheRef.current || planCacheRef.current.key !== planKey) {
            const plan = selectTransition(deckState.track, otherState.track);
            planCacheRef.current = { key: planKey, plan };
            mixPointRef.current = null;

            // Publish planned merge points as soon as the next track is
            // queued, so both waveforms can flag where the mix will start.
            const preview = findBestMixPoint(
              deckState.track,
              plan.estimatedDuration,
              plan.type === 'echo-drop',
            );
            const markers = { A: null as number | null, B: null as number | null };
            markers[deckId] =
              preview?.triggerTime ?? Math.max(0, deckState.track.duration - plan.estimatedDuration - 2);
            markers[otherDeck] = findMixInPoint(otherState.track);
            state.setMixMarkers(markers);
          }

          const plan = planCacheRef.current.plan;

          if (!mixPointRef.current) {
            const point = findBestMixPoint(
              deckState.track,
              plan.estimatedDuration,
              plan.type === 'echo-drop',
            );
            if (point && position >= point.triggerTime - 40) {
              mixPointRef.current = point;
            }
          }

          if (now - lastConfidenceRef.current > 500) {
            lastConfidenceRef.current = now;
            if (mixPointRef.current) {
              const timeUntilTrigger = mixPointRef.current.triggerTime - position;
              if (timeUntilTrigger <= 40 && timeUntilTrigger > 0) {
                const progress = 1 - timeUntilTrigger / 40;
                state.setTransitionConfidence(Math.round(30 + progress * 55));
              }
            } else if (remaining > 60) {
              state.setTransitionConfidence(30);
            }
          }

          const triggerTime = mixPointRef.current?.triggerTime ?? (deckState.track.duration - plan.estimatedDuration - 2);
          if (position >= triggerTime && remaining > 2) {
            transitioningRef.current = true;
            mixPointRef.current = null;
            planCacheRef.current = null;
            playedRef.current.add(deckState.track.id);
            playedRef.current.add(otherState.track.id);
            justMixedOutRef.current = deckState.track.id;

            state.setMixMarkers({ A: null, B: null });
            state.setTransitionConfidence(85);
            state.setActiveTransitionType(plan.type);

            abortRef.current = executeTransition({
              engine,
              fromDeck: deckId,
              toDeck: otherDeck,
              fromTrack: deckState.track,
              toTrack: otherState.track,
              fromSpeed: deckState.speed,
              toSpeed: otherState.speed,
              plan,
              onComplete: () => {
                transitioningRef.current = false;
                abortRef.current = null;
                state.setTransitionConfidence(50);
                state.setActiveTransitionType(null);
              },
              onProgress: (confidence, _message) => {
                state.setTransitionConfidence(confidence);
              },
              setCrossfaderPosition: (pos) => {
                useAppStore.getState().setCrossfaderPosition(pos);
              },
              updateDeck: (deck, updates) => {
                useAppStore.getState().updateDeck(deck, updates);
              },
            });
            break;
          }
        }
      }

    }

    const intervalId = setInterval(tick, 250);
    return () => {
      clearInterval(intervalId);
      abortRef.current?.abort();
    };
  }, []);
}
