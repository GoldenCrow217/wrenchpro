// Synthetic acceptance: invoice issuance, dispatch closeout, and refund share a job without mutating issued prices.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { freePortSync } = require('./qa-port');

const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrenchpro-desktop-closeout-'));
const port = freePortSync();
const api = 'http://127.0.0.1:' + port + '/api';
const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
  cwd: root, env: { ...process.env, WRENCHPRO_DATA: temp, PORT: port, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
for (const stream of [server.stdout, server.stderr]) stream.on('data', data => { logs += data; });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function request(method, url, body, status) {
  const response = await fetch(api + url, { method, ...(body === undefined ? {} : {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }) });
  const result = await response.json();
  if (status !== undefined) assert.equal(response.status, status, JSON.stringify(result));
  else assert.ok(response.ok, method + ' ' + url + ' gave ' + response.status + ': ' + JSON.stringify(result));
  return result;
}
async function main() {
  for (let i = 0; ; i++) {
    assert.ok(i < 100 && server.exitCode === null, 'WrenchPro did not start: ' + logs);
    try { if ((await fetch(api + '/health')).ok) break; } catch {}
    await delay(100);
  }
  await request('PUT', '/settings', { tax_rate: 8 });
  const customer = await request('POST', '/customers', { first: 'Workflow', last: 'Fictional', phone: '602-555-0111' });
  const vehicle = await request('POST', '/vehicles', { customer_id: customer.id, year: 2019, make: 'Toyota', model: 'Tacoma', plate: 'QA554' });
  const rows = [
    { type: 'labor', description: 'Test labor', qty: 1.5, rate: 100, taxable: 0 },
    { type: 'parts', description: 'Test pads', qty: 1, rate: 80, taxable: 1 },
  ];
  const estimate = await request('POST', '/estimates', { customer_id: customer.id, vehicle_id: vehicle.id, date: '2026-12-08', status: 'Approved', tax_rate: 8, items: rows });
  const converted = await request('POST', '/estimates/' + estimate.id + '/convert');
  const id = converted.job_id;
  const jobPath = '/jobs/' + id;
  const getJob = async () => (await request('GET', '/jobs')).find(item => item.id === id);
  const initial = await getJob();
  assert.equal(initial.status, 'Confirmed');
  assert.equal((await request('GET', jobPath + '/issued-invoice')).invoice, null, 'preview does not issue');
  const issued = (await request('POST', jobPath + '/issued-invoice')).invoice;
  assert.ok(issued.invoice_number && issued.issued_at);
  assert.equal((await request('GET', jobPath + '/balance')).total, 236.4);
  const repriced = initial.items.map(item => item.description === 'Test pads' ? { ...item, rate: 100, amount: 100 } : item);
  await request('PUT', jobPath, { items: repriced }, 409);
  const board = await request('GET', '/operations');
  const closed = board.workflow_columns.find(column => column.name === 'Closed');
  assert.ok(closed);
  await request('PUT', '/operations/jobs/' + id + '/workflow', { workflow_column_id: closed.id });
  assert.equal((await getJob()).status, 'Complete');
  assert.equal((await request('GET', jobPath + '/balance')).balance, 236.4, 'closing work still leaves the invoice unpaid');
  const payment = await request('POST', '/payments', { customer_id: customer.id, job_id: id, description: 'Fictional cash', amount: 236.4, date: '2026-12-08', method: 'Cash' });
  assert.equal((await getJob()).invoice_status, 'Paid');
  const refund = await request('POST', '/payments/' + payment.id + '/refund', { amount: 25, date: '2026-12-08', method: 'Cash', note: 'Synthetic partial refund verification' });
  assert.equal(refund.amount, -25);
  assert.equal(refund.parent_payment_id, payment.id);
  assert.equal((await getJob()).status, 'Complete');
  assert.equal((await getJob()).invoice_status, 'Partial');
  const balance = await request('GET', jobPath + '/balance');
  assert.deepEqual([balance.total, balance.paid, balance.balance], [236.4, 211.4, 25]);
  assert.deepEqual((await request('GET', jobPath + '/issued-invoice')).invoice, issued, 'issued document remains unchanged across price edit, close, collection and refund');
  console.log('Desktop closeout acceptance passed: confirmed conversion, immutable invoice, closed work, explicit payment and partial refund.');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (server.exitCode === null) {
    const exited = new Promise(resolve => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  // Retain only the isolated temp fixture if the test failed for diagnosis.
  if (process.exitCode !== 1 && path.dirname(temp) === path.resolve(os.tmpdir()) && path.basename(temp).startsWith('wrenchpro-desktop-closeout-')) fs.rmSync(temp, { recursive: true, force: true });
});