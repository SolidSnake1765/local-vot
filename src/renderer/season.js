// «winter» уже сохранено у тех, кто вручную выбрал Новый год.
const themes = ["winter", "frost", "spring", "summer", "autumn", "halloween"];

export function seasonFor(mode, date = new Date()) {
  if (mode !== "auto") return themes.includes(mode) ? mode : "off";
  const month = date.getMonth() + 1, day = date.getDate();
  if ((month === 12 && day >= 15) || (month === 1 && day <= 15)) return "winter";
  if (month === 12 || month <= 2) return "frost";
  if (month <= 5) return "spring";
  if (month <= 8) return "summer";
  if (month === 10 && day >= 25) return "halloween";
  return "autumn";
}

export function seasonalDecor(select) {
  const panel = document.getElementById("snow");
  let timer;
  function refresh() {
    clearTimeout(timer);
    const now = new Date();
    const theme = seasonFor(select.value, now);
    for (const name of themes) document.body.classList.toggle(name, theme === name);
    panel.hidden = theme === "off" || document.hidden;
    if (theme !== "off" && !panel.childElementCount) {
      // Одни и те же элементы для всех сезонов. Движение и прозрачность меняются только в CSS.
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
