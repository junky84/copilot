import { LitElement, css, html, nothing } from "lit";
import { fmtNum, t } from "../i18n";
import { icon, ui } from "../styles";
import type { Hass, Plant, PlantComponent } from "../types";
import { componentFlags, normalizeActivity, parseState, truthy, type ValueSource } from "../data/values";
import type { Simulator } from "../sim/simulator";
import { DHW_RECOVERY_H, defaultCurve, flowTarget, hoursOf, suggestOffset, withRecovery, type CurveParams } from "../data/curve";
import { afterChange, coachStatus, jumpDisturbed, newCoach, MIN_DAYS, SETTLE_H, type CoachLogEntry, type CoachState, type CoachStatus } from "../data/coach";
import "./coach";
// ECharts is loaded on demand (separate chunk)
import type { ChartOption, ChartTheme } from "./echart";

interface Pt {
  /** start of the hour, epoch ms */
  ts: number;
  tOut: number;
  flow: number;
  room?: number;
  age: number; // 0 = newest, 1 = oldest
  /** the heat pump heated in this hour (false: above the heating limit) */
  heating: boolean;
  /** hot water charge or recovery after it: the flow temperature says nothing about the curve */
  dhw?: boolean;
}

const H = 3600_000;

/** Curve parameter ↔ heating circuit slot. */
const PARAMS: { key: keyof CurveParams; slot: string; min: number; max: number; step: number }[] = [
  { key: "design", slot: "design_temp", min: 28, max: 65, step: 1 },
  { key: "offset", slot: "offset_temp", min: -10, max: 10, step: 0.5 },
  { key: "limit", slot: "heating_limit", min: 10, max: 22, step: 0.5 },
  { key: "minFlow", slot: "min_flow_temp", min: 15, max: 40, step: 1 },
  { key: "maxFlow", slot: "max_flow_temp", min: 30, max: 75, step: 1 },
  { key: "minExt", slot: "min_ext_temp", min: -25, max: 0, step: 1 },
  { key: "roomSet", slot: "room_setpoint", min: 15, max: 25, step: 0.5 },
];

const DAYS = 14;
/** longest range when a start time is set */
const MAX_DAYS = 90;
const DAY = 86400_000;
// chart range
const X0 = -20;
const X1 = 22;
const Y0 = 20;
const Y1 = 70;

let echartLoad: Promise<unknown> | null = null;

export class CpCurve extends LitElement {
  static properties = {
    plant: { attribute: false },
    src: { attribute: false },
    hass: { attribute: false },
    sim: { attribute: false },
    version: { type: Number },
    admin: { type: Boolean },
    _edit: { state: true },
    _points: { state: true },
    _hc: { state: true },
    _msg: { state: true },
    _confirm: { state: true },
    _restart: { state: true },
    _disturbed: { state: true },
    _lastChange: { state: true },
  };
  plant!: Plant;
  src!: ValueSource;
  hass?: Hass;
  sim: Simulator | null = null;
  version = 0;
  admin = false;
  private _edit: Partial<CurveParams> = {};
  private _points: Pt[] | null = null;
  private _hc = "";
  private _msg = "";
  private _confirm = false;
  private _restart: string | null = null;
  private _loadedFor: unknown = null;
  /** hours (epoch ms) marked by the coach's disturbance entity or a room temperature jump */
  private _disturbed = new Set<number>();
  private _dueFixedFor = "";
  private _lastChange: number | null = null;

  private get _circuits(): PlantComponent[] {
    return this.plant.components.filter((c) => c.type === "radiators" || c.type === "floor_heating");
  }

  private get _circuit(): PlantComponent | undefined {
    return this._circuits.find((c) => c.id === this._hc) || this._circuits[0];
  }

  /** Current parameters from the plant (or the simulator in demo mode). */
  private _current(): CurveParams {
    const hc = this._circuit;
    if (this.sim) return { ...this.sim.curve };
    const p = defaultCurve(hc?.type === "floor_heating");
    if (!hc) return p;
    for (const d of PARAMS) {
      const v = this.src.get(hc, d.slot);
      if (v?.available && v.num !== null) (p as any)[d.key] = v.num;
    }
    return p;
  }

  private _writable(key: keyof CurveParams): boolean {
    if (this.sim) return true;
    const hc = this._circuit;
    const d = PARAMS.find((x) => x.key === key)!;
    const entity = hc?.bindings[d.slot];
    return !!entity && /^(number|input_number)\./.test(entity) && this.admin;
  }

  /** Start of the measurement range set by the user (null = last DAYS days). */
  private get _since(): Date | null {
    const iso = this._circuit && this.plant.settings.curve_since?.[this._circuit.id];
    const d = iso ? new Date(iso) : null;
    return d && !isNaN(d.getTime()) && !this.sim ? d : null;
  }

  /** Measurement range: [start, now]. */
  private _range(now: Date): { start: Date; span: number } {
    const since = this._since;
    const start = since ? new Date(Math.max(since.getTime(), now.getTime() - MAX_DAYS * DAY)) : new Date(now.getTime() - DAYS * DAY);
    return { start, span: Math.max(now.getTime() - start.getTime(), 3600_000) };
  }

  private _saveSince(iso: string | null) {
    const hc = this._circuit;
    if (!hc) return;
    const plant: Plant = structuredClone(this.plant);
    const map = { ...(plant.settings.curve_since || {}) };
    if (iso) map[hc.id] = iso;
    else delete map[hc.id];
    plant.settings = { ...plant.settings, curve_since: map };
    this._restart = null;
    this.dispatchEvent(new CustomEvent("save", { detail: plant, bubbles: true, composed: true }));
  }

  protected willUpdate(): void {
    const key = `${this.sim ? `sim:${JSON.stringify(this.sim.curve)}` : "ha"}:${this._circuit?.id}:${this._since?.getTime() ?? ""}:${this._coach?.disturb ?? ""}`;
    if (key !== this._loadedFor) {
      this._loadedFor = key;
      this._load();
    }
  }

  // ------------------------------------------------------------ history

  private async _load(): Promise<void> {
    this._points = null;
    this._disturbed = new Set();
    const hc = this._circuit;
    const ou = this.plant.components.find((c) => c.type === "outdoor_unit");
    const iu = this.plant.components.find((c) => c.type === "indoor_unit");
    if (!hc || !ou) {
      this._points = [];
      return;
    }
    try {
      const points = this.sim ? this._simPoints() : await this._hassPoints(hc, ou, iu);
      const dhw = withRecovery(this.sim ? this._simDhwHours() : await this._dhwHours(ou, iu));
      this._points = points.map((p) => (dhw.has(p.ts) ? { ...p, dhw: true } : p));
    } catch {
      this._points = [];
    }
    const dist = jumpDisturbed(this._points);
    try {
      if (!this.sim) for (const h of await this._disturbHours()) dist.add(h);
    } catch {
      /* history not available: only the room temperature jumps count */
    }
    this._disturbed = dist;
    void this._loadLastChange();
  }

  /**
   * Demo: last 24 h from the simulation plus earlier days from the climate model. The room
   * temperature of the modelled days follows a hidden "true" curve of the demo house, so the
   * coach has something to find.
   */
  private _simPoints(): Pt[] {
    const sim = this.sim!;
    const out: Pt[] = [];
    const now = Math.floor(Date.now() / H) * H;
    const truth: CurveParams = { ...sim.curve, design: defaultCurve(sim.curve.exponent < 1.2).design - 4, offset: 0.5 };
    const roomFor = (tt: number, flow: number) => {
      const need = flowTarget(truth, tt) ?? flow;
      return sim.curve.roomSet + (flow - need) / (sim.curve.exponent > 1.2 ? 2.5 : 1.5);
    };
    const tOut = sim.history("outdoor", "outdoor_temp", 24);
    const flow = sim.history("hc", "flow_temp", 24);
    const room = sim.history("hc", "room_temp", 24);
    for (let h = 0; h < 24; h++) {
      const from = sim.time - (24 - h) * 3600;
      const inHour = (arr: { t: number; v: number | null }[]) => arr.filter((p) => p.t >= from && p.t < from + 3600 && p.v !== null).map((p) => p.v as number);
      const a = inHour(tOut);
      const f = inHour(flow);
      const r = inHour(room);
      if (!a.length || !f.length) continue;
      const avg = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length;
      if (avg(a) >= sim.curve.limit) continue;
      out.push({ ts: now - (24 - h) * H, tOut: avg(a), flow: avg(f), room: r.length ? avg(r) : undefined, age: 0, heating: true });
    }
    // earlier days: what the plant would have done around the configured outdoor temperature
    for (let d = 1; d < DAYS; d++) {
      for (let h = 0; h < 24; h += 1) {
        const tt = sim.outdoorMean + 2.5 * Math.cos(((h - 15) / 24) * 2 * Math.PI) + Math.sin(d * 1.7 + h) * 3 + Math.sin(d * 0.45) * 4;
        const target = flowTarget(sim.curve, tt);
        if (target === null) continue;
        const flow = target + Math.sin(d * 3.1 + h * 0.7) * 1.4 - 0.6;
        out.push({ ts: now - (d * 24 + 24 - h) * H, tOut: tt, flow, room: roomFor(tt, flow) + Math.sin(d + h) * 0.15, age: d / DAYS, heating: true });
      }
    }
    return out;
  }

  /** Demo: hours of the last day in which the simulated heat pump charged hot water. */
  private _simDhwHours(): number[] {
    const sim = this.sim!;
    const now = Math.floor(Date.now() / H) * H;
    const hours = new Set<number>();
    for (const p of sim.history("outdoor", "activity", 24)) {
      if (p.raw === "hot_water") hours.add(now - Math.ceil((sim.time - p.t) / 3600) * H);
    }
    return [...hours];
  }

  /**
   * Hours (epoch ms) with a hot water charge. The recorder keeps states only for some days, so
   * the hourly statistics of the hot water energy counter cover the older hours; the history
   * adds short charges that did not move the counter.
   */
  private async _dhwHours(ou: PlantComponent, iu?: PlantComponent): Promise<number[]> {
    if (!this.hass) return [];
    const now = new Date();
    // a charge right before the range still affects its first hours
    const start = new Date(this._range(now).start.getTime() - (DHW_RECOVERY_H + 1) * H);
    const tank = this.plant.components.find((c) => c.type === "dhw_tank");
    const counter = iu?.bindings.heat_energy_dhw || iu?.bindings.el_energy_dhw;
    const activity = ou.bindings.activity;
    const state = tank?.bindings.charging || iu?.bindings.dhw_charging || iu?.bindings.vw1_position || activity;
    const fromCounter = async (): Promise<number[]> => {
      if (!counter) return [];
      const res = await this.hass!.callWS<Record<string, { start: number; change?: number | null }[]>>({
        type: "recorder/statistics_during_period",
        start_time: start.toISOString(),
        end_time: now.toISOString(),
        statistic_ids: [counter],
        period: "hour",
        types: ["change"],
        units: { energy: "kWh" },
      });
      return (res[counter] || []).filter((r) => (r.change ?? 0) > 0.1).map((r) => r.start);
    };
    const fromHistory = async (): Promise<number[]> => {
      if (!state) return [];
      const res = await this.hass!.callWS<Record<string, { s: string; lu: number }[]>>({
        type: "history/history_during_period",
        start_time: start.toISOString(),
        end_time: now.toISOString(),
        entity_ids: [state],
        minimal_response: true,
        no_attributes: true,
      });
      const rows = res[state] || [];
      return rows.flatMap((r, i) => {
        const v = parseState(r.s);
        const on = state === activity ? normalizeActivity(v) === "hot_water" : truthy(v);
        return on ? hoursOf(r.lu * 1000, i + 1 < rows.length ? rows[i + 1].lu * 1000 : now.getTime()) : [];
      });
    };
    // either source alone is still useful
    const res = await Promise.allSettled([fromCounter(), fromHistory()]);
    return res.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  }

  /** Hourly means from the recorder's long-term statistics. */
  private async _hassPoints(hc: PlantComponent, ou: PlantComponent, iu?: PlantComponent): Promise<Pt[]> {
    const ids = {
      out: ou.bindings.outdoor_temp,
      flow: hc.bindings.flow_temp || iu?.bindings.supply_temp,
      room: hc.bindings.room_temp,
      heat: ou.bindings.heat_power,
    };
    if (!ids.out || !ids.flow || !this.hass) return [];
    const now = new Date();
    const { start, span } = this._range(now);
    const res = await this.hass.callWS<Record<string, { start: number; mean?: number | null }[]>>({
      type: "recorder/statistics_during_period",
      start_time: start.toISOString(),
      end_time: now.toISOString(),
      statistic_ids: Object.values(ids).filter(Boolean),
      period: "hour",
      types: ["mean"],
    });
    const byStart = (id?: string) => new Map((id ? res[id] || [] : []).map((r) => [r.start, r.mean]));
    const out = byStart(ids.out);
    const flow = byStart(ids.flow);
    const room = byStart(ids.room);
    const heat = byStart(ids.heat);
    const limit = this._current().limit;
    const pts: Pt[] = [];
    for (const [ts, tOut] of out) {
      const f = flow.get(ts);
      if (tOut == null || f == null) continue;
      const age = Math.min(1, (now.getTime() - ts) / span);
      const r = room.get(ts) ?? undefined;
      // above the heating limit: only the room temperature counts (does the house cool down?)
      if (tOut >= limit) {
        pts.push({ ts, tOut, flow: f, room: r, age, heating: false });
        continue;
      }
      // with a heat output statistic, only hours in which the heat pump actually heated
      const q = heat.get(ts);
      if (heat.size && (q == null || q < 0.3)) continue;
      pts.push({ ts, tOut, flow: f, room: r, age, heating: true });
    }
    return pts;
  }

  /** Hours (epoch ms) in which the coach's disturbance entity was on. */
  private async _disturbHours(): Promise<number[]> {
    const id = this._coach?.disturb;
    if (!id || !this.hass) return [];
    const now = new Date();
    const { start } = this._range(now);
    const res = await this.hass.callWS<Record<string, { s: string; lu: number }[]>>({
      type: "history/history_during_period",
      start_time: start.toISOString(),
      end_time: now.toISOString(),
      entity_ids: [id],
      minimal_response: true,
      no_attributes: true,
    });
    const rows = res[id] || [];
    const on = (s: string) => ["on", "heat", "heating", "open", "true", "home"].includes(s.toLowerCase());
    const hours: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (!on(rows[i].s)) continue;
      const from = Math.floor((rows[i].lu * 1000) / H) * H;
      const to = i + 1 < rows.length ? rows[i + 1].lu * 1000 : now.getTime();
      // the hour after the disturbance still counts as disturbed
      for (let h = from; h <= to + H; h += H) hours.push(h);
    }
    return hours;
  }

  // ------------------------------------------------------------ actions

  private _set(key: keyof CurveParams, value: number) {
    this._edit = { ...this._edit, [key]: value };
    this._msg = "";
  }

  private async _write(edit: Partial<CurveParams>): Promise<void> {
    if (this.sim) {
      this.sim.curve = { ...this.sim.curve, ...edit };
      return;
    }
    const hc = this._circuit!;
    for (const [key, value] of Object.entries(edit) as [keyof CurveParams, number][]) {
      const d = PARAMS.find((x) => x.key === key)!;
      const entity = hc.bindings[d.slot];
      if (!entity) continue;
      await this.hass!.callWS({
        type: "call_service",
        domain: entity.split(".")[0],
        service: "set_value",
        service_data: { entity_id: entity, value },
      });
    }
  }

  private async _apply() {
    this._confirm = false;
    const edit = this._edit;
    try {
      await this._write(edit);
    } catch (err: any) {
      this._msg = err?.message || String(err);
      return;
    }
    // a change while the coach runs starts a new round (also when made by hand in the sliders)
    const coach = this._coach;
    if (coach) {
      const cur = this._current();
      const changes: CoachLogEntry["changes"] = {};
      for (const [k, v] of Object.entries(edit) as [keyof CurveParams, number][]) changes[k] = [cur[k], v];
      this._saveCoach(afterChange(coach, { ts: this._stepTs(), changes, why: "user" }));
    }
    this._edit = {};
    this._msg = t("cv.applied");
  }

  // ------------------------------------------------------------ coach

  private get _coach(): CoachState | undefined {
    const hc = this._circuit;
    return hc ? this.plant.settings.curve_coach?.[hc.id] : undefined;
  }

  /**
   * Time of a coach step. In the demo the waiting time is skipped: the step is dated back so
   * that the modelled days count right away.
   */
  private _stepTs(): string {
    const back = this.sim ? (SETTLE_H + MIN_DAYS * 24 + 12) * H : 0;
    return new Date(Date.now() - back).toISOString();
  }

  /** Save the coach state; every step also restarts the measurements shown in the chart. */
  private _saveCoach(state: CoachState | null) {
    const hc = this._circuit;
    if (!hc) return;
    const plant: Plant = structuredClone(this.plant);
    const coach = { ...(plant.settings.curve_coach || {}) };
    const since = { ...(plant.settings.curve_since || {}) };
    if (state) {
      coach[hc.id] = state;
      if (!this.sim) since[hc.id] = state.step_since;
    } else delete coach[hc.id];
    plant.settings = { ...plant.settings, curve_coach: coach, curve_since: since };
    this.dispatchEvent(new CustomEvent("save", { detail: plant, bubbles: true, composed: true }));
  }

  private _coachStart(d: { target: number; disturb?: string; from?: string }) {
    // measurements since the last curve change may be used right away (no first settling)
    const from = d.from && !this.sim ? new Date(Math.min(Date.now(), new Date(d.from).getTime())) : new Date(this._stepTs());
    const state = newCoach(d.target, from);
    this._saveCoach({ ...state, disturb: d.disturb });
  }

  private _coachSettings(coach: CoachState, d: { target: number; disturb?: string; from?: string }) {
    let next: CoachState = { ...coach, target: d.target, disturb: d.disturb };
    if (d.from && !this.sim && d.from !== coach.step_since) {
      const ms = Math.min(Date.now(), new Date(d.from).getTime());
      next = { ...next, step_since: new Date(ms).toISOString(), snooze_until: undefined, due_at: Math.round(ms / 1000 + (SETTLE_H + MIN_DAYS * 24) * 3600) };
      if (!coach.log.length) next.started = next.step_since;
    }
    this._saveCoach(next);
  }

  /** Last change of a bound curve parameter (history of the last 30 days). */
  private async _loadLastChange(): Promise<void> {
    const hc = this._circuit;
    if (!hc || !this.hass || this.sim) return;
    const ids = PARAMS.map((d) => hc.bindings[d.slot]).filter((e): e is string => !!e && /^(number|input_number)\./.test(e));
    if (!ids.length) return;
    try {
      const res = await this.hass.callWS<Record<string, { s: string; lu: number }[]>>({
        type: "history/history_during_period",
        start_time: new Date(Date.now() - 30 * 86400_000).toISOString(),
        entity_ids: ids,
        minimal_response: true,
        no_attributes: true,
      });
      let last = 0;
      for (const rows of Object.values(res)) {
        let prev: string | null = null;
        for (const r of rows) {
          if (r.s === "unavailable" || r.s === "unknown") continue;
          if (prev !== null && r.s !== prev) last = Math.max(last, r.lu * 1000);
          prev = r.s;
        }
      }
      this._lastChange = last || null;
    } catch {
      this._lastChange = null;
    }
  }

  private async _coachApply(d: { change: Partial<CurveParams>; why: string; dev: CoachLogEntry["dev"]; manual: boolean }) {
    const coach = this._coach;
    if (!coach) return;
    const cur = this._current();
    const changes: CoachLogEntry["changes"] = {};
    for (const [k, v] of Object.entries(d.change) as [keyof CurveParams, number][]) changes[k] = [cur[k], v];
    if (!d.manual || this.sim) {
      try {
        await this._write(d.change);
      } catch (err: any) {
        this._msg = err?.message || String(err);
        return;
      }
    }
    this._edit = {};
    const dev = d.dev ? { mild: (d.dev as any).mild, cold: (d.dev as any).cold, all: (d.dev as any).all } : undefined;
    this._saveCoach(afterChange(coach, { ts: this._stepTs(), changes, why: d.why, dev, manual: d.manual && !this.sim }));
    this._msg = t("cc.applied");
  }

  /**
   * Keep the backend's "evaluation due" message honest: while data is still missing, move
   * the due time to the estimate; when the curve fits, check again in a week.
   */
  private _fixDue(coach: CoachState | undefined, status: CoachStatus | null) {
    if (!coach || !status || !this.admin || this.sim) return;
    const nowS = Date.now() / 1000;
    let due: number | undefined;
    if (status.kind === "collect" && (coach.due_at ?? 0) <= nowS) due = Math.round(status.eta / 1000);
    else if (status.kind === "fits" && (coach.due_at ?? 0) <= nowS) due = Math.round(nowS + 7 * 86400);
    if (due === undefined) return;
    const key = `${this._circuit?.id}:${coach.step_since}:${status.kind}`;
    if (this._dueFixedFor === key) return;
    this._dueFixedFor = key;
    queueMicrotask(() => this._saveCoach({ ...coach, due_at: due }));
  }

  // ------------------------------------------------------------ render

  private _chart(cur: CurveParams, next: CurveParams | null, pts: Pt[]) {
    const line = (p: CurveParams) => {
      const out: [number, number][] = [];
      for (let x = X0; x <= Math.min(X1, p.limit); x += 0.5) {
        const y = flowTarget(p, x);
        if (y === null) break;
        out.push([x, Math.round(y * 10) / 10]);
      }
      return out;
    };
    const hc = this._circuit;
    const ou = this.plant.components.find((c) => c.type === "outdoor_unit");
    const iu = this.plant.components.find((c) => c.type === "indoor_unit");
    const liveOut = ou ? this.src.get(ou, "outdoor_temp") : undefined;
    const liveFlow = (hc && this.src.get(hc, "flow_temp")) || (iu && this.src.get(iu, "supply_temp"));
    const lo = liveOut?.available ? liveOut.num : null;
    // while hot water is charged the supply sensor shows the tank circuit, not the heating circuit
    const charging = (!!ou && componentFlags(ou, this.src).has("mode_hot_water")) || (!!iu && componentFlags(iu, this.src).has("b"));
    const lf = liveFlow?.available && !charging ? liveFlow.num : null;
    const target = lo !== null ? flowTarget(cur, lo) : null;
    const curLine = line(cur);
    const nextLine = next ? line(next) : [];
    const deg = (v: number) => `${fmtNum(v, Number.isInteger(v) ? 0 : 1)} °C`;
    const option = (th: ChartTheme): ChartOption => ({
      animation: false,
      textStyle: { fontFamily: "inherit" },
      grid: { left: 8, right: 16, top: 30, bottom: 8, containLabel: true },
      tooltip: {
        trigger: "item",
        backgroundColor: th.surface,
        borderColor: th.border,
        textStyle: { color: th.text, fontSize: 12 },
        formatter: (it: any) => {
          const [x, y] = it.value as [number, number];
          const p = it.data?.pt as Pt | undefined;
          let head = `<b>${it.seriesName}</b>`;
          if (p) {
            const a = new Date(p.ts);
            const b = new Date(p.ts + H);
            const day = a.toLocaleDateString(undefined, { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" });
            const hm = (d: Date) => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
            head = `<b>${day}, ${hm(a)}–${hm(b)}</b><br><span style="opacity:.7">${t("cv.tip_mean")}</span>`;
          }
          let body = t("cv.tip", { out: deg(x), flow: deg(y) });
          if (p?.room !== undefined) body += `<br>${t("cv.tip_room", { room: deg(Math.round(p.room * 10) / 10) })}`;
          if (p && this._disturbed.has(p.ts)) body += `<br><i>${t("cv.tip_disturbed")}</i>`;
          return `${head}<br>${body}`;
        },
      },
      xAxis: {
        type: "value",
        min: X0,
        max: X1,
        interval: 10,
        axisLabel: { color: th.muted, formatter: (v: number) => `${v} °C` },
        axisLine: { lineStyle: { color: th.border } },
        splitLine: { lineStyle: { color: th.border, type: "dashed" } },
      },
      yAxis: {
        type: "value",
        min: Y0,
        max: Y1,
        interval: 10,
        name: t("cv.axis_flow"),
        nameTextStyle: { color: th.muted, align: "left" },
        axisLine: { show: false, onZero: false },
        axisLabel: { color: th.muted },
        splitLine: { lineStyle: { color: th.border, type: "dashed" } },
      },
      series: [
        {
          name: this._pointsLabel(),
          type: "scatter",
          symbolSize: 6,
          z: 1,
          data: pts.filter((p) => p.heating).map((p) => ({
            value: [p.tOut, Math.round(p.flow * 10) / 10],
            pt: p,
            itemStyle: this._disturbed.has(p.ts)
              ? { color: "transparent", borderColor: "#f5c542", borderWidth: 1, opacity: 0.6 }
              : { color: "#f5c542", opacity: 0.85 - p.age * 0.6 },
          })),
          markArea: {
            silent: true,
            itemStyle: { color: "rgba(77,159,255,0.08)" },
            label: { color: th.muted, position: "insideTop" },
            data: [[{ name: t("cv.no_heating"), xAxis: cur.limit }, { xAxis: X1 }]],
          },
        },
        {
          name: t("cv.curve"),
          type: "line",
          showSymbol: false,
          z: 3,
          data: curLine,
          lineStyle: { color: "#3ddc97", width: 3 },
          itemStyle: { color: "#3ddc97" },
        },
        {
          name: t("cv.preview"),
          type: "line",
          showSymbol: false,
          z: 4,
          data: nextLine,
          lineStyle: { color: "#4d9fff", width: 2.5, type: "dashed" },
          itemStyle: { color: "#4d9fff" },
        },
        {
          name: t("cv.target"),
          type: "scatter",
          z: 5,
          symbolSize: 13,
          data: lo !== null && target !== null ? [[lo, Math.round(target * 10) / 10]] : [],
          itemStyle: { color: "transparent", borderColor: "#3ddc97", borderWidth: 2 },
        },
        {
          name: t("cv.now"),
          type: "scatter",
          z: 6,
          symbolSize: 11,
          data: lo !== null && lf !== null ? [[lo, lf]] : [],
          itemStyle: { color: "#ff7a45", shadowBlur: 10, shadowColor: "#ff7a45" },
        },
      ],
    });
    return html`<cp-echart class="curve-chart" .option=${option}></cp-echart>`;
  }

  connectedCallback(): void {
    super.connectedCallback();
    echartLoad ??= import("./echart").catch((e) => {
      echartLoad = null;
      console.error("COPilot: chart module failed to load", e);
    });
  }

  private _pointsLabel(): string {
    const since = this._since;
    if (!since) return t("cv.points", { days: DAYS });
    const date = since.toLocaleString(undefined, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    return t("cv.points_since", { date });
  }

  /** now as value for <input type="datetime-local"> */
  private _localNow(): string {
    const d = new Date();
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    return d.toISOString().slice(0, 16);
  }

  render() {
    const cur = this._current();
    const edited = Object.keys(this._edit).length > 0;
    const next = edited ? { ...cur, ...this._edit } : null;
    const view = next || cur;
    const all = this._points || [];
    const pts = all.filter((p) => p.heating);
    const coach = this._coach;
    const status = coach && this._points ? coachStatus(cur, coach, all, this._disturbed) : null;
    this._fixDue(coach, status);
    const rooms = pts.filter((p) => p.age < 0.5 && p.room !== undefined).map((p) => p.room!);
    const roomMean = rooms.length ? rooms.reduce((a, b) => a + b, 0) / rooms.length : undefined;
    // the room temperature barely notices a hot water charge, the flow temperature does
    const flowPts = pts.filter((p) => !p.dhw);
    const dhwHidden = pts.length - flowPts.length;
    const dev = flowPts.length ? flowPts.reduce((s, p) => s + (p.flow - (flowTarget(cur, p.tOut) ?? p.flow)), 0) / flowPts.length : undefined;
    const suggestion = roomMean !== undefined ? suggestOffset(cur, roomMean) : 0;
    const circuits = this._circuits;
    return html`
      <div class="grid">
        <div class="card chart-card">
          <div class="row head">
            <h2>${t("cv.title")}</h2>
            ${circuits.length > 1
              ? html`<select @change=${(e: Event) => (this._hc = (e.target as HTMLSelectElement).value)}>
                  ${circuits.map((c) => html`<option value=${c.id} ?selected=${c.id === this._circuit?.id}>${c.label}</option>`)}
                </select>`
              : html`<span class="muted">${this._circuit?.label || ""}</span>`}
            <span class="spacer"></span>
            <span class="lg"><i class="l-curve"></i>${t("cv.curve")}</span>
            ${next ? html`<span class="lg"><i class="l-next"></i>${t("cv.preview")}</span>` : nothing}
            <span class="lg"><i class="l-pt"></i>${this._pointsLabel()}</span>
            <span class="lg"><i class="l-live"></i>${t("cv.now")}</span>
          </div>
          ${this._chart(cur, next, flowPts)}
          ${dhwHidden ? html`<p class="muted small">${t("cv.dhw_hidden", { n: dhwHidden, h: DHW_RECOVERY_H })}</p>` : nothing}
          ${this.sim ? html`<p class="muted small">${t("cv.demo_note")}</p>` : nothing}
          ${!this.sim && this.admin
            ? html`<div class="row since">
                <button class="small-btn" @click=${() => (this._restart = this._localNow())}>${icon("rotate")} ${t("cv.restart")}</button>
                ${this._since ? html`<button class="small-btn" @click=${() => this._saveSince(null)}>${t("cv.show_all", { days: DAYS })}</button>` : nothing}
              </div>`
            : nothing}
          ${!this.sim && this._points && !pts.length ? html`<p class="muted small">${t("cv.no_points")}</p>` : nothing}
        </div>
        <div class="side">
          <div class="card">
            <div class="cap">${t("cv.params")}</div>
            ${PARAMS.map((d) => {
              const v = (view as any)[d.key] as number;
              const changed = d.key in this._edit;
              const can = this._writable(d.key);
              return html`<label class="param ${changed ? "changed" : ""}">
                <span class="pname">${t(`cv.p.${d.key}`)}</span>
                <b>${fmtNum(v, d.step < 1 ? 1 : 0)} ${d.key === "offset" ? "K" : "°C"}</b>
                <input type="range" min=${d.min} max=${d.max} step=${d.step} .value=${String(v)} ?disabled=${!can}
                  @input=${(e: Event) => this._set(d.key, Number((e.target as HTMLInputElement).value))} />
              </label>`;
            })}
            ${!this.sim && !PARAMS.some((d) => this._writable(d.key)) ? html`<p class="muted small">${t("cv.readonly")}</p>` : nothing}
            <div class="row actions">
              <button ?disabled=${!edited} @click=${() => (this._edit = {})}>${t("discard")}</button>
              <span class="spacer"></span>
              <button class="primary" ?disabled=${!edited} @click=${() => (this._confirm = true)}>${icon("check")} ${t("apply")}</button>
            </div>
            ${this._msg ? html`<p class="ok">${this._msg}</p>` : nothing}
          </div>
          <div class="card">
            <div class="cap">${t("cv.analysis")}</div>
            ${dev !== undefined
              ? html`<p class="small">${t(dev >= 0 ? "cv.deviation_above" : "cv.deviation_below", { value: Math.abs(dev) })}</p>`
              : nothing}
            ${roomMean !== undefined
              ? html`<p class="small">${t("cv.room", { room: roomMean, set: cur.roomSet })}</p>
                  ${coach ? html`<p class="muted small">${t("cv.see_coach")}</p>` : Math.abs(suggestion) >= 0.5
                    ? html`<div class="hint">${t(suggestion < 0 ? "cv.suggest_down" : "cv.suggest_up", { value: Math.abs(suggestion), target: cur.offset + suggestion })}
                        <button class="small-btn" @click=${() => this._set("offset", cur.offset + suggestion)}>${t("cv.try")}</button></div>`
                    : html`<p class="ok small">${t("cv.fits")}</p>`}`
              : html`<p class="muted small">${t("cv.no_room")}</p>`}
          </div>
        </div>
      </div>
      ${this._circuit
        ? html`<cp-coach
            .hass=${this.hass}
            .state=${coach}
            .status=${status}
            .params=${cur}
            ?admin=${this.admin || !!this.sim}
            ?demo=${!!this.sim}
            ?canWrite=${!!this.sim || PARAMS.some((d) => this._writable(d.key))}
            @coach-start=${(e: CustomEvent) => this._coachStart(e.detail)}
            @coach-settings=${(e: CustomEvent) => coach && this._coachSettings(coach, e.detail)}
            .lastChange=${this._lastChange}
            @coach-stop=${() => this._saveCoach(null)}
            @coach-preview=${(e: CustomEvent) => {
              this._edit = { ...e.detail };
              this._msg = "";
            }}
            @coach-snooze=${() => coach && this._saveCoach({ ...coach, snooze_until: new Date(Date.now() + 2 * 86400_000).toISOString(), due_at: Math.round(Date.now() / 1000) + 2 * 86400 })}
            @coach-apply=${(e: CustomEvent) => this._coachApply(e.detail)}
          ></cp-coach>`
        : nothing}
      ${this._restart !== null
        ? html`<div class="backdrop" @click=${() => (this._restart = null)}></div>
            <div class="dialog card">
              <h3>${t("cv.restart_title")}</h3>
              <p class="small">${t("cv.restart_text")}</p>
              <label class="small">${t("cv.restart_from")}
                <input type="datetime-local" .value=${this._restart}
                  @input=${(e: Event) => (this._restart = (e.target as HTMLInputElement).value)} /></label>
              <div class="row"><span class="spacer"></span>
                <button @click=${() => (this._restart = null)}>${t("cancel")}</button>
                <button class="primary" ?disabled=${!this._restart}
                  @click=${() => this._saveSince(new Date(this._restart!).toISOString())}>${t("apply")}</button></div>
            </div>`
        : nothing}
      ${this._confirm
        ? html`<div class="backdrop" @click=${() => (this._confirm = false)}></div>
            <div class="dialog card">
              <h3>${t("cv.confirm_title")}</h3>
              <ul>${(Object.entries(this._edit) as [keyof CurveParams, number][]).map(
                ([k, v]) => html`<li>${t(`cv.p.${k}`)}: ${fmtNum((cur as any)[k], 1)} → <b>${fmtNum(v, 1)}</b></li>`,
              )}</ul>
              <p class="muted small">${this.sim ? t("cv.confirm_demo") : t("cv.confirm_live")}</p>
              <div class="row"><span class="spacer"></span>
                <button @click=${() => (this._confirm = false)}>${t("cancel")}</button>
                <button class="primary" @click=${this._apply}>${t("apply")}</button></div>
            </div>`
        : nothing}
    `;
  }

  static styles = [
    ui,
    css`
      :host { display: block; }
      .grid { display: grid; grid-template-columns: 1fr 320px; gap: 12px; align-items: start; }
      cp-coach { margin-top: 12px; }
      .head { margin-bottom: 6px; }
      .head h2 { margin: 0 10px 0 0; }
      .head select { width: auto; }
      .curve-chart { height: clamp(280px, 52vh, 520px); }
      .grid line.grid, line.grid { stroke: var(--cp-border); }
      .axis { fill: var(--cp-muted); font-size: 11px; }
      .axis.title { font-weight: 700; }
      .limit { fill: color-mix(in srgb, var(--cp-info) 7%, transparent); }
      .pt { fill: #f5c542; }
      .curve { fill: none; stroke: var(--cp-accent); stroke-width: 3; stroke-linecap: round; }
      .curve.next { stroke: var(--cp-select); stroke-dasharray: 7 6; }
      .target { fill: none; stroke: var(--cp-accent); stroke-width: 2; }
      .live circle { fill: #ff7a45; }
      .live circle.pulse { fill: rgba(255, 122, 69, 0.35); animation: cp-pulse 2s ease-in-out infinite; }
      @keyframes cp-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
      .lg { display: inline-flex; gap: 5px; align-items: center; font-size: 12px; color: var(--cp-muted); }
      .lg i { display: inline-block; width: 14px; height: 3px; border-radius: 2px; }
      .l-curve { background: var(--cp-accent); }
      .l-next { background: var(--cp-select); }
      .l-pt { width: 8px !important; height: 8px !important; border-radius: 50% !important; background: #f5c542; }
      .l-live { width: 8px !important; height: 8px !important; border-radius: 50% !important; background: #ff7a45; }
      .side { display: grid; gap: 12px; }
      .cap { font-size: 11px; text-transform: uppercase; letter-spacing: 0.7px; color: var(--cp-muted); font-weight: 700; margin-bottom: 8px; }
      .param { display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; margin-bottom: 10px; font-size: 13px; }
      .param input { grid-column: 1 / -1; }
      .param.changed b { color: var(--cp-select); }
      .pname { color: var(--cp-muted); }
      .actions { margin-top: 6px; }
      .small { font-size: 13px; line-height: 1.45; margin: 6px 0; }
      .ok { color: var(--cp-accent); }
      .hint { font-size: 13px; line-height: 1.45; padding: 8px 10px; border-radius: 10px; background: color-mix(in srgb, var(--cp-warn) 12%, var(--cp-surface-2)); display: grid; gap: 8px; }
      .small-btn { justify-self: start; padding: 4px 10px; font-size: 12px; }
      .since { gap: 8px; margin-top: 6px; flex-wrap: wrap; }
      .dialog input[type="datetime-local"] { display: block; margin-top: 4px; }
      .backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); z-index: 40; }
      .dialog { position: fixed; z-index: 41; left: 50%; top: 30%; transform: translate(-50%, -30%); width: min(420px, 92vw); }
      .dialog h3 { margin-top: 0; color: var(--cp-text); text-transform: none; letter-spacing: 0; font-size: 16px; }
      .dialog ul { padding-left: 18px; font-size: 14px; }
      @media (max-width: 900px) { .grid { grid-template-columns: 1fr; } }
    `,
  ];
}

if (!customElements.get("cp-curve")) customElements.define("cp-curve", CpCurve);
