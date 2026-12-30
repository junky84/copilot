import { LitElement, css, html, nothing, svg } from "lit";
// ECharts is large: loaded on demand as a separate chunk, only when this view is opened
import type { ChartOption, ChartTheme } from "./echart";
import { loadCostDays, sumCosts, type CostDay, type CostTotals } from "../data/costs";
import { loadBaseline, simBaseline } from "../data/baseline";
import { addDays, isoDay, loadExportDays, parseDay, toCsv } from "../data/export";
import { fmtNum, getLang, t } from "../i18n";
import { icon, ui } from "../styles";
import type { Hass, Plant } from "../types";
import type { ValueSource } from "../data/values";
import type { Simulator } from "../sim/simulator";
import {
  AMPEL_COLOR,
  ampel,
  hassEfficiency,
  liveCop,
  midnight,
  simEfficiency,
  spf,
  type EfficiencyData,
  type Energy,
} from "../data/efficiency";

const REFRESH_LIVE_MS = 10 * 60_000;
const REFRESH_DEMO_MS = 5_000;

function spfColor(v: number | undefined): string {
  if (v === undefined) return "#8b949e";
  return v >= 3.5 ? AMPEL_COLOR.green : v >= 3 ? AMPEL_COLOR.yellow : AMPEL_COLOR.red;
}

let echartLoad: Promise<unknown> | null = null;

export class CpEfficiency extends LitElement {
  private _chartKey = "";

  connectedCallback(): void {
    super.connectedCallback();
    echartLoad ??= import("./echart").catch((e) => {
      echartLoad = null;
      console.error("COPilot: chart module failed to load", e);
    });
  }

  private _chartOption?: (th: ChartTheme) => ChartOption;
  static properties = {
    plant: { attribute: false },
    src: { attribute: false },
    hass: { attribute: false },
    sim: { attribute: false },
    version: { type: Number },
    _data: { state: true },
    _error: { state: true },
    _costs: { state: true },
    _from: { state: true },
    _to: { state: true },
    _csvBusy: { state: true },
    _csvMsg: { state: true },
  };
  /** export range, yyyy-mm-dd; empty = default (the last year up to yesterday) */
  private _from = "";
  private _to = "";
  private _csvBusy = false;
  private _csvMsg = "";
  private _costs: CostDay[] = [];
  private _costKey = "";
  private _costOption?: (th: ChartTheme) => ChartOption;
  plant!: Plant;
  src!: ValueSource;
  hass?: Hass;
  sim: Simulator | null = null;
  version = 0;
  private _data: EfficiencyData | null = null;
  private _error = "";
  private _loadedAt = 0;
  private _loadedFor: unknown = null;

  protected willUpdate(): void {
    const key = this.sim || this.plant;
    const age = Date.now() - this._loadedAt;
    if (key !== this._loadedFor || age > (this.sim ? REFRESH_DEMO_MS : REFRESH_LIVE_MS)) {
      this._loadedFor = key;
      this._loadedAt = Date.now();
      this._load();
    }
  }

  private async _load(): Promise<void> {
    try {
      this._error = "";
      if (this.sim) this._data = simEfficiency(this.sim);
      else if (this.hass && !this.hass.__standalone) this._data = await hassEfficiency(this.hass, this.plant);
      const daily = (this._data?.daily || []).slice(-30);
      const live = this.hass && !this.hass.__standalone ? this.hass : undefined;
      this._costs = await loadCostDays(daily, this.plant, this.sim, live, await this._oldCost(live));
    } catch (err: any) {
      this._error = err?.message || String(err);
    }
  }

  /** Old heating's cost per day from the before / after heating line, when set up. */
  private async _oldCost(live?: Hass): Promise<Map<number, number> | undefined> {
    try {
      const b = this.sim ? simBaseline(this.sim, this.plant) : live && this.plant.settings.baseline?.enabled ? await loadBaseline(live, this.plant) : undefined;
      if (!b?.fit || !b.compare.length) return undefined;
      // demo: yesterday and today come from the running simulator, not from the synthetic days of the comparison
      const lastSynthetic = this.sim ? new Date(this.sim.time * 1000).setHours(0, 0, 0, 0) - 86400_000 : Infinity;
      return new Map(b.compare.filter((d) => d.day < lastSynthetic).map((d) => [d.day, d.costOld]));
    } catch {
      return undefined;
    }
  }

  private _live() {
    const live = liveCop(this.plant, this.src);
    const R = 62;
    const C = 2 * Math.PI * R;
    const frac = live ? Math.min(1, live.cop / 7) : 0;
    const color = live ? AMPEL_COLOR[live.ampel] : "var(--cp-muted)";
    return html`<div class="card live">
      <div class="cap">${t("eff.live")}</div>
      <div class="gauge">
        <svg viewBox="0 0 160 160">
          <circle cx="80" cy="80" r=${R} class="track" />
          ${svg`<circle cx="80" cy="80" r=${R} class="bar" style="stroke:${color};stroke-dasharray:${C * frac} ${C}" />`}
        </svg>
        <div class="gv">
          <span class="big" style="color:${color}">${live ? fmtNum(live.cop, 1) : "–"}</span>
          <span class="muted">COP</span>
        </div>
      </div>
      ${live
        ? html`<div class="lv-row"><span>${t("eff.expected", { out: fmtNum(live.tOut, 0), flow: fmtNum(live.tFlow, 0) })}</span><b>${fmtNum(live.expected, 1)}</b></div>
            <div class="lv-row"><span>${t("eff.ratio")}</span><b style="color:${color}">${fmtNum(live.ratio * 100, 0)} %</b></div>
            <div class="verdict" style="border-color:${color}">${t(`eff.ampel.${live.ampel}`)}</div>`
        : html`<p class="muted small">${t("eff.no_live")}</p>`}
    </div>`;
  }

  private _tile(key: string, e: Energy | null, estimated: boolean) {
    const v = spf(e);
    const dhwShare = e && e.heat > 0 ? e.heatDhw / e.heat : undefined;
    const auxShare = e && e.el > 0 ? e.aux / e.el : undefined;
    return html`<div class="card tile">
      <div class="cap">${t(`eff.${key}`)} ${estimated ? html`<span class="est">${t("eff.estimate")}</span>` : nothing}</div>
      <div class="spf" style="color:${spfColor(v)}">${v !== undefined ? fmtNum(v, 2) : "–"}<small>${key === "today" || key === "yesterday" ? "AZ" : "JAZ"}</small></div>
      <div class="kv"><span>${t("eff.heat")}</span><b>${e ? fmtNum(e.heat, e.heat >= 100 ? 0 : 1) : "–"} kWh</b></div>
      <div class="kv"><span>${t("eff.el")}</span><b>${e ? fmtNum(e.el, e.el >= 100 ? 0 : 1) : "–"} kWh</b></div>
      <div class="kv"><span>${t("eff.dhw_share")}</span><b>${dhwShare !== undefined ? fmtNum(dhwShare * 100, 0) + " %" : "–"}</b></div>
      <div class="kv"><span>${t("eff.aux_share")}</span><b>${auxShare !== undefined ? fmtNum(auxShare * 100, 1) + " %" : "–"}</b></div>
    </div>`;
  }

  private _chart(d: EfficiencyData) {
    const days = d.daily.slice(-30);
    if (!days.length) return nothing;
    const locale = getLang() === "de" ? "de-DE" : "en-GB";
    const label = (ms: number) => new Date(ms).toLocaleDateString(locale, { day: "2-digit", month: "2-digit" });
    const longLabel = (ms: number) => new Date(ms).toLocaleDateString(locale, { weekday: "short", day: "2-digit", month: "2-digit" });
    const key = JSON.stringify(days);
    if (key !== this._chartKey) {
      this._chartKey = key;
      this._chartOption = (th: ChartTheme): ChartOption => ({
        animationDuration: 400,
        textStyle: { fontFamily: "inherit" },
        grid: { left: 8, right: 8, top: 46, bottom: 8, containLabel: true },
        legend: {
          top: 0,
          right: 0,
          itemWidth: 12,
          itemHeight: 12,
          textStyle: { color: th.muted },
          inactiveColor: th.border,
          data: [t("eff.heat"), t("eff.el"), { name: t("eff.spf_short"), icon: "circle" }],
        },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow", shadowStyle: { color: "rgba(127,127,127,0.12)" } },
          backgroundColor: th.surface,
          borderColor: th.border,
          textStyle: { color: th.text, fontSize: 12 },
          formatter: (items: any) => {
            const list = Array.isArray(items) ? items : [items];
            const i = list[0]?.dataIndex ?? 0;
            const rows = list
              .map((it: any) => {
                const v = it.value;
                if (v === null || v === undefined || v === "-") return "";
                const unit = it.seriesIndex === 2 ? "" : " kWh";
                return `<div style="display:flex;gap:10px;justify-content:space-between"><span>${it.marker}${it.seriesName}</span><b>${fmtNum(v, it.seriesIndex === 2 ? 2 : 1)}${unit}</b></div>`;
              })
              .join("");
            return `<div style="margin-bottom:4px;font-weight:700">${longLabel(days[i].day)}</div>${rows}`;
          },
        },
        dataZoom: [{ type: "inside", minValueSpan: 5 }],
        xAxis: {
          type: "category",
          data: days.map((x) => label(x.day)),
          axisLine: { lineStyle: { color: th.border } },
          axisTick: { show: false },
          axisLabel: { color: th.muted, hideOverlap: true },
        },
        yAxis: [
          {
            type: "value",
            name: "kWh",
            nameTextStyle: { color: th.muted, align: "left" },
            axisLabel: { color: th.muted },
            splitLine: { lineStyle: { color: th.border, type: "dashed" } },
          },
          {
            type: "value",
            name: t("eff.spf_short"),
            min: 0,
            max: 6,
            interval: 2,
            nameTextStyle: { color: th.muted, align: "right" },
            axisLabel: { color: th.muted },
            splitLine: { show: false },
          },
        ],
        series: [
          {
            name: t("eff.heat"),
            type: "bar",
            data: days.map((x) => Math.round(x.heat * 10) / 10),
            itemStyle: { color: "#ff8a3d", borderRadius: [3, 3, 0, 0] },
            barGap: "10%",
            barCategoryGap: "35%",
          },
          {
            name: t("eff.el"),
            type: "bar",
            data: days.map((x) => Math.round(x.el * 10) / 10),
            itemStyle: { color: "#4d9fff", borderRadius: [3, 3, 0, 0] },
          },
          {
            name: t("eff.spf_short"),
            type: "line",
            yAxisIndex: 1,
            smooth: 0.3,
            symbol: "circle",
            symbolSize: 7,
            connectNulls: true,
            lineStyle: { color: th.text, width: 1.5, type: "dashed", opacity: 0.7 },
            data: days.map((x) => {
              const v = spf(x);
              return v === undefined ? null : { value: Math.round(v * 100) / 100, itemStyle: { color: spfColor(v) } };
            }),
            markLine: {
              silent: true,
              symbol: "none",
              label: { show: false },
              lineStyle: { color: AMPEL_COLOR.yellow, type: "dotted", opacity: 0.6 },
              data: [{ yAxis: 3 }],
            },
          },
        ],
      });
    }
    return html`<div class="card chart">
      <div class="cap">${t("eff.daily")}</div>
      <cp-echart .option=${this._chartOption}></cp-echart>
      ${d.estimated.month ? html`<p class="muted small">${t("eff.demo_note")}</p>` : nothing}
    </div>`;
  }

  // ------------------------------------------------------------ costs

  private _costTile(key: string, c: CostTotals | null) {
    const eur = (v: number) => `${fmtNum(v, v >= 100 ? 0 : 2)} €`;
    const share = c && c.el > 0.05 && !c.noShare ? c.self / c.el : undefined;
    const perKwh = c && c.heat > 0.1 ? (c.cost + c.feedLoss) / c.heat : undefined;
    const saved = c && c.gas > 0.01 ? c.gas - c.cost - c.feedLoss : undefined;
    return html`<div class="card tile">
      <div class="cap">${t(`cost.${key}`)}${c?.estimated ? html` <span class="est">${t("eff.estimate")}</span>` : nothing}</div>
      <div class="spf">${c ? eur(c.cost) : "–"}<small>${t("cost.grid_cost")}</small></div>
      <div class="kv"><span>${t("cost.pv_share")}</span><b>${share !== undefined ? fmtNum(share * 100, 0) + " %" : "–"}</b></div>
      <div class="kv"><span>${t("cost.feed_loss")}</span><b>${c && !c.noShare ? eur(c.feedLoss) : "–"}</b></div>
      <div class="kv"><span>${t("cost.per_kwh")}</span><b>${perKwh !== undefined ? fmtNum(perKwh * 100, 1) + " ct" : "–"}</b></div>
      <div class="kv"><span>${t(c?.gasBaseline ? "cost.vs_old" : "cost.vs_gas")}</span><b>${c ? eur(c.gas) : "–"}</b></div>
      <div class="kv" title=${t("cost.saved_tip")}><span>${t(saved !== undefined && saved < 0 ? "cost.extra" : "cost.saved")}</span><b class=${saved !== undefined && saved >= 0 ? "good" : ""}>${c && saved !== undefined ? html`${eur(Math.abs(saved))} <small>(${fmtNum((Math.abs(saved) / c.gas) * 100, 0)} %)</small>` : "–"}</b></div>
    </div>`;
  }

  private _costSection() {
    const days = this._costs;
    if (!days.length) return nothing;
    const today = days[days.length - 1];
    const yesterday = days.length > 1 ? days[days.length - 2] : null;
    const key = JSON.stringify(days.map((d) => [d.day, d.grid, d.self, d.cost]));
    if (key !== this._costKey) {
      this._costKey = key;
      const locale = getLang() === "de" ? "de-DE" : "en-GB";
      const label = (ms: number) => new Date(ms).toLocaleDateString(locale, { day: "2-digit", month: "2-digit" });
      this._costOption = (th: ChartTheme): ChartOption => ({
        animationDuration: 400,
        textStyle: { fontFamily: "inherit" },
        grid: { left: 8, right: 8, top: 46, bottom: 8, containLabel: true },
        legend: { top: 0, right: 0, itemWidth: 12, itemHeight: 12, textStyle: { color: th.muted }, inactiveColor: th.border },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow", shadowStyle: { color: "rgba(127,127,127,0.12)" } },
          backgroundColor: th.surface,
          borderColor: th.border,
          textStyle: { color: th.text, fontSize: 12 },
          valueFormatter: (v: any) => (typeof v === "number" ? fmtNum(v, 2) : String(v)),
        },
        dataZoom: [{ type: "inside", minValueSpan: 5 }],
        xAxis: { type: "category", data: days.map((d) => label(d.day)), axisLine: { lineStyle: { color: th.border } }, axisTick: { show: false }, axisLabel: { color: th.muted, hideOverlap: true } },
        yAxis: [
          { type: "value", name: "kWh", nameTextStyle: { color: th.muted, align: "left" }, axisLabel: { color: th.muted }, splitLine: { lineStyle: { color: th.border, type: "dashed" } } },
          { type: "value", name: "€", nameTextStyle: { color: th.muted, align: "right" }, axisLabel: { color: th.muted }, splitLine: { show: false } },
        ],
        series: [
          { name: t("cost.grid_kwh"), type: "bar", stack: "el", data: days.map((d) => Math.round(d.grid * 10) / 10), itemStyle: { color: "#4d9fff" }, barCategoryGap: "35%" },
          { name: t("cost.self_kwh"), type: "bar", stack: "el", data: days.map((d) => Math.round(d.self * 10) / 10), itemStyle: { color: "#ffc93c", borderRadius: [3, 3, 0, 0] } },
          { name: t("cost.cost_eur"), type: "line", yAxisIndex: 1, smooth: 0.3, symbol: "circle", symbolSize: 6, data: days.map((d) => Math.round(d.cost * 100) / 100), lineStyle: { color: "#3ddc97", width: 2 }, itemStyle: { color: "#3ddc97" } },
        ],
      });
    }
    return html`
      <h3 class="sec">${t("cost.title")}</h3>
      <div class="tiles">
        ${this._costTile("today", sumCosts([today]))}
        ${this._costTile("yesterday", yesterday ? sumCosts([yesterday]) : null)}
        ${this._costTile("days30", sumCosts(days))}
      </div>
      <div class="card chart">
        <div class="cap">${t("cost.daily")}</div>
        <cp-echart .option=${this._costOption}></cp-echart>
        <p class="muted small">${days.some((d) => d.noShare) ? t("cost.no_share") : ""} ${t("cost.hint")}</p>
      </div>`;
  }

  // ------------------------------------------------------------ export

  private async _exportCsv(from: string, to: string): Promise<void> {
    if (this._csvBusy) return;
    this._csvBusy = true;
    this._csvMsg = "";
    try {
      const live = this.hass && !this.hass.__standalone ? this.hass : undefined;
      const days = await loadExportDays(this.plant, this.sim, live, parseDay(from), parseDay(to));
      if (!days.length) {
        this._csvMsg = t("csv.empty");
        return;
      }
      const a = document.createElement("a");
      // byte order mark: Excel reads the file as UTF-8 only with it
      a.href = URL.createObjectURL(new Blob(["\ufeff", toCsv(days, this.plant)], { type: "text/csv;charset=utf-8" }));
      a.download = `copilot-${isoDay(days[0].day)}_${isoDay(days[days.length - 1].day)}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      this._csvMsg = t("csv.done", { n: days.length });
    } catch (err: any) {
      this._csvMsg = err?.message || String(err);
    } finally {
      this._csvBusy = false;
    }
  }

  private _exportSection() {
    // only complete days: up to yesterday
    const last = addDays(midnight(this.sim ? new Date(this.sim.time * 1000) : new Date()), -1);
    const max = isoDay(last);
    const from = this._from || isoDay(addDays(last, -364));
    const to = this._to || max;
    const valid = from <= to && to <= max;
    return html`<div class="card">
      <div class="cap">${t("csv.title")}</div>
      <div class="csv">
        <label class="field">${t("csv.from")}<input type="date" .value=${from} max=${to} @change=${(e: Event) => (this._from = (e.target as HTMLInputElement).value)} /></label>
        <label class="field">${t("csv.to")}<input type="date" .value=${to} min=${from} max=${max} @change=${(e: Event) => (this._to = (e.target as HTMLInputElement).value)} /></label>
        <button ?disabled=${!valid || this._csvBusy} @click=${() => this._exportCsv(from, to)}>${icon("download")} ${t("csv.button")}</button>
        <span class="muted">${this._csvMsg}</span>
      </div>
      <p class="muted small">${t("csv.hint")}</p>
    </div>`;
  }

  render() {
    const d = this._data;
    return html`
      <div class="grid">
        ${this._live()}
        <div class="tiles">
          ${this._tile("today", d?.today ?? null, false)}
          ${this._tile("yesterday", d?.yesterday ?? null, false)}
          ${this._tile("month", d?.month ?? null, !!d?.estimated.month)}
          ${this._tile("year", d?.year ?? null, !!d?.estimated.year)}
        </div>
      </div>
      ${this._error ? html`<div class="card err">${this._error}</div>` : nothing}
      ${d?.missing ? html`<div class="card hint">${t(`eff.missing.${d.missing}`)}</div>` : nothing}
      ${d ? this._chart(d) : nothing}
      ${this._costSection()}
      ${this._exportSection()}
    `;
  }

  static styles = [
    ui,
    css`
      :host { display: grid; gap: 12px; align-content: start; }
      .grid { display: grid; grid-template-columns: 280px 1fr; gap: 12px; }
      .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
      .cap { font-size: 11px; text-transform: uppercase; letter-spacing: 0.7px; color: var(--cp-muted); font-weight: 700; }
      .live { display: grid; gap: 8px; justify-items: center; }
      .gauge { position: relative; width: 170px; height: 170px; }
      .gauge svg { width: 100%; height: 100%; transform: rotate(-90deg); }
      .track { fill: none; stroke: var(--cp-surface-2); stroke-width: 12; }
      .bar { fill: none; stroke-width: 12; stroke-linecap: round; transition: stroke-dasharray 0.6s; }
      .gv { position: absolute; inset: 0; display: grid; place-content: center; text-align: center; }
      .big { font-size: 40px; font-weight: 800; font-variant-numeric: tabular-nums; line-height: 1; }
      .lv-row { display: flex; justify-content: space-between; width: 100%; font-size: 13px; color: var(--cp-muted); gap: 8px; }
      .lv-row b { color: var(--cp-text); }
      .verdict { width: 100%; text-align: center; font-size: 13px; font-weight: 700; padding: 6px; border-radius: 10px; border: 1px solid; }
      .tile { display: grid; gap: 6px; align-content: start; }
      .spf { font-size: 34px; font-weight: 800; font-variant-numeric: tabular-nums; }
      .spf small { font-size: 12px; color: var(--cp-muted); margin-left: 6px; font-weight: 700; }
      .kv { display: flex; justify-content: space-between; font-size: 13px; color: var(--cp-muted); }
      .kv b { color: var(--cp-text); font-variant-numeric: tabular-nums; }
      .est { font-size: 10px; color: var(--cp-notice); border: 1px solid currentColor; border-radius: 6px; padding: 0 5px; margin-left: 4px; text-transform: none; letter-spacing: 0; }
      .chart .cap { margin-bottom: 4px; }
      .head { margin-bottom: 6px; }
      .lg { display: inline-flex; gap: 5px; align-items: center; font-size: 12px; color: var(--cp-muted); }
      .lg i { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
      .lg i.dot { border-radius: 50%; background: var(--cp-text); }
      .grid line.grid, line.grid { stroke: var(--cp-border); }
      .axis { fill: var(--cp-muted); font-size: 10px; }
      .small { font-size: 12px; margin: 6px 0 0; }
      .sec { margin: 18px 0 10px; font-size: 15px; }
      b.good { color: #3ddc97; }
      .tiles + .chart { margin-top: 12px; }
      .csv { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; margin-top: 8px; font-size: 13px; }
      .csv input { width: 150px; }
      .hint { font-size: 13px; color: var(--cp-warn); }
      .err { color: var(--cp-error); }
      @media (max-width: 800px) { .grid { grid-template-columns: 1fr; } }
    `,
  ];
}

if (!customElements.get("cp-efficiency")) customElements.define("cp-efficiency", CpEfficiency);

export { ampel };
