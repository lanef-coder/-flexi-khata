/* Flexi-Khata engine: seeded data, cash-flow underwriting, pay-as-you-earn sweep and the Moment engine.
   Shared by the backend (server/server.mjs) and the pitch console (index.html). */
(function (root) {
  'use strict';

  /* ---------- utilities ---------- */
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const roundTo = (v, s) => Math.round(v / s) * s;
  const mean = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  const std = a => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))); };
  const DAY = 86400000;
  const addDays = (d, n) => new Date(d.getTime() + n * DAY);
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  /** Mulberry32: tiny deterministic PRNG so every reload shows identical numbers. */
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  /** Standard normal via Box–Muller. */
  function gauss(r) { let u = 0; while (u === 0) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); }

  /* ---------- fixed demo clock (keeps data deterministic) ---------- */
  const TODAY = new Date(2026, 11, 15);            // 15 Dec 2026, demo "today"
  const HIST_START = addDays(TODAY, -90);          // 16 Sep 2026

  /* ---------- calendar events (Bengaluru, Sep 2026 – Apr 2027) ----------
     kind: 'rain' or 'festival'. Each merchant reacts with its own elasticity. */
  const EVENTS = [
    { from: '2026-10-09', to: '2026-10-14', kind: 'rain',     label: 'Late-monsoon rain' },
    { from: '2026-10-18', to: '2026-10-20', kind: 'festival', label: 'Dussehra' },
    { from: '2026-11-01', to: '2026-11-01', kind: 'festival', label: 'Pre-Diwali weekend', w: .4 },
    { from: '2026-11-05', to: '2026-11-09', kind: 'festival', label: 'Diwali' },
    { from: '2026-11-23', to: '2026-11-26', kind: 'rain',     label: 'Unseasonal rain' },
    { from: '2026-12-24', to: '2026-12-25', kind: 'festival', label: 'Christmas', w: .6 },
    { from: '2026-12-31', to: '2027-01-01', kind: 'festival', label: 'New Year', w: .6 },
    { from: '2027-01-13', to: '2027-01-15', kind: 'festival', label: 'Sankranti' },
  ];
  function eventsOn(dateIso) { return EVENTS.filter(e => dateIso >= e.from && dateIso <= e.to); }

  /* ---------- merchant personas ---------- */
  const MERCHANTS = [
    {
      id: 'kirana', city: 'Bengaluru', lang: 'kn', icon: 'basket', short: 'Indiranagar Kirana', name: 'Sri Lakshmi Kirana & General Stores',
      area: 'Indiranagar, 100 Ft Road', category: 'Kirana / FMCG', tenureMonths: 28, seed: 4101,
      base: 11400, dow: [1.20, 0.93, 0.88, 0.90, 0.95, 1.04, 1.18], vol: 0.10, refund: 0.006, trend: 0.0011,
      ticket: 138, rainElastic: 0.70, festElastic: 1.45, need: 'Sankranti restock: rice, oil, jaggery, sweets',
      owner: 'Manjunath', costRatio: 0.80, supplierShare: 0.55, restockDow: 1, supplier: 'FMCG distributor, KR Market',
      asset: { label: 'Second chest freezer for dairy & ice cream', cost: 32000 },
    },
    {
      id: 'tiffin', city: 'Bengaluru', lang: 'kn', icon: 'food', short: 'Jayanagar Tiffin Corner', name: 'Annapoorna Tiffin Corner',
      area: 'Jayanagar 4th Block', category: 'Tiffin / quick-service food', tenureMonths: 15, seed: 7207,
      base: 5300, dow: [1.32, 0.94, 0.90, 0.92, 0.95, 1.02, 1.16], vol: 0.15, refund: 0.002, trend: 0.0006,
      ticket: 72, rainElastic: 0.58, festElastic: 1.25, need: 'New dosa tawa, bulk rava and ghee stock',
      owner: 'Savitha', costRatio: 0.55, supplierShare: 0.60, restockDow: 6, supplier: 'Rice, rava & ghee wholesaler, Yeshwanthpur APMC',
      asset: { label: 'Commercial dosa tawa + 2-burner range', cost: 24000 },
    },
    {
      id: 'fashion', city: 'Bengaluru', lang: 'hi', icon: 'apparel', short: 'Koramangala Fashion', name: 'Trendz Fashion & Accessories',
      area: 'Koramangala 5th Block', category: 'Apparel & accessories', tenureMonths: 9, seed: 9313,
      base: 14200, dow: [1.45, 0.68, 0.72, 0.76, 0.82, 1.05, 1.42], vol: 0.17, refund: 0.028, trend: 0.0019,
      ticket: 640, rainElastic: 0.55, festElastic: 1.60, need: 'Year-end & Sankranti ethnic-wear inventory',
      owner: 'Imran', costRatio: 0.60, supplierShare: 0.50, restockDow: 2, supplier: 'Wholesale textile supplier, Chickpet',
      asset: { label: 'Display racks & trial-room lighting', cost: 40000 },
    },
    {
      id: 'dadar', city: 'Mumbai', lang: 'mr', icon: 'basket', short: 'Dadar Kirana', name: 'Shree Ganesh Provision Stores',
      area: 'Dadar West, Ranade Road', category: 'Kirana / FMCG', tenureMonths: 34, seed: 5151,
      base: 13200, dow: [1.16, 0.95, 0.90, 0.92, 0.96, 1.05, 1.15], vol: 0.10, refund: 0.005, trend: 0.0010,
      ticket: 150, rainElastic: 0.66, festElastic: 1.40, need: 'Sankranti til-gul, jaggery and festive stock',
      owner: 'Santosh', costRatio: 0.80, supplierShare: 0.55, restockDow: 1, supplier: 'FMCG distributor, Masjid Bunder',
      asset: { label: 'Visi-cooler for cold drinks & dairy', cost: 30000 },
    },
    {
      id: 'vadapav', city: 'Mumbai', lang: 'mr', icon: 'food', short: 'Andheri Vada Pav', name: 'Sai Krupa Vada Pav Centre',
      area: 'Andheri East, near station', category: 'Street food', tenureMonths: 20, seed: 6262,
      base: 6100, dow: [0.78, 1.08, 1.04, 1.03, 1.05, 1.12, 0.95], vol: 0.14, refund: 0.001, trend: 0.0008,
      ticket: 45, rainElastic: 0.55, festElastic: 1.15, need: 'Bulk oil, besan and pav supply',
      owner: 'Sunita', costRatio: 0.50, supplierShare: 0.60, restockDow: 6, supplier: 'Pav bakery & oil wholesaler, Andheri',
      asset: { label: 'Second gas bhatti + steel counter', cost: 22000 },
    },
    {
      id: 'mobile', city: 'Mumbai', lang: 'hi', icon: 'phone', short: 'Lamington Rd Mobiles', name: 'Royal Mobile Accessories',
      area: 'Lamington Road, Grant Road', category: 'Electronics & accessories', tenureMonths: 12, seed: 8383,
      base: 16800, dow: [0.55, 1.05, 1.00, 1.00, 1.02, 1.12, 1.25], vol: 0.18, refund: 0.022, trend: 0.0017,
      ticket: 520, rainElastic: 0.60, festElastic: 1.50, need: 'New-year phone cover & charger inventory',
      owner: 'Farhan', costRatio: 0.65, supplierShare: 0.50, restockDow: 2, supplier: 'Importer-wholesaler, Manish Market',
      asset: { label: 'Display cabinet & billing PC', cost: 38000 },
    },
  ];

  /* ---------- merchant builder: turn a few sliders into a full persona ---------- */
  const CATEGORY_PRESETS = {
    kirana:  { label: 'Kirana / FMCG',            icon: 'basket', dow: [1.18, 0.93, 0.89, 0.91, 0.95, 1.04, 1.16], ticket: 140, rainElastic: 0.68, festElastic: 1.42, costRatio: 0.80, supplierShare: 0.55, restockDow: 1, supplier: 'FMCG distributor', asset: { label: 'Chest freezer', cost: 30000 }, need: 'Festive stock-up' },
    food:    { label: 'Food / tiffin',            icon: 'food', dow: [1.25, 0.96, 0.92, 0.93, 0.96, 1.03, 1.12], ticket: 70,  rainElastic: 0.57, festElastic: 1.22, costRatio: 0.55, supplierShare: 0.60, restockDow: 6, supplier: 'Grocery wholesaler', asset: { label: 'Commercial burner range', cost: 24000 }, need: 'Bulk raw material' },
    apparel: { label: 'Apparel & accessories',    icon: 'apparel', dow: [1.42, 0.70, 0.73, 0.77, 0.83, 1.05, 1.40], ticket: 600, rainElastic: 0.55, festElastic: 1.58, costRatio: 0.60, supplierShare: 0.50, restockDow: 2, supplier: 'Textile wholesaler', asset: { label: 'Display racks', cost: 40000 }, need: 'Season inventory' },
    services:{ label: 'Salon / services',         icon: 'salon', dow: [1.30, 0.80, 0.88, 0.90, 0.95, 1.08, 1.30], ticket: 260, rainElastic: 0.62, festElastic: 1.35, costRatio: 0.35, supplierShare: 0.70, restockDow: 3, supplier: 'Beauty products distributor', asset: { label: 'Second styling chair', cost: 26000 }, need: 'Products and festive staffing' },
  };
  function buildMerchant(o) {
    const c = CATEGORY_PRESETS[o.category] || CATEGORY_PRESETS.kirana;
    return Object.assign({}, c, {
      id: 'custom', custom: true, city: o.city, lang: o.lang, short: o.short || 'My merchant', name: o.name || 'Custom merchant',
      area: o.area || o.city, category: c.label, tenureMonths: o.tenure, seed: 1000 + Math.round(o.avg / 7) + o.tenure * 13,
      base: o.avg / (1 + o.growth / 100 / 30 * 45), vol: o.vol / 100, refund: o.refund / 100, trend: o.growth / 100 / 30,
      owner: o.owner || 'Merchant',
    });
  }

  /** Generate a daily settlement series for a merchant. */
  function genSeries(m, start, n, seed) {
    const r = rng(seed);
    const out = [];
    for (let i = 0; i < n; i++) {
      const d = addDays(start, i);
      const key = iso(d);
      let mult = m.dow[d.getDay()] * (1 + m.trend * i);
      const tags = [];
      for (const e of eventsOn(key)) {
        const w = e.w == null ? 1 : e.w;
        mult *= e.kind === 'rain' ? 1 - (1 - m.rainElastic) * w : 1 + (m.festElastic - 1) * w;
        tags.push(e.label);
      }
      const noise = clamp(1 + m.vol * gauss(r), 0.35, 1.8);
      const gross = roundTo(Math.max(m.base * 0.12, m.base * mult * noise), 10);
      const refunds = roundTo(gross * m.refund * (0.4 + 1.2 * r()), 10);
      const net = gross - refunds;
      out.push({ date: d, iso: key, dow: d.getDay(), gross, refunds, net, txns: Math.max(3, Math.round(gross / m.ticket)), tags });
    }
    return out;
  }
  function history(m) { return genSeries(m, HIST_START, 90, m.seed); }
  /* Projection starts after the history; trend index continues from day 90. */
  function projection(m, days) {
    const mm = Object.assign({}, m, { base: m.base * (1 + m.trend * 90) });
    return genSeries(mm, TODAY, days || 120, m.seed + 77);
  }

  /* ---------- underwriting: volatility & seasonality engine ---------- */
  function underwrite(m, hist) {
    const net = hist.map(d => d.net);
    const avg = mean(net);
    const sd = std(net);
    const sorted = net.slice().sort((a, b) => a - b);
    const pct = p => sorted[Math.floor(p * (sorted.length - 1))];

    // Weekday seasonality index (learned, not assumed)
    const dowAvg = [0, 1, 2, 3, 4, 5, 6].map(k => mean(hist.filter(d => d.dow === k).map(d => d.net)));
    const dowIdx = dowAvg.map(v => v / avg);
    const weekendLift = mean([dowAvg[0], dowAvg[6]]) / mean(dowAvg.slice(1, 6)) - 1;

    // Seasonality-adjusted volatility: residual after removing weekday pattern
    const resid = hist.map(d => d.net / (avg * dowIdx[d.dow]));
    const resCv = std(resid);

    // Trend: least squares slope, expressed as % of avg per month
    const n = net.length, xs = net.map((_, i) => i), xm = mean(xs);
    const slope = xs.reduce((s, x, i) => s + (x - xm) * (net[i] - avg), 0) / xs.reduce((s, x) => s + (x - xm) ** 2, 0);
    const trendPctMonth = slope * 30 / avg * 100;

    const refundRate = hist.reduce((s, d) => s + d.refunds, 0) / hist.reduce((s, d) => s + d.gross, 0);
    // Weak days judged against the merchant's own weekday norm (a quiet Monday is not a weak day)
    const downsideShare = resid.filter(v => v < 0.6).length / n;
    const activeDays = net.filter(v => v > 0).length;

    // Explainable factor scores in [0,1]
    const factors = [
      { key: 'stability',  label: 'Cash-flow stability',  w: 0.30, v: clamp(1 - resCv / 0.5, 0, 1), raw: `${(resCv * 100).toFixed(0)}% adj. volatility` },
      { key: 'resilience', label: 'Downside resilience',  w: 0.25, v: clamp(1 - downsideShare * 4, 0, 1), raw: `${(downsideShare * 100).toFixed(0)}% weak days` },
      { key: 'tenure',     label: 'QR tenure',            w: 0.15, v: clamp(m.tenureMonths / 24, 0, 1), raw: `${m.tenureMonths} months` },
      { key: 'refunds',    label: 'Refund hygiene',       w: 0.15, v: clamp(1 - refundRate / 0.05, 0, 1), raw: `${(refundRate * 100).toFixed(1)}% refunds` },
      { key: 'growth',     label: 'Growth trend',         w: 0.15, v: clamp(0.5 + trendPctMonth / 16, 0, 1), raw: `${trendPctMonth >= 0 ? '+' : ''}${trendPctMonth.toFixed(1)}%/mo` },
    ];
    const composite = factors.reduce((s, f) => s + f.w * f.v, 0);
    const score = Math.round(300 + 600 * composite);
    const band = score >= 750 ? 'A' : score >= 650 ? 'B' : score >= 550 ? 'C' : 'D';
    const eligible = score >= 550;

    // Limit: share of monthly QR GMV, scaled by score, within ₹15k–₹1L product band
    const limitMult = 0.08 + 0.22 * clamp((score - 550) / 250, 0, 1);
    const limit = eligible ? clamp(roundTo(avg * 30 * limitMult, 1000), 15000, 100000) : 0;

    // Safe daily protection floor: the lower of P20 and 65% of an average day
    const floor = roundTo(Math.min(pct(0.2), avg * 0.65), 100);

    // Illustrative facility fee by band (NBFC sets final pricing in KFS)
    const feePct = { A: 0.025, B: 0.030, C: 0.035, D: 0 }[band];

    const drawdown = clamp(roundTo(limit * 0.5, 1000), 15000, limit || 15000);
    // Suggested cap: on an average day the ramp sits ~2/3 of the way from 5% to the cap,
    // so pick the cap that repays in ~45 days (same as the fixed-EMI tenure) with a 10% buffer for paused days. Kept within 5–12%.
    const needPct = drawdown * (1 + feePct) / 45 / avg * 100 * 1.1;
    const capPct = clamp(roundTo(5 + (needPct - 5) / 0.67, 0.5), 5, 12);

    return { avg, sd, cv: sd / avg, resCv, p20: pct(0.2), dowAvg, dowIdx, weekendLift, trendPctMonth, refundRate,
      downsideShare, activeDays, factors, score, band, eligible, limit, floor, feePct, drawdown, capPct,
      avgTxns: mean(hist.map(d => d.txns)) };
  }

  /* ---------- scenarios: applied to the coming 7 days ---------- */
  const SCENARIOS = {
    normal:   { label: 'Normal week',               mult: 1.00 },
    rain:     { label: 'Rain week (−40% footfall)',  mult: 0.60 },
    festival: { label: 'Festival surge (+35%)',      mult: 1.35 },
  };
  const SCN_DAYS = 7;
  const TRAD_TENURE = 45;

  /**
   * Pay-as-you-earn simulation.
   * Daily rule: if net QR < floor → ₹0 (pause, no fee).
   * Else rate rises with day strength from min(5%,cap) up to cap; sweep never
   * pushes the merchant's take-home below the floor.
   */
  function simulate(uw, proj, p) {
    const sc = SCENARIOS[p.scenario] || SCENARIOS.normal;
    const repayable = Math.round(p.drawdown * (1 + uw.feePct));
    const minRate = Math.min(5, p.capPct) / 100, cap = p.capPct / 100;
    const edi = Math.round(repayable / TRAD_TENURE);
    let remaining = repayable, payoffDay = null;
    const days = proj.map((d, i) => {
      const inflow = Math.round(d.net * (i < SCN_DAYS ? sc.mult : 1));
      let action, sweep = 0, rate = 0;
      if (!p.consent) action = 'off';
      else if (remaining <= 0) action = 'closed';
      else if (inflow < p.floor) action = 'pause';
      else if (p.fc) { // same AI decision as the live product
        const dec = root.FK.decideSweep({ inflow, floor: p.floor, avg: uw.avg, capPct: p.capPct, remaining, next: p.fc.slice(i + 1), loanDay: i });
        ({ action, sweep, rate } = dec);
      } else {
        const strength = inflow / uw.avg;
        rate = minRate + (cap - minRate) * clamp((strength - 0.6) / 0.6, 0, 1);
        sweep = Math.round(Math.min(inflow * rate, inflow - p.floor, remaining));
        action = 'sweep';
      }
      remaining = Math.max(0, remaining - sweep);
      if (payoffDay == null && remaining === 0 && p.consent) payoffDay = i + 1;
      // Traditional fixed EMI (daily-equivalent) over 45 days, regardless of sales
      const emi = i < TRAD_TENURE ? edi : 0;
      const tradKeep = inflow - emi;
      const squeeze = emi > 0 && tradKeep < p.floor;
      return { ...d, inflow, action, sweep, rate, remaining, keep: inflow - sweep, emi, tradKeep, squeeze, scenarioDay: i < SCN_DAYS };
    });
    const w30 = days.slice(0, 30), w45 = days.slice(0, 45);
    const active = w30.filter(d => d.action === 'sweep');
    const repaid45 = repayable - (w45.length ? w45[w45.length - 1].remaining : repayable);
    return {
      days, repayable, edi, payoffDay,
      paused30: w30.filter(d => d.action === 'pause').length,
      pausedScn: days.slice(0, SCN_DAYS).filter(d => d.action === 'pause').length,
      avgSweep: active.length ? mean(active.map(d => d.sweep)) : 0,
      swept30: w30.reduce((s, d) => s + d.sweep, 0),
      gmvShare30: w30.reduce((s, d) => s + d.sweep, 0) / w30.reduce((s, d) => s + d.inflow, 0),
      repaid45Pct: p.consent ? repaid45 / repayable : 0,
      flexiSqueeze: days.filter(d => d.action === 'sweep' && d.keep < p.floor).length,
      tradSqueeze: w45.filter(d => d.squeeze).length,
      tradShortfall: w45.filter(d => d.squeeze).reduce((s, d) => s + (p.floor - d.tradKeep), 0),
    };
  }

  /* ---------- moment engine: when does a real need show up? ----------
     Works from the AI forecast (shared/forecast.js), never from the simulator's future.
     fc    forecast days from FK.predict; fc[0] is the next day to be settled
     opts  { day: shop day of fc[0], festLift: learned festival lift, shock: detected dip or null }
     Returns dated need moments; `lead` counts days from demo day 0. Nobody applies. */
  const MOMENT_WINDOW = 45;
  const daysBetween = (a, b) => Math.round((b - a) / DAY);
  const parseIso = s => { const [y, mo, d] = s.split('-').map(Number); return new Date(y, mo - 1, d); };
  const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  function moments(m, uw, fc, opts) {
    if (!uw.eligible) return [];
    const { day = 0, festLift = 0, shock = null } = opts || {};
    const out = [], safe = root.FK.safeAmount(uw, fc);
    const inr = v => '₹' + Math.round(v).toLocaleString('en-IN');
    const fit = (v, lo, hi) => Math.floor(clamp(v, lo, Math.max(lo, Math.min(hi, safe))) / 500) * 500;
    const payoff = (rel, amount) => simulate(uw, fc.slice(Math.max(0, rel)), { drawdown: amount, capPct: uw.capPct, floor: uw.floor, scenario: 'normal', consent: true }).payoffDay;
    const norm = d => uw.avg * uw.dowIdx[d.dow];
    const at = lead => addDays(TODAY, lead);

    // 1. Cash-gap cushion: only when the detector sees sales fall well below forecast
    if (shock) {
      const lost = fc.slice(0, SCN_DAYS).reduce((s, d) => s + Math.max(0, norm(d) - d.net), 0);
      const amount = fit(lost * 0.5, 5000, Math.min(uw.limit, 25000));
      out.push({ id: 'cushion', kind: 'cushion', lead: day, date: at(day),
        title: 'Sales have dropped suddenly, but staff wages and supplier bills have not',
        why: [`Last ${shock.days > 1 ? shock.days + ' days' : 'day'}: sales ${Math.round(shock.drop * 100)}% below what the AI expected`, `About ${inr(lost)} of sales at risk over the next week`, 'Repayment pauses on days below your floor'],
        facts: { drop: Math.round(shock.drop * 100), lost: Math.round(lost) },
        amount, payoffDay: payoff(0, amount), channel: 'Soundbox voice the next morning' });
    }

    // 2. Supplier bill at checkout: the bill follows forecast sales, the balance is two days of forecast sales
    for (let rel = 0; rel < 16; rel++) {
      const lead = day + rel, d = at(lead);
      if (lead < 1 || d.getDay() !== m.restockDow || rel + 7 > fc.length) continue;
      const bill = roundTo(fc.slice(rel, rel + 7).reduce((s, x) => s + x.net, 0) * m.costRatio * m.supplierShare, 100);
      const before = rel >= 2 ? fc.slice(rel - 2, rel) : fc.slice(0, 2);
      const avail = roundTo(mean(before.map(x => x.net)) * 1.4, 100);
      if (bill - avail < 2000) continue;
      const amount = fit(bill - avail, 2000, Math.min(uw.limit, 50000));
      out.push({ id: 'supplier-' + iso(d), kind: 'supplier', lead, date: d,
        title: `Weekly bill from the ${m.supplier} is bigger than the balance that morning`,
        why: [`You pay this supplier every ${WD[m.restockDow]}`, `Forecast bill about ${inr(bill)}, balance about ${inr(avail)}`, 'The shortfall is offered on the Paytm payment screen'],
        facts: { bill, avail }, amount, payoffDay: payoff(rel, amount), channel: 'Inside the Paytm payment screen', bill, avail });
    }

    // 3. Festival restock: only if this shop's own history says festivals move its sales
    EVENTS.filter(e => e.kind === 'festival' && e.w == null).forEach(e => {
      const start = parseIso(e.from), peakDay = daysBetween(TODAY, start), rel = peakDay - day;
      if (rel < 2 || rel > MOMENT_WINDOW) return;
      const ev = fc.filter(d => d.iso >= e.from && d.iso <= e.to);
      const uplift = ev.reduce((s, d) => s + Math.max(0, d.net - norm(d)), 0);
      if (festLift < 0.05 || uplift < 0.15 * uw.avg) return;
      const lead = Math.max(1, peakDay - 6), lift = Math.round(festLift * 100);
      const amount = fit((uplift + 3 * uw.avg) * m.costRatio, 15000, uw.limit);
      out.push({ id: 'restock-' + e.from, kind: 'restock', lead, date: at(lead), peak: start,
        title: `${e.label} stock-up: sales are forecast to jump about ${lift}%`,
        why: [`Learned from this shop’s own past festivals: about +${lift}% QR sales`, `About ${inr(uplift)} of extra sales over ${ev.length} days, plus 3 days of normal cover`, 'Offered 6 days before the peak, when stock has to be bought'],
        facts: { lift, uplift: Math.round(uplift), event: e.label }, amount, payoffDay: payoff(lead - day, amount), channel: 'Soundbox voice + app nudge' });
    });

    // 4. Grow loan: locked until the first cycle closes
    if (m.asset) {
      const base = simulate(uw, fc, { drawdown: uw.drawdown, capPct: uw.capPct, floor: uw.floor, scenario: 'normal', consent: true });
      const lead = day + clamp(base.payoffDay || MOMENT_WINDOW, 1, MOMENT_WINDOW);
      out.push({ id: 'grow', kind: 'grow', lead, date: at(lead), locked: true, title: `Grow: ${m.asset.label}`,
        why: [`QR trend ${uw.trendPctMonth >= 0 ? '+' : ''}${uw.trendPctMonth.toFixed(1)}% a month`, 'Unlocks when the first khata is cleared'],
        facts: { asset: m.asset.label }, amount: fit(m.asset.cost, 15000, uw.limit), payoffDay: null, channel: 'App offer after the first cleared khata' });
    }
    return out.sort((a, b) => a.lead - b.lead);
  }

  root.FK = { clamp, roundTo, mean, iso, addDays, rng, gauss, TODAY, HIST_START, MERCHANTS, CATEGORY_PRESETS, buildMerchant, SCENARIOS, SCN_DAYS, TRAD_TENURE, EVENTS, MOMENT_WINDOW,
    history, projection, underwrite, simulate, moments };
})(typeof window !== 'undefined' ? window : globalThis);
