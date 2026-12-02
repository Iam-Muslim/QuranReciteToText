/**
 * Peak-envelope waveform renderer.
 *
 * WaveSurfer's built-in renderers draw either one point per sample (a thin,
 * spiky line) or evenly spaced rounded bars. Every professional editor
 * (Audacity, Audition, Premiere, Ardour) draws the peak *envelope* instead: for
 * each pixel column, the loudest positive and the loudest negative sample that
 * column covers, filled as one continuous shape mirrored around the zero line.
 * This module renders exactly that, with Audacity's RMS core inside the peak
 * envelope, so dense recitation reads as audio instead of a comb of bars.
 *
 * The drawing is deliberately single-colour: WaveSurfer paints the played part
 * by copying this canvas and masking it with `progressColor`
 * (`globalCompositeOperation = 'source-in'`), which keeps each pixel's alpha but
 * replaces its colour. Opacity is therefore the only channel that survives the
 * progress recolour, which is why volume is expressed as alpha here.
 */

export type WaveformChannelData = Array<Float32Array | number[]>;

/** Opacity of the outer peak envelope; the RMS core is drawn solid. */
const PEAK_ENVELOPE_ALPHA = 0.6;

/**
 * Draws one waveform channel pair as a filled, mirrored peak envelope.
 *
 * `vScale` is the normalisation factor (1 / global peak); WaveSurfer's own
 * `normalize` option cannot be used because a custom render function bypasses
 * its renderer.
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

  // One column per device pixel, but never more columns than samples: a column
  // covering no sample would punch a hole in the envelope.
  const columns = Math.min(width, sampleCount);
  const half = height / 2;
  const peakTop = new Float32Array(columns);
  const peakBottom = new Float32Array(columns);
  const rms = new Float32Array(columns);

  // Peak-only buffers (stored peaks JSON, FFmpeg envelopes) hold absolute
  // amplitudes, so they never contain a negative sample. Such data is mirrored,
  // exactly as the bipolar waveform it describes would be drawn.
  let bipolar = false;

  for (let column = 0; column < columns; column++) {
    const from = Math.floor((column * sampleCount) / columns);
    const to = Math.max(from + 1, Math.floor(((column + 1) * sampleCount) / columns));
    let top = 0;
    let bottom = 0;
    let sumSquares = 0;
    let count = 0;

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
        if (value < bottom) bottom = value;
        sumSquares += value * value;
        count++;
      }
    }

    if (count === 0) continue;
    peakTop[column] = Math.min(half, Math.max(0, top) * vScale * half);
    peakBottom[column] = Math.min(half, Math.max(0, -bottom) * vScale * half);
    rms[column] = Math.min(half, Math.sqrt(sumSquares / count) * vScale * half);
  }

  if (!bipolar) {
    for (let column = 0; column < columns; column++) {
      peakBottom[column] = peakTop[column];
    }
  }

  ctx.save();
  // Outer peak envelope: the faint silhouette, so quiet detail stays visible
  // without dominating the shape.
  ctx.globalAlpha = PEAK_ENVELOPE_ALPHA;
  fillMirroredEnvelope(ctx, width, half, columns, peakTop, peakBottom);
  // Loudness core (RMS): the solid band an editor draws inside the peaks.
  ctx.globalAlpha = 1;
  fillMirroredEnvelope(ctx, width, half, columns, rms, rms);
  ctx.restore();
}

/** Fills the shape between `half - top[c]` and `half + bottom[c]` for every column. */
function fillMirroredEnvelope(
  ctx: CanvasRenderingContext2D,
  width: number,
  half: number,
  columns: number,
  top: Float32Array,
  bottom: Float32Array,
): void {
  if (columns < 1) return;
  // Columns are samples-per-pixel columns, which can be fewer than pixels when
  // a peaks buffer is stretched across the viewport. The x scale keeps the
  // envelope spanning the whole canvas instead of its left edge.
  const scaleX = width / columns;

  ctx.beginPath();
  ctx.moveTo(0, half - top[0]);
  for (let column = 1; column < columns; column++) {
    ctx.lineTo((column + 0.5) * scaleX, half - top[column]);
  }
  for (let column = columns - 1; column >= 0; column--) {
    ctx.lineTo((column + 0.5) * scaleX, half + bottom[column]);
  }
  ctx.closePath();
  ctx.fill();
}
