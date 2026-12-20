/* Live updates for the app and the dashboard. Uses a live connection (SSE); if a proxy or tunnel holds it back, checks every 2 seconds instead. */
globalThis.FKLive = function (mid, onEvent, onState = () => {}) {
  const q = mid ? 'mid=' + encodeURIComponent(mid) : '', EV = '/api/events?' + q, SINCE = '/api/events/since?' + q + '&n=';
  let es, n = -1, timer, closed = false, open = false;
  const handle = e => { try { onEvent(e); } catch (x) { console.error(x); } };
  const poll = async () => {
    try { const r = await (await fetch(SINCE + n, { cache: 'no-store' })).json(); if (closed || open) return; n = r.n; onState(true); r.events.forEach(handle); } catch (x) { if (!closed) onState(false); }
    if (!closed && !open) timer = setTimeout(poll, 2000);
  };
  es = new EventSource(EV);
  // Some tunnels open the connection but never pass messages on, so wait for the server's hello.
  es.addEventListener('hello', () => { open = true; clearTimeout(timer); onState(true); });
  es.onmessage = m => handle(JSON.parse(m.data));
  es.onerror = () => onState(false);
  // Remember where the event list stands now, so nothing is missed if the live connection never opens.
  const start = fetch(SINCE + '-1', { cache: 'no-store' }).then(r => r.json()).then(r => { n = r.n; }).catch(() => {});
  timer = setTimeout(async () => { await start; if (open || closed) return; es.close(); poll(); }, 2500);
  return { close() { closed = true; clearTimeout(timer); es.close(); } };
};
