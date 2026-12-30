const units = ["Б", "КБ", "МБ", "ГБ", "ТБ", "ПБ"];
const formats = [0, 1, 2].map((digits) => new Intl.NumberFormat("ru-RU", { maximumFractionDigits: digits }));
const known = (bytes) => Number.isSafeInteger(bytes) && bytes >= 0;

export function formatSize(bytes) {
  if (!known(bytes)) return "Размер неизвестен";
  let value = bytes, unit = 0;
  while (value >= 1023.5 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = !unit || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${formats[digits].format(value)} ${units[unit]}`;
}

export function sizeTitle(bytes) {
  return known(bytes) ? `${formats[0].format(bytes)} Б` : "Не удалось узнать размер файла";
}

export function queueSize(list, length = list.length) {
  if (!length) return "";
  let total = 0, pending = 0, missing = 0, pendingMissing = 0, active = 0;
  for (const { bytes, state } of list) {
    const waiting = state === "idle" || state === "queued" || state === "running";
    if (waiting) active++;
    if (known(bytes)) {
      total += bytes;
      if (waiting) pending += bytes;
    } else {
      missing++;
      if (waiting) pendingMissing++;
    }
  }
  const sum = (bytes, unknown, n) => unknown === n ? "размер неизвестен"
    : (unknown ? "от " : "") + formatSize(bytes);
  const parts = [`Исходники · ${sum(total, missing, length)}`];
  if (active && active < length) parts.push(`В работе и ожидании · ${sum(pending, pendingMissing, active)}`);
  if (missing) parts.push(`Без размера · ${missing}`);
  return parts.join("   /   ");
}
