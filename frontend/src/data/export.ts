/**
 * CSV export of the daily values for any date range, read from the long-term
 * statistics. The old heating's columns appear only when its heating line is
 * set up (see baseline.ts).
 */

import { getLang, t } from "../i18n";
import type { Hass, Plant } from "../types";
import type { Simulator } from "../sim/simulator";
import { baselineOf, elEntity, expectedFuel, heatEntity, loadBaseline, outdoorEntity, simBaseline } from "./baseline";
import { midnight } from "./efficiency";

export interface ExportDay {
  /** local midnight, epoch ms */
  day: number;
  /** daily mean outdoor temperature, °C */
  t?: number;
  /** heat pump electricity and heat, kWh */
  el?: number;
  heat?: number;
  /** calculated for the old heating: fuel in the meter's unit and its cost in € */
  fuel?: number;
  costOld?: number;
}

type Row = { start: number; change?: number | null; mean?: number | null };

/** Local calendar day `n` days after `day` (safe across daylight saving changes). */
export function addDays(day: number, n: number): number {
  const d = new Date(day);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
}

/** Epoch ms of local midnight ↔ yyyy-mm-dd (as used by date inputs). */
export function isoDay(day: number): string {
  const d = new Date(day);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function parseDay(iso: string): number {
  return new Date(`${iso}T00:00:00`).getTime();
}

/** Daily values from `from` to `to` (both local midnights, inclusive); starts and ends with a day that has data. */
export async function loadExportDays(plant: Plant, sim: Simulator | null, hass: Hass | undefined, from: number, to: number): Promise<ExportDay[]> {
  if (sim) {
    return simBaseline(sim, plant)
      .compare.filter((d) => d.day >= from && d.day <= to)
      .map(({ day, t, el, heat, fuel, costOld }) => ({ day, t, el, heat, fuel, costOld }));
  }
  if (!hass) return [];
  const tId = outdoorEntity(plant);
  const elId = elEntity(plant);
  const hId = heatEntity(plant);
  const stats = (ids: (string | undefined)[], type: "change" | "mean", units: Record<string, string>) => {
    const statistic_ids = ids.filter((x): x is string => !!x);
    if (!statistic_ids.length) return Promise.resolve({} as Record<string, Row[]>);
    return hass.callWS<Record<string, Row[]>>({
      type: "recorder/statistics_during_period",
      start_time: new Date(from).toISOString(),
      end_time: new Date(addDays(to, 1)).toISOString(),
      statistic_ids,
      period: "day",
      types: [type],
      units,
    });
  };
  const [energy, temp, base] = await Promise.all([
    stats([elId, hId], "change", { energy: "kWh" }),
    stats([tId], "mean", { temperature: "°C" }),
    plant.settings.baseline?.enabled ? loadBaseline(hass, plant) : undefined,
  ]);
  const byDay = new Map<number, ExportDay>();
  const put = (rows: Row[] | undefined, key: "t" | "el" | "heat", type: "change" | "mean") => {
    for (const r of rows || []) {
      const day = midnight(new Date(r.start));
      const v = r[type];
      // the recorder may return the day after the end as well
      if (v === null || v === undefined || day < from || day > to) continue;
      byDay.set(day, { ...(byDay.get(day) || { day }), [key]: v });
    }
  };
  if (tId) put(temp[tId], "t", "mean");
  if (elId) put(energy[elId], "el", "change");
  if (hId) put(energy[hId], "heat", "change");
  if (!byDay.size) return [];

  const cfg = baselineOf(plant);
  const keys = [...byDay.keys()].sort((a, b) => a - b);
  const out: ExportDay[] = [];
  // days without data in between stay in as empty rows
  for (let day = keys[0]; day <= keys[keys.length - 1]; day = addDays(day, 1)) {
    const d = byDay.get(day) || { day };
    if (base?.fit && d.t !== undefined) {
      d.fuel = expectedFuel(base.fit, d.t);
      d.costOld = d.fuel * cfg.price;
    }
    out.push(d);
  }
  return out;
}

/** German: semicolon and decimal comma, otherwise comma and decimal point – what spreadsheets expect. */
export function toCsv(days: ExportDay[], plant: Plant): string {
  const de = getLang() === "de";
  const num = (v: number | undefined, digits: number) => {
    if (v === undefined) return "";
    const s = v.toFixed(digits);
    return de ? s.replace(".", ",") : s;
  };
  const unit = t(`cmp.unit.${baselineOf(plant).unit}`);
  const cols: [string, (d: ExportDay) => string][] = [
    [t("csv.date"), (d) => isoDay(d.day)],
    [`${t("csv.t")} (°C)`, (d) => num(d.t, 1)],
    [`${t("csv.el")} (kWh)`, (d) => num(d.el, 2)],
  ];
  if (days.some((d) => d.heat !== undefined)) cols.push([`${t("csv.heat")} (kWh)`, (d) => num(d.heat, 2)]);
  if (days.some((d) => d.fuel !== undefined)) {
    cols.push([`${t("csv.fuel")} (${unit})`, (d) => num(d.fuel, 2)], [`${t("csv.cost_old")} (€)`, (d) => num(d.costOld, 2)]);
  }
  const sep = de ? ";" : ",";
  return [cols.map((c) => c[0]), ...days.map((d) => cols.map((c) => c[1](d)))].map((r) => r.join(sep)).join("\r\n") + "\r\n";
}
