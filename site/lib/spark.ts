/** SVG points for a sparkline in a `width` x `height` box; higher values get smaller y (SVG y grows downward). */
export function sparkPoints(values: number[], width = 300, height = 64, pad = 6): { x: number; y: number }[] {
  const min = Math.min(...values), max = Math.max(...values), span = max - min || 1;
  return values.map((v, i) => ({
    x: values.length < 2 ? 0 : (i / (values.length - 1)) * width,
    y: height - pad - ((v - min) / span) * (height - 2 * pad),
  }));
}
