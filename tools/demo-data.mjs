// Writes shared/demo-data.json: made-up payees, UPI directory and past transactions for every demo shop.
// Run: node tools/demo-data.mjs   The result is always the same. "@demo" is not a real UPI handle.
import fs from 'node:fs';
import '../shared/engine.js';
const FK = globalThis.FK, out = { note: 'Synthetic demo data. No real people, shops, accounts or payments.', directory: {}, shops: {} };
const P = {
  kirana: [['Balaji FMCG Distributors', 'FMCG distributor'], ['Nandi Dairy Agency', 'Dairy wholesaler'], 'tiffin', [['Ravi', 'Shop helper', 12000], ['Kavya', 'Cashier', 14000]]],
  tiffin: [['Yeshwanthpur Rice & Rava Mart', 'Grocery wholesaler'], ['Shuddha Ghee Stores', 'Dairy wholesaler'], 'kirana', [['Gopal', 'Cook', 13000], ['Lakshmi', 'Kitchen helper', 9000]]],
  fashion: [['Chickpet Textile House', 'Textile wholesaler'], ['Stylo Accessories Supply', 'Accessories wholesaler'], 'mobile', [['Ayesha', 'Sales staff', 15000], ['Kiran', 'Tailor', 14000]]],
  dadar: [['Masjid Bunder FMCG Traders', 'FMCG distributor'], ['Konkan Spices & Jaggery', 'Grocery wholesaler'], 'vadapav', [['Ganesh', 'Shop helper', 12000], ['Meena', 'Cashier', 14000]]],
  vadapav: [['Andheri Pav Bakery', 'Bakery supplier'], ['Sagar Oil & Besan Depot', 'Grocery wholesaler'], 'dadar', [['Raju', 'Cook', 11000], ['Asha', 'Counter staff', 9000]]],
  mobile: [['Manish Market Imports', 'Mobile accessories wholesaler'], ['Volt Charger Supply', 'Electronics wholesaler'], 'fashion', [['Salim', 'Technician', 16000], ['Neha', 'Sales staff', 13000]]],
};
const slug = s => s.toLowerCase().replace(/&/g, '').replace(/[^a-z]+/g, '.').replace(/^\.|\.$/g, ''), r100 = v => Math.round(v / 100) * 100;
for (const m of FK.MERCHANTS) { out.directory[m.id + '@demo'] = { name: m.name, kind: 'merchant', category: m.category, mid: m.id }; out.directory[`${m.owner.toLowerCase()}.${m.id}@demo`] = { name: m.owner, kind: 'person', ownerOf: m.id }; }
for (const [h, name, kind, category] of [['mahesh.traders@demo', 'Mahesh Traders', 'merchant', 'Grocery wholesaler'], ['om.packaging@demo', 'Om Packaging', 'merchant', 'Packaging supplier'], ['city.electricals@demo', 'City Electricals', 'merchant', 'Shop equipment and repairs'], ['gold.palace@demo', 'Gold Palace Jewellers', 'merchant', 'Jewellery'], ['lucky.games@demo', 'Lucky Games Online', 'merchant', 'Gaming'], ['rohit.k@demo', 'Rohit K', 'person', null]]) out.directory[h] = { name, kind, category };
for (const m of FK.MERCHANTS) {
  const [a, b, mid, staff] = P[m.id], hist = FK.history(m), r = FK.rng(m.seed + 5), other = FK.MERCHANTS.find(x => x.id === mid), tx = [], avg = FK.mean(hist.map(d => d.net));
  const weekly = r100(avg * 7 * m.costRatio * m.supplierShare);
  const payees = [
    { id: 'p1', kind: 'supplier', name: a[0], role: a[1], upi: slug(a[0]) + '@demo', usual: weekly }, { id: 'p2', kind: 'supplier', name: b[0], role: b[1], upi: slug(b[0]) + '@demo', usual: r100(weekly * .3) },
    { id: 'm1', kind: 'supplier', name: other.name, role: other.category, upi: other.id + '@demo', mid: other.id, usual: r100(2600 + r() * 1500) },
    ...staff.map(([name, role, salary], i) => ({ id: 's' + (i + 1), kind: 'staff', name, role, upi: `${name.toLowerCase()}.${m.id}@demo`, salary, usual: salary }))];
  payees.forEach(p => { p.verified = true; if (!p.mid) out.directory[p.upi] = { name: p.name, kind: p.kind === 'staff' ? 'person' : 'merchant', category: p.kind === 'staff' ? null : p.role }; });
  const add = (d, time, type, p, amount) => tx.push({ id: `TX${m.id.slice(0, 2).toUpperCase()}${String(tx.length + 1).padStart(3, '0')}`, date: d.iso, time, type, payeeId: p.id, name: p.name, amount, dir: 'out', via: 'balance', note: p.role });
  hist.forEach((d, i) => {
    if (d.dow === m.restockDow) add(d, '09:1' + Math.floor(r() * 9), 'supplier', payees[0], r100(weekly * (.88 + r() * .24)));
    if (d.dow === (m.restockDow + 3) % 7) add(d, '11:2' + Math.floor(r() * 9), 'supplier', payees[1], r100(weekly * .3 * (.85 + r() * .3)));
    if (i % 12 === 5) add(d, '16:4' + Math.floor(r() * 9), 'supplier', payees[2], r100(payees[2].usual * (.85 + r() * .3)));
    if (d.date.getDate() === 1) payees.filter(p => p.kind === 'staff' && !(p.id === 's2' && d.iso >= '2026-12-01')).forEach((p, k) => add(d, `18:0${k + 2}`, 'salary', p, p.salary));
  });
  out.shops[m.id] = { payees, transactions: tx };
}
// A shop that was paid by another demo shop sees the same payment as money received
for (const [id, s] of Object.entries(out.shops)) for (const t of [...s.transactions]) { const p = s.payees.find(x => x.id === t.payeeId); if (p && p.mid && t.dir === 'out') out.shops[p.mid].transactions.push({ ...t, id: t.id + 'R', type: 'received', payeeId: null, from: id, name: FK.MERCHANTS.find(x => x.id === id).name, dir: 'in', note: 'Payment from a Paytm merchant' }); }
fs.writeFileSync(new URL('../shared/demo-data.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
console.log(Object.entries(out.shops).map(([k, s]) => `${k}: ${s.transactions.length} transactions`).join('\n'));
