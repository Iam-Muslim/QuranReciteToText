import { ref, type Ref } from 'vue';
import type WaveSurfer from 'wavesurfer.js';
import { projectStore } from '../services/projectStore';
import type { AlignedWord, TimelineSegmentItem } from '../types/aligner';

export interface SharedDivider {
  id: string;
  segmentId: string;
  leftIndex: number;
  rightIndex: number;
  leftWord: AlignedWord;
  rightWord: AlignedWord;
  time: number;
}

export function useTimelineDrag(
  getWaveSurfer: () => WaveSurfer | null,
  zoomLevel: Ref<number>,
  duration: Ref<number>,
  totalTimelineWidth: Ref<number>,
  viewportClientWidth: Ref<number>,
  scrollbarThumbWidth: Ref<number>,
  scrollbarTrack: Ref<HTMLElement | null>,
  setTimelineScroll: (targetScroll: number) => void,
  adjustZoom: (delta: number, clientX?: number) => void,
  /** Called when the user scrolls/zooms by hand, so playback follow can step back. */
  onManualScroll: () => void = () => {}
) {
  const isPanning = ref(false);
  const activeDraggingDividerId = ref<string | null>(null);
  const activeDraggingBoundary = ref<{ id: string; edge: 'start' | 'end'; time: number } | null>(null);

  let inertiaRafId: number | null = null;
  function stopMomentum() {
    if (inertiaRafId !== null) {
      cancelAnimationFrame(inertiaRafId);
      inertiaRafId = null;
    }
  }

  function startMomentum(initialVelocityPxPerMs: number) {
    stopMomentum();
    let velocity = initialVelocityPxPerMs;
    if (Math.abs(velocity) < 0.08) return;

    let lastTime = performance.now();
    const step = (now: number) => {
      const ws = getWaveSurfer();
      if (!ws) {
        inertiaRafId = null;
        return;
      }
      const dt = Math.min(32, Math.max(1, now - lastTime));
      lastTime = now;

      const maxScroll = Math.max(0, totalTimelineWidth.value - viewportClientWidth.value);
      const current = ws.getScroll();
      const next = Math.max(0, Math.min(maxScroll, current + velocity * dt));

      setTimelineScroll(next);

      if (next <= 0 || next >= maxScroll) {
        inertiaRafId = null;
        return;
      }

      // Exponential friction matched to 60fps CapCut coasting (~0.92 per 16ms frame)
      velocity *= Math.pow(0.92, dt / 16);
      if (Math.abs(velocity) < 0.03) {
        inertiaRafId = null;
        return;
      }
      inertiaRafId = requestAnimationFrame(step);
    };

    inertiaRafId = requestAnimationFrame(step);
  }

  function getClientX(e: PointerEvent | MouseEvent | TouchEvent): number {
    if ('touches' in e && e.touches.length > 0) return e.touches[0].clientX;
    if ('changedTouches' in e && e.changedTouches.length > 0) return e.changedTouches[0].clientX;
    return (e as MouseEvent).clientX ?? 0;
  }

  /**
   * Unified Pointer Capture + rAF-coalesced drag loop.
   * Ensures at most one layout/store update per display frame (zero 240Hz main-thread stalls).
   */
  function listenPointerDrag(
    e: PointerEvent | MouseEvent | TouchEvent,
    onMove: (clientX: number) => void,
    onEnd: () => void,
    options: { suspendAudit?: boolean } = {}
  ) {
    stopMomentum();
    const isPointerEvt = typeof PointerEvent !== 'undefined' && e instanceof PointerEvent;
    const pointerId = isPointerEvt ? e.pointerId : null;
    const captureEl = isPointerEvt ? (e.currentTarget as HTMLElement | null) : null;

    if (captureEl && pointerId !== null) {
      try {
        captureEl.setPointerCapture(pointerId);
      } catch {
        // ignore if element is detached
      }
    }

    if (options.suspendAudit) {
      projectStore.setAuditSuspended(true);
    }

    let rafId: number | null = null;
    let latestX = getClientX(e);

    const flushMove = () => {
      rafId = null;
      onMove(latestX);
    };

    const scheduleMove = (clientX: number) => {
      latestX = clientX;
      if (rafId === null) {
        rafId = requestAnimationFrame(flushMove);
      }
    };

    const onPointerMove = (evt: PointerEvent) => {
      if (pointerId !== null && evt.pointerId !== pointerId) return;
      scheduleMove(evt.clientX);
    };
    const onMouseMove = (evt: MouseEvent) => scheduleMove(evt.clientX);
    const onTouchMove = (evt: TouchEvent) => scheduleMove(getClientX(evt));

    let finished = false;
    const endHandler = (evt?: Event) => {
      if (finished) return;
      if (evt && isPointerEvt && typeof PointerEvent !== 'undefined' && evt instanceof PointerEvent) {
        if (pointerId !== null && evt.pointerId !== pointerId) return;
      }
      finished = true;

      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
        onMove(latestX);
      }

      if (captureEl && pointerId !== null) {
        try {
          if (captureEl.hasPointerCapture(pointerId)) {
            captureEl.releasePointerCapture(pointerId);
          }
        } catch {
          // ignore
        }
      }

      if (isPointerEvt) {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', endHandler);
        window.removeEventListener('pointercancel', endHandler);
      } else {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('touchmove', onTouchMove);
        window.removeEventListener('mouseup', endHandler);
        window.removeEventListener('touchend', endHandler);
        window.removeEventListener('touchcancel', endHandler);
      }

      if (options.suspendAudit) {
        projectStore.setAuditSuspended(false);
      }
      onEnd();
    };

    if (isPointerEvt) {
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', endHandler);
      window.addEventListener('pointercancel', endHandler);
    } else {
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('touchmove', onTouchMove, { passive: true });
      window.addEventListener('mouseup', endHandler);
      window.addEventListener('touchend', endHandler);
      window.addEventListener('touchcancel', endHandler);
    }
  }

  // Shared-Vertex Divider Drag Handler
  function startDragDivider(divider: SharedDivider, e: PointerEvent | MouseEvent | TouchEvent) {
    activeDraggingDividerId.value = divider.id;
    const startX = getClientX(e);
    const initialTime = divider.time;
    const leftStart = divider.leftWord.start;
    const rightEnd = divider.rightWord.end;

    let minTime = Number((leftStart + 0.02).toFixed(3));
    let maxTime = Number((rightEnd - 0.02).toFixed(3));

    if (minTime > initialTime) minTime = initialTime;
    if (maxTime < initialTime) maxTime = initialTime;
    if (maxTime < minTime) maxTime = minTime;

    listenPointerDrag(
      e,
      (currentX) => {
        const deltaPx = currentX - startX;
        const deltaTime = deltaPx / zoomLevel.value;
        const rawTime = initialTime + deltaTime;
        const clampedTime = Number(Math.max(minTime, Math.min(maxTime, rawTime)).toFixed(3));

        divider.leftWord.end = clampedTime;
        divider.rightWord.start = clampedTime;
        divider.leftWord.is_edited = true;
        divider.rightWord.is_edited = true;
        divider.time = clampedTime;
      },
      () => {
        activeDraggingDividerId.value = null;
        projectStore.updateAyahBounds(divider.leftWord.location);

        const finalTime = divider.leftWord.end;
        if (Math.abs(finalTime - initialTime) > 0.001) {
          projectStore.recordDividerHistory(
            divider.leftWord,
            divider.rightWord,
            initialTime,
            initialTime,
            finalTime
          );
        }
      },
      { suspendAudit: true }
    );
  }

  function isWordBoundaryStart(_seg: TimelineSegmentItem, w: AlignedWord, wIdx: number): boolean {
    if (wIdx === 0) return true;
    const prev = _seg.words[wIdx - 1];
    return (w.start - prev.end) > 0.01;
  }

  function isWordBoundaryEnd(seg: TimelineSegmentItem, w: AlignedWord, wIdx: number): boolean {
    if (wIdx === seg.words.length - 1) return true;
    const next = seg.words[wIdx + 1];
    return (next.start - w.end) > 0.01;
  }

  function startDragWordBoundary(
    seg: TimelineSegmentItem,
    w: AlignedWord,
    wIdx: number,
    edge: 'start' | 'end',
    e: PointerEvent | MouseEvent | TouchEvent
  ) {
    const boundaryId = `${seg.id}_${wIdx}`;
    const startX = getClientX(e);
    const initialTime = edge === 'start' ? w.start : w.end;
    activeDraggingBoundary.value = { id: boundaryId, edge, time: initialTime };

    let minTime: number;
    let maxTime: number;

    if (edge === 'start') {
      maxTime = Number((w.end - 0.02).toFixed(3));
      if (wIdx === 0) {
        let prevLimit = 0;
        for (const s of projectStore.activeSegments.value) {
          if (s.id !== seg.id && s.end < initialTime) {
            if (s.end > prevLimit) prevLimit = s.end;
          }
        }
        minTime = Number(prevLimit.toFixed(3));
      } else {
        minTime = Number(seg.words[wIdx - 1].end.toFixed(3));
      }

      if (minTime > initialTime) minTime = initialTime;
      if (maxTime < minTime) maxTime = minTime;
    } else {
      minTime = Number((w.start + 0.02).toFixed(3));
      if (wIdx === seg.words.length - 1) {
        let nextLimit = duration.value > 0 ? duration.value : 999999;
        for (const s of projectStore.activeSegments.value) {
          if (s.id !== seg.id && s.start > initialTime) {
            if (s.start < nextLimit) nextLimit = s.start;
          }
        }
        maxTime = Number(nextLimit.toFixed(3));
      } else {
        maxTime = Number(seg.words[wIdx + 1].start.toFixed(3));
      }

      if (maxTime < initialTime) maxTime = initialTime;
      if (minTime > maxTime) minTime = maxTime;
    }

    listenPointerDrag(
      e,
      (currentX) => {
        const deltaPx = currentX - startX;
        const deltaTime = deltaPx / zoomLevel.value;
        const rawTime = initialTime + deltaTime;
        const clampedTime = Number(Math.max(minTime, Math.min(maxTime, rawTime)).toFixed(3));

        if (edge === 'start') {
          w.start = clampedTime;
          if (wIdx === 0) {
            seg.start = clampedTime;
          }
        } else {
          w.end = clampedTime;
          if (wIdx === seg.words.length - 1) {
            seg.end = clampedTime;
          }
        }
        w.is_edited = true;
        if (activeDraggingBoundary.value) {
          activeDraggingBoundary.value.time = clampedTime;
        }
      },
      () => {
        activeDraggingBoundary.value = null;
        projectStore.updateAyahBounds(w.location);

        const finalTime = edge === 'start' ? w.start : w.end;
        if (Math.abs(finalTime - initialTime) > 0.001) {
          projectStore.recordWordBoundaryHistory(w, edge, initialTime, finalTime);
        }
      },
      { suspendAudit: true }
    );
  }

  function startDragSegmentBoundary(seg: TimelineSegmentItem, edge: 'start' | 'end', e: PointerEvent | MouseEvent | TouchEvent) {
    if (!seg.words || seg.words.length === 0) return;
    const targetWord = edge === 'start' ? seg.words[0] : seg.words[seg.words.length - 1];
    const initialTime = edge === 'start' ? targetWord.start : targetWord.end;
    activeDraggingBoundary.value = { id: seg.id, edge, time: initialTime };

    let minTime: number;
    let maxTime: number;

    if (edge === 'start') {
      maxTime = Number((targetWord.end - 0.02).toFixed(3));
      let prevLimit = 0;
      for (const s of projectStore.activeSegments.value) {
        if (s.id !== seg.id && s.end < initialTime) {
          if (s.end > prevLimit) prevLimit = s.end;
        }
      }
      minTime = Number(prevLimit.toFixed(3));
      if (minTime > initialTime) minTime = initialTime;
      if (maxTime < minTime) maxTime = minTime;
    } else {
      minTime = Number((targetWord.start + 0.02).toFixed(3));
      let nextLimit = duration.value > 0 ? duration.value : 999999;
      for (const s of projectStore.activeSegments.value) {
        if (s.id !== seg.id && s.start > initialTime) {
          if (s.start < nextLimit) nextLimit = s.start;
        }
      }
      maxTime = Number(nextLimit.toFixed(3));
      if (maxTime < initialTime) maxTime = initialTime;
      if (minTime > maxTime) minTime = maxTime;
    }

    const startX = getClientX(e);

    listenPointerDrag(
      e,
      (currentX) => {
        const deltaPx = currentX - startX;
        const deltaTime = deltaPx / zoomLevel.value;
        const rawTime = initialTime + deltaTime;
        const clampedTime = Number(Math.max(minTime, Math.min(maxTime, rawTime)).toFixed(3));

        if (edge === 'start') {
          targetWord.start = clampedTime;
          seg.start = clampedTime;
        } else {
          targetWord.end = clampedTime;
          seg.end = clampedTime;
        }
        targetWord.is_edited = true;
        if (activeDraggingBoundary.value) {
          activeDraggingBoundary.value.time = clampedTime;
        }
      },
      () => {
        activeDraggingBoundary.value = null;
        projectStore.updateAyahBounds(targetWord.location);

        const finalTime = edge === 'start' ? targetWord.start : targetWord.end;
        if (Math.abs(finalTime - initialTime) > 0.001) {
          projectStore.recordWordBoundaryHistory(targetWord, edge, initialTime, finalTime);
        }
      },
      { suspendAudit: true }
    );
  }

  /**
   * Unified timeline horizontal pan (middle-mouse, Alt+drag, and single-finger
   * swipe across Ayah/Word lanes on touchscreens/Android Web with momentum glide).
   */
  let suppressNextTapClick = false;
  function consumeSuppressedTap(): boolean {
    if (!suppressNextTapClick) return false;
    suppressNextTapClick = false;
    return true;
  }

  function handleTimelinePointerDown(e: PointerEvent) {
    stopMomentum();
    const ws = getWaveSurfer();
    if (!ws || !e.isPrimary) return;

    const target = e.target as HTMLElement | null;
    if (target?.closest('.word-boundary-handle, .ayah-edge-handle, .shared-divider-handle, .timeline-scrollbar-track, button')) {
      return;
    }

    const isMousePan = e.pointerType === 'mouse' && (e.button === 1 || (e.button === 0 && e.altKey));
    const isTouchLaneSwipe = e.pointerType !== 'mouse' && Boolean(target?.closest('.track-viewport'));
    if (!isMousePan && !isTouchLaneSwipe) return;

    if (isMousePan) e.preventDefault();

    const startX = e.clientX;
    const startY = e.clientY;
    const initialScroll = ws.getScroll();
    const maxScroll = Math.max(0, totalTimelineWidth.value - viewportClientWidth.value);

    let engaged = isMousePan;
    let rafId: number | null = null;
    let latestX = startX;
    let lastSampleX = startX;
    let lastSampleAt = performance.now();
    let velocityPxPerMs = 0;

    if (engaged) {
      isPanning.value = true;
      onManualScroll();
    }

    const commitPan = () => {
      rafId = null;
      const deltaX = latestX - startX;
      const targetScroll = Math.max(0, Math.min(maxScroll, initialScroll - deltaX));
      setTimelineScroll(targetScroll);
    };

    const onMove = (moveEvt: PointerEvent) => {
      if (moveEvt.pointerId !== e.pointerId) return;
      if (initialPinchDistance > 0) {
        cleanupPan();
        return;
      }

      const dx = moveEvt.clientX - startX;
      const dy = moveEvt.clientY - startY;

      if (!engaged) {
        // Disambiguate vertical scroll vs horizontal timeline swipe immediately at 6px
        if (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx)) {
          cleanupPan();
          return;
        }
        if (Math.abs(dx) < 6) return;
        engaged = true;
        isPanning.value = true;
        suppressNextTapClick = true;
        onManualScroll();
        const captureTarget = e.currentTarget as HTMLElement | null;
        if (captureTarget) {
          try {
            captureTarget.setPointerCapture(e.pointerId);
          } catch {
            // ignore
          }
        }
      }

      const now = performance.now();
      const dt = now - lastSampleAt;
      if (dt > 0) {
        const instantVel = -(moveEvt.clientX - lastSampleX) / dt;
        velocityPxPerMs = 0.65 * instantVel + 0.35 * velocityPxPerMs;
        lastSampleX = moveEvt.clientX;
        lastSampleAt = now;
      }

      latestX = moveEvt.clientX;
      if (rafId === null) {
        rafId = requestAnimationFrame(commitPan);
      }
    };

    const cleanupPan = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
        if (engaged) commitPan();
      }
      const captureTarget = e.currentTarget as HTMLElement | null;
      if (captureTarget) {
        try {
          if (captureTarget.hasPointerCapture(e.pointerId)) {
            captureTarget.releasePointerCapture(e.pointerId);
          }
        } catch {
          // ignore
        }
      }
      isPanning.value = false;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    const onUp = (upEvt: PointerEvent) => {
      if (upEvt.pointerId !== e.pointerId) return;
      const shouldCoast = engaged && isTouchLaneSwipe && (performance.now() - lastSampleAt) < 90;
      const releaseVel = velocityPxPerMs;
      cleanupPan();
      if (shouldCoast) {
        startMomentum(releaseVel);
      }
      if (suppressNextTapClick) {
        setTimeout(() => { suppressNextTapClick = false; }, 60);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function handleScrollbarTrackClick(e: PointerEvent | MouseEvent) {
    stopMomentum();
    const ws = getWaveSurfer();
    if (!scrollbarTrack.value || !ws) return;
    const rect = scrollbarTrack.value.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const trackW = rect.width;
    const thumbW = scrollbarThumbWidth.value;
    const maxThumbLeft = trackW - thumbW;
    if (maxThumbLeft <= 0) return;

    const targetThumbLeft = Math.max(0, Math.min(maxThumbLeft, clickX - thumbW / 2));
    const progress = targetThumbLeft / maxThumbLeft;
    const maxScroll = Math.max(0, totalTimelineWidth.value - viewportClientWidth.value);
    onManualScroll();
    setTimelineScroll(progress * maxScroll);
  }

  function startDragScrollbarThumb(e: PointerEvent | MouseEvent | TouchEvent) {
    stopMomentum();
    const ws = getWaveSurfer();
    if (!scrollbarTrack.value || !ws) return;
    const startX = getClientX(e);
    const startScroll = ws.getScroll();
    const trackW = scrollbarTrack.value.clientWidth;
    const thumbW = scrollbarThumbWidth.value;
    const maxThumbLeft = trackW - thumbW;
    const maxScroll = Math.max(0, totalTimelineWidth.value - viewportClientWidth.value);
    if (maxThumbLeft <= 0) return;

    listenPointerDrag(
      e,
      (currentX) => {
        const deltaX = currentX - startX;
        const scrollDelta = (deltaX / maxThumbLeft) * maxScroll;
        const targetScroll = Math.max(0, Math.min(maxScroll, startScroll + scrollDelta));
        onManualScroll();
        setTimelineScroll(targetScroll);
      },
      () => {}
    );
  }

  // rAF-coalesced wheel scrolling & zoom
  let wheelRafId: number | null = null;
  let pendingWheelDelta = 0;

  function handleTimelineWheel(event: WheelEvent, hasAudio: boolean) {
    const ws = getWaveSurfer();
    if (!ws || !hasAudio) return;
    stopMomentum();

    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      const zoomDelta = event.deltaY < 0 ? 15 : -15;
      adjustZoom(zoomDelta, event.clientX);
      return;
    }

    event.preventDefault();
    onManualScroll();
    const delta = event.deltaX !== 0 ? event.deltaX : event.deltaY;
    const scrollMultiplier = event.shiftKey ? 2.5 : 1.0;
    pendingWheelDelta += delta * scrollMultiplier;

    if (wheelRafId === null) {
      wheelRafId = requestAnimationFrame(() => {
        wheelRafId = null;
        const activeWs = getWaveSurfer();
        if (!activeWs) {
          pendingWheelDelta = 0;
          return;
        }
        const currentScroll = activeWs.getScroll();
        const maxScroll = Math.max(0, totalTimelineWidth.value - viewportClientWidth.value);
        const targetScroll = Math.max(0, Math.min(maxScroll, currentScroll + pendingWheelDelta));
        pendingWheelDelta = 0;
        setTimelineScroll(targetScroll);
      });
    }
  }

  let initialPinchDistance = 0;
  let initialZoomOnPinch = 0;
  let pinchRafId: number | null = null;
  let pendingPinchTargetZoom = 0;
  let pendingPinchMidX = 0;

  function getDistance(t1: Touch, t2: Touch): number {
    return Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
  }

  function handleTimelineTouchStart(e: TouchEvent) {
    if (e.touches.length === 2) {
      stopMomentum();
      initialPinchDistance = getDistance(e.touches[0], e.touches[1]);
      initialZoomOnPinch = zoomLevel.value;
      onManualScroll();
    }
  }

  function handleTimelineTouchMove(e: TouchEvent) {
    if (e.touches.length === 2 && initialPinchDistance > 0) {
      e.preventDefault();
      const currentDist = getDistance(e.touches[0], e.touches[1]);
      const ratio = currentDist / initialPinchDistance;
      pendingPinchMidX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      pendingPinchTargetZoom = Math.round(initialZoomOnPinch * ratio);

      if (pinchRafId === null) {
        pinchRafId = requestAnimationFrame(() => {
          pinchRafId = null;
          const delta = pendingPinchTargetZoom - zoomLevel.value;
          if (Math.abs(delta) >= 2) {
            adjustZoom(delta, pendingPinchMidX);
          }
        });
      }
    }
  }

  function handleTimelineTouchEnd(e: TouchEvent) {
    if (e.touches.length < 2) {
      initialPinchDistance = 0;
      if (pinchRafId !== null) {
        cancelAnimationFrame(pinchRafId);
        pinchRafId = null;
      }
    }
  }

  return {
    isPanning,
    activeDraggingDividerId,
    activeDraggingBoundary,
    startDragDivider,
    isWordBoundaryStart,
    isWordBoundaryEnd,
    startDragWordBoundary,
    startDragSegmentBoundary,
    handleTimelinePointerDown,
    consumeSuppressedTap,
    handleScrollbarTrackClick,
    startDragScrollbarThumb,
    handleTimelineWheel,
    handleTimelineTouchStart,
    handleTimelineTouchMove,
    handleTimelineTouchEnd,
  };
}
