/* Flexi-Khata AI core: a per-shop sales forecaster that learns ONLY from past settlements.
   Model: Bayesian-style ridge regression on log(daily QR sales) with weekday, trend, festival and rain
   effects. Festival and rain effects are shrunk towards what similar shops experienced (pooled prior), so a
   shop with little history still gets a sensible estimate. It is re-fitted after every settlement.
   Nothing in this file may read the simulator's future (FK.projection). The tests check that. */
(function (root) {
  'use strict';
  const FK = root.FK, DAY = 86400000;
  const { clamp, mean, iso, addDays, roundTo } = FK;

  /* Public calendar: a major festival counts 1, a minor one 0.5. Known in advance to everyone. */
  function calendar(key) {
    let fest = 0, rain = 0;
    for (const e of FK.EVENTS) if (key >= e.from && key <= e.to) {
      if (e.kind === 'festival') fest = Math.max(fest, e.w == null ? 1 : 0.5); else rain = 1;
    }
    return { fest, rain };
  }
  const P = 11; // intercept, 7 weekdays, trend, festival, rain
  function features(date, t, flags) {
    const x = new Array(P).fill(0);
    x[0] = 1; x[1 + date.getDay()] = 1; x[8] = t / 90; x[9] = flags.fest; x[10] = flags.rain;
    return x;
  }
  function solve(A, b) { // Gaussian elimination with pivoting
    const n = b.length, M = A.map((r, i) => r.concat(b[i]));
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      [M[c], M[p]] = [M[p], M[c]];
      for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
    }
    return M.map((r, i) => r[n] / r[i]);
  }
  const DEFAULT_PRIOR = { fest: 0.2, rain: -0.3 };

  /** Fit one shop. `days` = past settlements only: [{ iso|date, net }]. */
  function fit(days, prior) {
    prior = prior || DEFAULT_PRIOR;
    const rows = days.filter(d => d.net > 0).map(d => {
      const key = d.iso || d.date, [y, m, dd] = key.split('-').map(Number);
      return { key, date: new Date(y, m - 1, dd), y: Math.log(d.net) };
    });
    const last = rows[rows.length - 1].date, n = rows.length;
    const X = rows.map(r => features(r.date, Math.round((r.date - last) / DAY), calendar(r.key)));
    const lambda = [0.001, 1, 1, 1, 1, 1, 1, 1, 12, 2, 2], centre = new Array(P).fill(0);
    centre[9] = prior.fest; centre[10] = prior.rain;
    let w = rows.map(r => Math.pow(0.5, (last - r.date) / DAY / 60)), beta;
    // Robust re-weighting: an unexplained one-off dip must not drag the normal level down.
    for (let it = 0; it < 4; it++) {
      const A = Array.from({ length: P }, () => new Array(P).fill(0)), b = new Array(P).fill(0);
      for (let i = 0; i < n; i++) for (let j = 0; j < P; j++) {
        b[j] += w[i] * X[i][j] * rows[i].y;
        for (let k = 0; k < P; k++) A[j][k] += w[i] * X[i][j] * X[i][k];
      }
      for (let j = 0; j < P; j++) { A[j][j] += lambda[j]; b[j] += lambda[j] * centre[j]; }
      beta = solve(A, b);
      const res = X.map((x, i) => rows[i].y - dot(x, beta)), s = mad(res);
      w = rows.map((r, i) => Math.pow(0.5, (last - r.date) / DAY / 60) * Math.min(1, 2 * s / Math.max(1e-6, Math.abs(res[i]))));
    }
    const res = X.map((x, i) => rows[i].y - dot(x, beta));
    const abs = res.map(Math.abs).sort((a, b) => a - b);
    // 80% band from the shop's own errors, widened a little for parameter uncertainty
    const band = abs[Math.min(n - 1, Math.floor(0.8 * n))] * (1 + P / n);
    return { beta, last, n, sigma: mad(res), band, res, keys: rows.map(r => r.key), festLift: Math.exp(beta[9]) - 1, rainHit: Math.exp(beta[10]) - 1 };
  }
  const dot = (x, b) => x.reduce((s, v, i) => s + v * b[i], 0);
  function mad(a) { const s = a.map(Math.abs).sort((x, y) => x - y); return Math.max(0.03, 1.4826 * s[Math.floor(s.length / 2)]); }

  /** Forecast the next n days. Rain is only used when an alert is passed in; otherwise it is unknown. */
  function predict(model, n, opts) {
    opts = opts || {};
    const out = [];
    for (let h = 1; h <= n; h++) {
      const date = addDays(model.last, h), key = iso(date), cal = calendar(key);
      let mu = dot(features(date, Math.min(h, 30), { fest: cal.fest, rain: 0 }), model.beta);
      // a detected dip is expected to fade over about a week
      if (opts.shock) mu += opts.shock.size * (h <= 5 ? 1 : h <= 7 ? 0.5 : 0);
      const b = model.band * (1 + 0.01 * h);
      const net = Math.round(Math.exp(mu));
      out.push({ date, iso: key, dow: date.getDay(), net, lo: Math.round(Math.exp(mu - b)), hi: Math.round(Math.exp(mu + b)), tags: cal.fest ? [FK.EVENTS.find(e => e.kind === 'festival' && key >= e.from && key <= e.to).label] : [] });
    }
    return out;
  }

  /** Dip detector: are the latest settlements far below what the model expected for those exact days? */
  function detectShock(days, prior) {
    if (days.length < 40) return null;
    let best = null;
    for (const k of [1, 2, 3]) {
      const past = days.slice(0, -k), recent = days.slice(-k), model = fit(past, prior), exp = predict(model, k);
      const gaps = recent.map((d, i) => Math.log(d.net / exp[i].net));
      const z = gaps.reduce((s, g) => s + g, 0) / (model.sigma * 1.15 * Math.sqrt(k));
      const lastGap = gaps[k - 1];
      if (z < -2.8 && lastGap < -0.22 && (!best || z < best.raw)) best = { raw: z, z: +z.toFixed(1), size: clamp(mean(gaps), -1, 0), drop: 1 - Math.exp(mean(gaps)), days: k };
    }
    return best;
  }

  /** What other shops' festivals and rain looked like. Leave the shop itself out. */
  function poolPrior(seriesList) {
    if (!seriesList.length) return DEFAULT_PRIOR;
    const ms = seriesList.map(s => fit(s));
    return { fest: mean(ms.map(m => m.beta[9])), rain: mean(ms.map(m => m.beta[10])) };
  }

  /** Rolling test: at each cut-off train on the past only, then score the next `h` days against what happened. */
  function backtest(days, from, h, priorAt) {
    const e = { model: 0, week: 0, avg4: 0, act: 0, inBand: 0, n: 0 };
    for (let c = from; c + h <= days.length; c++) {
      const past = days.slice(0, c), model = fit(past, priorAt ? priorAt(c) : undefined), f = predict(model, h);
      for (let i = 0; i < h; i++) {
        const a = days[c + i].net, wk = days[c + i - 7 * Math.ceil((i + 1) / 7)].net;
        const a4 = mean([1, 2, 3, 4].map(k => days[c + i - 7 * k - 7 * Math.floor(i / 7)]).filter(Boolean).map(d => d.net));
        e.model += Math.abs(f[i].net - a); e.week += Math.abs(wk - a); e.avg4 += Math.abs(a4 - a); e.act += a;
        if (a >= f[i].lo && a <= f[i].hi) e.inBand++; e.n++;
      }
    }
    return e;
  }

  /**
   * Tonight's repayment. The AI plans the rest of the loan against the forecast, then protects the shop:
   *   below the floor            -> Rs 0
   *   weak tomorrow / dip / bill -> minimum share, so cash stays in the till
   *   otherwise                  -> the share that clears the loan around the target day, more on strong days
   */
  function decideSweep(p) {
    const { inflow, floor, avg, capPct, remaining, next, loanDay, shock, billDue } = p;
    const cap = capPct / 100, min = Math.min(0.05, cap);
    if (inflow < floor) return { action: 'pause', sweep: 0, rate: 0, reason: 'below_floor' };
    const H = clamp(45 - loanDay, 10, 45), ahead = next.slice(0, H).reduce((s, d) => s + d.net, 0);
    const need = remaining / (ahead + inflow) * 1.15;
    let rate = clamp(need * clamp(inflow / avg, 0.7, 1.5), min, cap), reason = rate >= cap - 1e-9 ? 'strong_day' : 'on_plan';
    if (shock) { rate = min; reason = 'dip_detected'; }
    else if (next[0] && next[0].lo < floor * 0.9) { rate = min; reason = 'weak_tomorrow'; }
    else if (billDue) { rate = Math.min(rate, Math.max(min, (min + cap) / 2)); reason = 'bill_due'; }
    const sweep = Math.round(Math.min(inflow * rate, inflow - floor, remaining));
    return { action: 'sweep', sweep, rate: sweep / inflow, reason };
  }

  /** Largest loan that still clears in 60 days if every day lands at the bottom of the forecast range. */
  function safeAmount(uw, fc) {
    const cap = uw.capPct / 100;
    const collect = fc.slice(0, 60).reduce((s, d) => s + (d.lo < uw.floor ? 0 : Math.min(d.lo * cap, d.lo - uw.floor)), 0);
    return collect / (1 + uw.feePct);
  }

  Object.assign(FK, { calendar, fit, predict, detectShock, poolPrior, backtest, decideSweep, safeAmount });
})(typeof window !== 'undefined' ? window : globalThis);
