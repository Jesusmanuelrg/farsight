// The battery, for whoever reads the bridge's log: one line at the start and one for each change, which says how
// long the level before it lasted. Nothing runs between the changes.
export async function reportBattery(report) {
  let battery;
  try {
    battery = await navigator.getBattery();
  } catch {
    return report("battery: not available on this browser");
  }
  const percent = () => Math.round(battery.level * 100);
  const state = () => `battery ${percent()}% ${battery.charging ? "charging" : "discharging"}`;
  let last = { percent: percent(), at: Date.now() };
  const changed = () => {
    report(`${state()}, ${((Date.now() - last.at) / 60_000).toFixed(1)} min since ${last.percent}%`);
    if (percent() !== last.percent) last = { percent: percent(), at: Date.now() };
  };
  battery.addEventListener("levelchange", changed);
  battery.addEventListener("chargingchange", changed);
  report(state());
}
