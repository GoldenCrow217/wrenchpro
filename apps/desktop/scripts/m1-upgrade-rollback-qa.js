// Manual cross-version QA. Usage:
// node apps/desktop/scripts/m1-upgrade-rollback-qa.js /path/to/v1.3.0/apps/desktop
// Both checkouts need their dependencies installed. Only synthetic temp data is used.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Sqlite = require('better-sqlite3');
const { freePortSync } = require('./qa-port');

const candidate = path.resolve(__dirname, '..');
assert.ok(process.argv[2], 'Supply the baseline desktop app directory');
const baseline = path.resolve(process.argv[2]);
assert.notEqual(baseline, candidate);
assert.equal(require(path.join(baseline, 'package.json')).version, '1.3.0');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrenchpro-m1-rollback-'));
const beforeDir = path.join(temp, 'baseline');
const upgradedDir = path.join(temp, 'candidate');
fs.mkdirSync(beforeDir);
fs.mkdirSync(upgradedDir);
const fileAt = dir => path.join(dir, 'wrenchpro.db');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const child = (app, data, code, ...args) => {
  const result = spawnSync(process.execPath, ['-e', code, app, data, ...args], {
    cwd: app, env: { ...process.env, WRENCHPRO_DATA: data, NODE_ENV: 'test' }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
};
function inspect(file) {
  const db = new Sqlite(file, { readonly: true, fileMustExist: true });
  try {
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    const hasInvoices = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='issued_invoices'").get());
    return {
      customers: db.prepare('SELECT id, first, last FROM customers ORDER BY id').all(),
      vehicles: db.prepare('SELECT id, customer_id, make, model FROM vehicles ORDER BY id').all(),
      jobs: db.prepare('SELECT id, customer_id, vehicle_id, labor, parts, tax_rate, invoice_status FROM jobs ORDER BY id').all(),
      items: db.prepare('SELECT id, job_id, description, qty, rate, amount, taxable FROM job_items ORDER BY id').all(),
      payments: db.prepare('SELECT id, job_id, amount, payment_type FROM payments ORDER BY id').all(),
      invoices: hasInvoices ? db.prepare('SELECT * FROM issued_invoices ORDER BY job_id').all() : null,
    };
  } finally { db.close(); }
}
const backupCode = `
  const path = require('node:path');
  const [app,data,restore] = process.argv.slice(1);
  const db = require(path.join(app,'server/database.js'));
  const {createBackupManager} = require(path.join(app,'electron/backup.js'));
  const manager = createBackupManager({db, dataDir:data, dbPath:path.join(data,'wrenchpro.db'), configPath:path.join(data,'backup-settings.json')});
  (async () => {
    if (restore) { const result = await manager.restoreFrom(restore); console.log(result.safetyCopy); }
    else { console.log(await manager.backupNow()); db.close(); }
  })().catch(e => { console.error(e); process.exitCode=1; if(db.open) db.close(); });
`;
const openCode = "require(require('node:path').join(process.argv[1],'server/database.js')).close()";
const lastLine = value => value.split(/\r?\n/).at(-1);
async function main() {
  child(baseline, beforeDir, `
    const db = require(require('node:path').join(process.argv[1],'server/database.js'));
    db.exec(\`
      INSERT INTO customers(id,first,last) VALUES(1,'Migration','QA');
      INSERT INTO vehicles(id,customer_id,make,model) VALUES(1,1,'Test','Car');
      INSERT INTO jobs(id,customer_id,vehicle_id,service,date,labor,parts,tax_rate,invoice_status)
          VALUES(1,1,1,'Synthetic service','2026-01-07',100,50,8,'Partial');
      INSERT INTO job_items(job_id,type,description,qty,rate,amount,taxable)
          VALUES(1,'labor','Test labor',1,100,100,0),(1,'part','Test part',1,50,50,1);
      INSERT INTO payments(customer_id,job_id,amount,method,date,payment_type)
          VALUES(1,1,40,'Cash','2026-01-07','payment');
    \`);
    db.close();
  `);
  const before = inspect(fileAt(beforeDir));
  assert.equal(before.invoices, null, 'baseline must precede issued invoice migration');
  const backup = lastLine(child(baseline, beforeDir, backupCode));
  const backupHash = hash(backup);
  assert.deepEqual(inspect(backup), before);
  fs.copyFileSync(backup, fileAt(upgradedDir));
  child(candidate, upgradedDir, openCode);
  assert.deepEqual(inspect(fileAt(upgradedDir)), { ...before, invoices: [] });

  // Exercise actual HTTP issuance on the upgraded database.
  const port = freePortSync();
  const server = spawn(process.execPath, [path.join(candidate, 'server/index.js')], {
    cwd: candidate, env: { ...process.env, WRENCHPRO_DATA: upgradedDir, NODE_ENV: 'test', PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  for (const stream of [server.stdout, server.stderr]) stream.on('data', chunks => { logs += chunks; });
  const api = 'http://127.0.0.1:' + port + '/api';
  let issued;
  try {
    for (let i=0; ; i++) {
      assert.ok(i < 100 && server.exitCode === null, 'Candidate did not start: ' + logs);
      try { if ((await fetch(api + '/health')).ok) break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const balance = await (await fetch(api + '/jobs/1/balance')).json();
    assert.deepEqual([balance.total, balance.paid, balance.balance], [154, 40, 114]);
    const response = await fetch(api + '/jobs/1/issued-invoice', { method: 'POST' });
    issued = (await response.json()).invoice;
    assert.equal(response.status, 201);
    assert.equal(issued.invoice_number, 'INV-0001-01');
  } finally {
    if (server.exitCode === null) {
      const exited = new Promise(resolve => server.once('exit', resolve));
      server.kill();
      await exited;
    }
  }
  const after = inspect(fileAt(upgradedDir));
  assert.deepEqual(after.payments, before.payments);
  assert.equal(after.invoices.length, 1);
  assert.equal(after.invoices[0].invoice_number, issued.invoice_number);
  assert.deepEqual(JSON.parse(after.invoices[0].snapshot_json), { job: issued.job, settings: issued.settings });

  // Restore the *pre-upgrade backup*, then reopen with the old binary's schema.
  // The automatic safety copy preserves all post-upgrade entries separately.
  const safetyCopy = lastLine(child(candidate, upgradedDir, backupCode, backup));
  assert.equal(hash(backup), backupHash, 'original backup must not change');
  assert.deepEqual(inspect(safetyCopy), after);
  child(baseline, upgradedDir, openCode);
  assert.deepEqual(inspect(fileAt(upgradedDir)), before);
  assert.deepEqual(inspect(fileAt(beforeDir)), before);
  fs.rmSync(temp, { recursive: true, force: true });
  console.log('M1 upgrade/rollback QA passed: v1.3.0 backup, preserved ledger, new invoice, safety copy, restored baseline.');
}
main().catch(error => {
  console.error(error);
  console.error('Isolated synthetic fixture retained:', temp);
  process.exitCode = 1;
});
