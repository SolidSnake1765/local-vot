export function winterEnabled(mode, date = new Date()) {
  return mode === "winter" || (mode === "auto" &&
    (date.getMonth() === 11 || (date.getMonth() === 0 && date.getDate() <= 30)));
}

export function seasonalDecor(select) {
  const panel = document.getElementById("snow");
  let timer;
  function refresh() {
    clearTimeout(timer);
    const now = new Date();
    const winter = winterEnabled(select.value, now);
    document.body.classList.toggle("winter", winter);
    panel.hidden = !winter || document.hidden;
    if (winter && !panel.childElementCount) {
      // Два ряда разреженных снежинок. Только transform, без цикла JavaScript.
      for (let i = 0; i < 16; i++) {
        const flake = document.createElement("i");
        flake.style.left = `${(i * 43 + 3) % 98}%`;
        flake.style.animationDelay = `-${(i * 7) % 13}s`;
        panel.append(flake);
      }
    }
    if (select.value === "auto" && !document.hidden) {
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      timer = setTimeout(refresh, midnight - now + 100);
    }
  }
  select.addEventListener("change", refresh);
  document.addEventListener("visibilitychange", refresh);
  refresh();
}
