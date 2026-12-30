// Оценка для одной фазы. Первый отсчёт исключает запуск процесса и ожидание диска.
export function phaseEstimate() {
  let points = [];
  let progress = 0;
  let rate = 0;
  return (value, now = performance.now()) => {
    const last = points.at(-1);
    progress = Math.max(progress, Math.min(0.99, value || 0));
    if (last && now - last.time > 2200) {
      points = [];
      rate = 0;
    }
    if (progress && (!last || progress > last.p)) {
      points.push({ p: progress, time: now });
      while (points.length > 3 && now - points[0].time > 4500) points.shift();
      const elapsed = (now - points[0].time) / 1000;
      if (points.length >= 3 && elapsed >= 1.2) {
        const sample = (progress - points[0].p) / elapsed;
        rate = rate ? 0.6 * sample + 0.4 * rate : sample;
      }
    }
    const eta = progress >= 0.04 && progress < 0.97 && rate > 0
      ? Math.max(1, Math.ceil((1 - progress) / rate)) : null;
    return { progress, eta };
  };
}
