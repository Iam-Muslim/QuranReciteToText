/**
 * Audacity-style peak + RMS waveform renderer.
 *
 * For every horizontal device pixel column `x`, computes both:
 * - Outer peak excursion (`top` / `bottom`), drawn translucent so consonant spikes stand out;
 * - Solid inner RMS body (`rms`), bounded strictly by the column's peak so silences never bleed;
 * - A crisp 1px zero-axis baseline so silent pauses collapse cleanly to a flat center line.
 *
 * Drawing is column-per-pixel (`rect`) rather than sparse `lineTo` polygons, preventing
 * blobby triangles when zoomed in or displaying peak arrays.
 */

export type WaveformChannelData = Array<Float32Array | number[]>;

/** Opacity of the outer peak envelope; the RMS core is drawn solid inside it. */
const PEAK_ENVELOPE_ALPHA = 0.45;
/** Opacity of the Audacity center zero-axis baseline across silences. */
const ZERO_LINE_ALPHA = 0.5;
/** Amplitudes below ~-52 dB collapse cleanly onto the zero line so silences look flat. */
const SILENCE_FLOOR = 0.0025;

/**
 * Draws one waveform channel pair as crisp pixel columns with peak silhouette,
 * inner RMS energy core, and center zero-axis line.
 */
export function drawPeakEnvelope(
  data: WaveformChannelData,
  ctx: CanvasRenderingContext2D,
  vScale: number,
): void {
  const width = ctx.canvas.width;
  const height = ctx.canvas.height;
  if (width < 1 || height < 1 || data.length === 0) return;

  const first = data[0];
  if (!first || first.length === 0) return;
  const second = data[1] && data[1].length > 0 ? data[1] : null;
  const sampleCount = first.length;

  const half = height / 2;
  const peakTop = new Float32Array(width);
  const peakBottom = new Float32Array(width);
  const rms = new Float32Array(width);

  let bipolar = false;

  for (let x = 0; x < width; x++) {
    const startExact = (x * sampleCount) / width;
    const endExact = ((x + 1) * sampleCount) / width;
    let from = Math.floor(startExact);
    let to = Math.floor(endExact);
    let interpFrac = -1;

    let top = 0;
    let bottom = 0;
    let sumSquares = 0;
    let count = 0;

    if (endExact - startExact < 1 && sampleCount > 1) {
      // Zoomed in beyond 1 sample per pixel: linearly interpolate between adjacent
      // bins centered at pixel x, keeping multi-bin silences strictly at 0.
      const center = ((x + 0.5) * sampleCount) / width - 0.5;
      const clamped = Math.max(0, Math.min(sampleCount - 1, center));
      const i0 = Math.floor(clamped);
      const i1 = Math.min(sampleCount - 1, i0 + 1);
      interpFrac = clamped - i0;

      const sampleAt = (channel: Float32Array | number[]) => {
        const a = channel[i0] || 0;
        const b = channel[i1] || 0;
        return a + (b - a) * interpFrac;
      };

      const v1 = sampleAt(first);
      if (v1 < 0) bipolar = true;
      if (v1 > top) top = v1;
      else if (v1 < bottom) bottom = v1;
      sumSquares += v1 * v1;
      count++;

      if (second) {
        const v2 = sampleAt(second);
        if (v2 < 0) bipolar = true;
        if (v2 > top) top = v2;
        else if (v2 < bottom) bottom = v2;
        sumSquares += v2 * v2;
        count++;
      }
      from = i0;
    } else {
      if (to <= from) {
        from = Math.min(sampleCount - 1, from);
        to = from + 1;
      }

      for (let index = from; index < to && index < sampleCount; index++) {
        const value = first[index] || 0;
        if (value < 0) bipolar = true;
        if (value > top) top = value;
        else if (value < bottom) bottom = value;
        sumSquares += value * value;
        count++;
      }

      if (second) {
        for (let index = from; index < to && index < sampleCount; index++) {
          const value = second[index] || 0;
          if (value < 0) bipolar = true;
          if (value > top) top = value;
          else if (value < bottom) bottom = value;
          sumSquares += value * value;
          count++;
        }
      }
    }

    if (count === 0) continue;

    const scaledTop = top * vScale;
    const scaledBottom = (-bottom) * vScale;
    peakTop[x] = scaledTop < SILENCE_FLOOR ? 0 : Math.min(half, scaledTop * half);
    peakBottom[x] = scaledBottom < SILENCE_FLOOR ? 0 : Math.min(half, scaledBottom * half);

    const colRms = Math.sqrt(sumSquares / count) * vScale;
    // For unsigned single-sample peak bins (count === 1), compute local temporal RMS across
    // +/- 3 neighboring bins, clamped strictly to this column's peak so silences stay 0.
    let effectiveRms = colRms;
    if (!bipolar && count === 1) {
      const localWindowRms = (centerIdx: number): number => {
        const winStart = Math.max(0, centerIdx - 3);
        const winEnd = Math.min(sampleCount - 1, centerIdx + 3);
        let winSumSq = 0;
        let winCount = 0;
        for (let w = winStart; w <= winEnd; w++) {
          const val = Math.abs(first[w] || 0) * vScale;
          winSumSq += val * val;
          winCount++;
        }
        return winCount > 0 ? Math.sqrt(winSumSq / winCount) : colRms;
      };
      const winRms = interpFrac >= 0 && from + 1 < sampleCount
        ? localWindowRms(from) + (localWindowRms(from + 1) - localWindowRms(from)) * interpFrac
        : localWindowRms(from);
      effectiveRms = Math.min(scaledTop, winRms * 0.68);
    }
    rms[x] = effectiveRms < SILENCE_FLOOR ? 0 : Math.min(half, effectiveRms * half);
  }

  if (!bipolar) {
    for (let x = 0; x < width; x++) {
      peakBottom[x] = peakTop[x];
    }
  }

  ctx.save();

  // 1. Center zero-axis baseline across silences (1px crisp line at vertical middle).
  ctx.globalAlpha = ZERO_LINE_ALPHA;
  ctx.fillRect(0, Math.floor(half), width, 1);

  // 2. Outer peak spikes (translucent so transients stand out over the dense energy core).
  ctx.globalAlpha = PEAK_ENVELOPE_ALPHA;
  ctx.beginPath();
  for (let x = 0; x < width; x++) {
    const topH = peakTop[x];
    const botH = peakBottom[x];
    const totalH = topH + botH;
    if (totalH > 0.25) {
      ctx.rect(x, half - topH, 1, totalH);
    }
  }
  ctx.fill();

  // 3. Solid inner RMS core (dense center band inside peaks, like Audacity).
  ctx.globalAlpha = 1;
  ctx.beginPath();
  for (let x = 0; x < width; x++) {
    const r = rms[x];
    if (r > 0.25) {
      ctx.rect(x, half - r, 1, r * 2);
    }
  }
  ctx.fill();

  ctx.restore();
}
