/* Alert sounds, made in the browser so there are no audio files to load. Each note: [start, length, pitch, loudness]. */
globalThis.FKSound = (() => {
  const TUNES = {
    alarm: [0, .18, .36, .9, 1.08, 1.26].map((at, i) => [at, .18, [784, 988, 1175][i % 3], .6]),
    received: [[0, .14, 1047, .5], [.12, .14, 1319, .5], [.24, .45, 1568, .55]],
    paid: [[0, .14, 784, .4], [.13, .35, 1175, .45]],
    blocked: [[0, .22, 330, .6], [.27, .45, 233, .6]],
    note: [[0, .25, 988, .3]],
  };
  const FOR = { received: 'received', disbursed: 'paid', closed: 'paid', prepaid: 'paid', blocked: 'blocked', due: 'alarm', due_reminder: 'alarm' };
  let ctx;
  const schedule = (c, tune) => TUNES[tune].forEach(([at, len, pitch, loud]) => {
    const o = c.createOscillator(), g = c.createGain(), t = c.currentTime + .03 + at;
    o.type = 'triangle'; o.frequency.value = pitch; g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(loud, t + .015); g.gain.exponentialRampToValueAtTime(.001, t + len);
    o.connect(g).connect(c.destination); o.start(t); o.stop(t + len + .01);
  });
  const get = () => ctx ||= new (globalThis.AudioContext || globalThis.webkitAudioContext)();
  /** Phones allow sound only after a touch, so every touch makes sure it is still allowed. */
  const unlock = () => { try { const c = get(); if (c.state !== 'running') c.resume(); } catch (e) {} };
  for (const ev of ['pointerdown', 'touchend', 'click', 'keydown']) addEventListener(ev, unlock, { capture: true, passive: true });
  return {
    schedule, TUNES, unlock, state: () => ctx ? ctx.state : 'none',
    async play(tune) { try { const c = get(); if (c.state !== 'running') await Promise.race([c.resume(), new Promise(r => setTimeout(r, 400))]); if (c.state === 'running') schedule(c, tune); } catch (e) {} },
    forEvent(type) { return this.play(FOR[type] || 'note'); },
    has: type => type in FOR,
  };
})();
