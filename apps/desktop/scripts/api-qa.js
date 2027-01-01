const { spawn } = require('child_process');
const { freePortSync } = require('./qa-port');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const port = process.env.QA_PORT || freePortSync();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrenchpro-api-qa-'));
const serverPath = path.join(__dirname, '..', 'server', 'index.js');
const baseUrl = `http://127.0.0.1:${port}`;

const child = spawn(process.execPath, [serverPath], {
  cwd: path.join(__dirname, '..'),
  env: { ...process.env, PORT: port, WRENCHPRO_DATA: dataDir, NODE_ENV: 'test' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let output = '';
child.stdout.on('data', chunk => { output += chunk.toString(); });
child.stderr.on('data', chunk => { output += chunk.toString(); });

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

async function requestRaw(method, route, body) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { ok: response.ok, status: response.status, body: parsed, text };
}

async function request(method, route, body) {
  const result = await requestRaw(method, route, body);
  if (!result.ok) throw new Error(`${method} ${route} failed: HTTP ${result.status} ${result.text}`);
  return result.body;
}

async function waitForServer() {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 15000) {
    if (child.exitCode !== null) throw new Error(`Server exited early. Output:\n${output}`);
    try {
      const health = await request('GET', '/api/health');
      if (health.ok) return;
    } catch {
      await sleep(200);
    }
  }
  throw new Error(`Timed out waiting for server. Output:\n${output}`);
}

(async () => {
  try {
    await waitForServer();

    const health = await request('GET', '/api/health');
    assert(health.ok && health.version, 'Desktop health response is incomplete');
    assert(!('authRequired' in health) && !('supabaseConfigured' in health), 'Health still exposes SaaS state');
    assert((await requestRaw('GET', '/api/auth/config')).status === 404, 'Removed auth API should stay unavailable');
    assert((await requestRaw('GET', '/api/shops')).status === 404, 'Removed multi-shop API should stay unavailable');

    const markupTiers = [
      { up_to: 1, markup: 125 }, { up_to: 5, markup: 75 },
      { up_to: 10, markup: 60 }, { up_to: null, markup: 15 },
    ];
    const dashboardKpis = ['todays_jobs', 'revenue_7d', 'customers'];
    const settingsSave = await request('PUT', '/api/settings', { parts_markup_tiers: JSON.stringify(markupTiers), dashboard_kpis: JSON.stringify(dashboardKpis), default_labor_rate: 110, fleet_rate: 95, oil_warn_miles: 0, currency_symbol: '€' });
    assert(settingsSave.default_labor_rate === 110 && settingsSave.fleet_rate === 95, 'Settings save did not return canonical saved labor rates');
    assert(settingsSave.oil_warn_miles === 0 && settingsSave.currency_symbol === '€', 'Settings save did not return canonical zero or display settings');
    const savedSettings = await request('GET', '/api/settings');
    assert(JSON.stringify(JSON.parse(savedSettings.parts_markup_tiers)) === JSON.stringify(markupTiers), 'Parts markup settings did not persist');
    assert(JSON.stringify(JSON.parse(savedSettings.dashboard_kpis)) === JSON.stringify(dashboardKpis), 'Dashboard KPI choices and order did not persist');
    assert(savedSettings.oil_warn_miles === 0, 'Zero-mile oil warning setting did not persist');
    const invalidTiers = await requestRaw('PUT', '/api/settings', { parts_markup_tiers: '[{"up_to":1,"markup":-1}]' });
    assert(invalidTiers.status === 400 && invalidTiers.body.field === 'parts_markup_tiers', 'Invalid parts markup settings should return field-specific HTTP 400');
    const invalidDashboardKpis = await requestRaw('PUT', '/api/settings', { dashboard_kpis: '["customers","unsupported"]' });
    assert(invalidDashboardKpis.status === 400 && invalidDashboardKpis.body.field === 'dashboard_kpis', 'Unsupported dashboard KPIs should return field-specific HTTP 400');
    const emptyDashboardKpis = await requestRaw('PUT', '/api/settings', { dashboard_kpis: '[]' });
    assert(emptyDashboardKpis.status === 400 && emptyDashboardKpis.body.field === 'dashboard_kpis', 'An empty dashboard KPI selection should return field-specific HTTP 400');
    const duplicateDashboardKpis = await requestRaw('PUT', '/api/settings', { dashboard_kpis: '["customers","customers"]' });
    assert(duplicateDashboardKpis.status === 400 && duplicateDashboardKpis.body.field === 'dashboard_kpis', 'Duplicate dashboard KPI choices should return field-specific HTTP 400');
    assert(JSON.stringify(JSON.parse((await request('GET', '/api/settings')).dashboard_kpis)) === JSON.stringify(dashboardKpis), 'Rejected dashboard KPI settings must not alter the saved selection');
    const partialSettingsSave = await request('PUT', '/api/settings', { tax_rate: 0 });
    assert(JSON.stringify(JSON.parse(partialSettingsSave.dashboard_kpis)) === JSON.stringify(dashboardKpis), 'Partial Settings updates must preserve saved dashboard KPI choices');

    const emptyCustomer = await requestRaw('POST', '/api/customers');
    assert(emptyCustomer.status === 400, `Empty JSON body should return 400, got ${emptyCustomer.status}`);

    const lead = await request('POST', '/api/leads', {
      first: 'Repeat',
      last: 'Lead',
      phone: '555-0100',
      vehicle_year: 2020,
      vehicle_make: 'Ford',
      vehicle_model: 'Transit',
      service_needed: 'Brakes',
    });
    const firstLeadConversion = await request('POST', `/api/leads/${lead.id}/convert`);
    const secondLeadConversion = await request('POST', `/api/leads/${lead.id}/convert`);
    assert(firstLeadConversion.customer_id === secondLeadConversion.customer_id, 'Repeat lead conversion created a second customer');
    assert(secondLeadConversion.already_converted === true, 'Repeat lead conversion was not identified as idempotent');

    const customer = await request('POST', '/api/customers', {
      first: 'Inventory',
      last: 'Check',
      phone: '555-0200',
    });
    const vehicle = await request('POST', '/api/vehicles', {
      customer_id: customer.id,
      year: 2019,
      make: 'Chevrolet',
      model: 'Express',
      miles: 12000,
    });
    const firstAutomaticJob = await request('POST', '/api/jobs', {
      customer_id: customer.id, vehicle_id: vehicle.id, service: 'Automatic RO sequence one', date: '2026-07-28',
    });
    assert(firstAutomaticJob.repair_order_number === 'RO-1001', `First server-assigned repair order was not RO-1001: ${firstAutomaticJob.repair_order_number}`);
    await request('DELETE', `/api/jobs/${firstAutomaticJob.id}`);
    const secondAutomaticJob = await request('POST', '/api/jobs', {
      customer_id: customer.id, vehicle_id: vehicle.id, service: 'Automatic RO sequence two', date: '2026-07-28',
    });
    assert(secondAutomaticJob.repair_order_number === 'RO-1002', `Server reused a deleted repair-order sequence: ${secondAutomaticJob.repair_order_number}`);
    await request('DELETE', `/api/jobs/${secondAutomaticJob.id}`);
    const manualJob = await request('POST', '/api/jobs', {
      customer_id: customer.id,
      vehicle_id: vehicle.id,
      repair_order_number: '  ro-00042  ',
      service: 'Diagnostic check',
      date: '2026-07-29',
      miles: 12500,
      items: [{ type: 'labor', description: 'Diagnostic labor', qty: 1, rate: 75, amount: 75, taxable: 0 }],
    });
    assert(manualJob.labor === 75 && manualJob.parts === 0, 'Created job response did not return its calculated column totals');
    assert(manualJob.labor_hours === 1 && manualJob.labor_rate === 75, 'Created job did not derive labor hours and rate from its line items');
    assert(manualJob.first === customer.first && manualJob.year === vehicle.year, 'Created job response was not hydrated for immediate table rendering');
    assert(manualJob.items.length === 1 && manualJob.items[0].amount === 75, 'Created job response did not return its saved line items');
    assert(manualJob.vehicle_mileage === 12500, 'Created R/O did not return the advanced vehicle mileage');
    let mileageVehicle = (await request('GET', '/api/vehicles')).find(row => row.id === vehicle.id);
    assert(mileageVehicle.miles === 12500, 'Creating an R/O did not advance vehicle mileage');
    let manualJobRecord = (await request('GET', '/api/jobs')).find(job => job.id === manualJob.id);
    assert(manualJobRecord.repair_order_number === 'RO-00042', 'Repair order number was not trimmed and persisted');
    assert(manualJobRecord.items[0].inventory_id === null, 'Manual job QA requires a null inventory link');
    const updatedManualJob = await request('PUT', `/api/jobs/${manualJob.id}`, {
      repair_order_number: 'RO-00043',
      service: manualJobRecord.service,
      date: manualJobRecord.date,
      status: manualJobRecord.status,
      items: manualJobRecord.items,
    });
    assert(updatedManualJob.labor === 75 && updatedManualJob.parts === 0, 'Updated job response did not return recalculated column totals');
    assert(updatedManualJob.repair_order_number === 'RO-00043' && updatedManualJob.first === customer.first, 'Updated job response was not ready for immediate table rendering');
    const partialManualJob = await request('PUT', `/api/jobs/${manualJob.id}`, { notes: 'Partial API correction' });
    assert(partialManualJob.repair_order_number === 'RO-00043' && partialManualJob.labor === 75 && partialManualJob.items.length === 1, 'Partial job update erased existing repair-order fields or line totals');
    assert(partialManualJob.notes === 'Partial API correction', 'Partial job update did not save its supplied field');
    const rejectedRelink = await requestRaw('PUT', `/api/jobs/${manualJob.id}`, { customer_id: customer.id + 999 });
    assert(rejectedRelink.status === 409 && rejectedRelink.body.field === 'customer_id', 'Unsupported repair-order customer relink should be rejected explicitly');
    const rejectedBlankRepairOrder = await requestRaw('PUT', `/api/jobs/${manualJob.id}`, { repair_order_number: '   ' });
    assert(rejectedBlankRepairOrder.status === 400 && rejectedBlankRepairOrder.body.field === 'repair_order_number', 'An existing repair order number must not be cleared');
    assert((await request('GET', '/api/jobs')).find(job => job.id === manualJob.id).repair_order_number === 'RO-00043', 'Rejected blank repair order number changed the saved job');
    const advancedMileageJob = await request('PUT', `/api/jobs/${manualJob.id}`, {
      repair_order_number: 'RO-00043', service: manualJobRecord.service, date: manualJobRecord.date, status: manualJobRecord.status, miles: 13000, items: manualJobRecord.items,
    });
    assert(advancedMileageJob.vehicle_mileage === 13000, 'Editing an R/O did not return the advanced vehicle mileage');
    await request('PUT', `/api/jobs/${manualJob.id}`, {
      repair_order_number: 'RO-00043', service: manualJobRecord.service, date: manualJobRecord.date, status: manualJobRecord.status, miles: 11000, items: manualJobRecord.items,
    });
    mileageVehicle = (await request('GET', '/api/vehicles')).find(row => row.id === vehicle.id);
    assert(mileageVehicle.miles === 13000, 'Editing an older R/O reduced the vehicle mileage');
    const negativeMileage = await requestRaw('PUT', `/api/jobs/${manualJob.id}`, { date: manualJobRecord.date, miles: -1 });
    assert(negativeMileage.status === 400 && negativeMileage.body.field === 'miles', 'Negative R/O mileage should return field-specific HTTP 400');
    const fractionalMileage = await requestRaw('PUT', `/api/jobs/${manualJob.id}`, { miles: 13000.5 });
    assert(fractionalMileage.status === 400 && fractionalMileage.body.field === 'miles', 'Fractional R/O mileage should return field-specific HTTP 400');
    const recalculatedManualJob = await request('PUT', `/api/jobs/${manualJob.id}`, {
      repair_order_number: 'RO-00043', service: manualJobRecord.service, date: manualJobRecord.date, status: manualJobRecord.status,
      items: [{ type: 'labor', description: 'Diagnostic labor', qty: 2, rate: 75, amount: 150, taxable: 0 }, { type: 'part', description: 'Test part', qty: 1, rate: 25, amount: 25, taxable: 1 }],
    });
    assert(recalculatedManualJob.labor === 150 && recalculatedManualJob.parts === 25, 'Changed line items were not reflected immediately in the updated job response');
    assert(recalculatedManualJob.labor_hours === 2 && recalculatedManualJob.labor_rate === 75, 'Updated job did not derive labor hours and rate from its line items');
    await request('PUT', `/api/jobs/${manualJob.id}`, {
      repair_order_number: 'RO-00043', service: manualJobRecord.service, date: manualJobRecord.date, status: manualJobRecord.status,
      items: manualJobRecord.items,
    });
    manualJobRecord = (await request('GET', '/api/jobs')).find(job => job.id === manualJob.id);
    assert(manualJobRecord.repair_order_number === 'RO-00043', 'Repair order number did not persist after editing');
    const explicitDiscountItems = [...manualJobRecord.items, { type: 'discount', description: 'Diagnostic coupon', qty: 1, rate: 15, amount: 15 }];
    const explicitlyDiscountedJob = await request('PUT', `/api/jobs/${manualJob.id}`, {
      repair_order_number: manualJobRecord.repair_order_number, service: manualJobRecord.service, date: manualJobRecord.date,
      discount: 999, items: explicitDiscountItems,
    });
    assert(explicitlyDiscountedJob.discount === 15, 'Explicit discount line did not become the saved repair-order discount');
    assert(explicitlyDiscountedJob.labor === 75 && explicitlyDiscountedJob.parts === 0, 'Discount line was incorrectly included in labor or parts subtotals');
    const explicitlyDiscountedBalance = await request('GET', `/api/jobs/${manualJob.id}/balance`);
    assert(explicitlyDiscountedBalance.total === 60, `Discount line was counted as a charge in the saved balance: ${JSON.stringify(explicitlyDiscountedBalance)}`);
    const unnamedDiscount = await requestRaw('PUT', `/api/jobs/${manualJob.id}`, {
      items: [...manualJobRecord.items, { type: 'discount', description: '', qty: 1, rate: 5, amount: 5 }],
    });
    assert(unnamedDiscount.status === 400 && unnamedDiscount.body.field === 'description', 'Unnamed discount line should return field-specific HTTP 400');
    await request('PUT', `/api/jobs/${manualJob.id}`, {
      repair_order_number: manualJobRecord.repair_order_number, service: manualJobRecord.service, date: manualJobRecord.date,
      discount: 0, items: manualJobRecord.items,
    });
    manualJobRecord = (await request('GET', '/api/jobs')).find(job => job.id === manualJob.id);
    await request('PUT', '/api/settings', { tax_rate: 10, default_pay_method: 'Card' });
    await request('POST', '/api/payments', { customer_id: customer.id, job_id: manualJob.id, description: 'Deposit', amount: 20, method: 'Cash', date: '2026-07-29' });
    const paidJobItems = [...manualJobRecord.items, { type: 'part', description: 'Shop part', qty: 1, rate: 50, amount: 50, taxable: 1 }];
    const markedPaid = await request('PUT', `/api/jobs/${manualJob.id}`, {
      repair_order_number: manualJobRecord.repair_order_number,
      service: manualJobRecord.service,
      date: manualJobRecord.date,
      status: manualJobRecord.status,
      invoice_status: 'Paid',
      travel_fee: 25,
      items: paidJobItems,
    });
    assert(markedPaid.payment === null && markedPaid.invoice_status === 'Partial', 'A job save is not a payment');
    const due = await request('GET', `/api/jobs/${manualJob.id}/balance`);
    assert(due.total === 155 && due.paid === 20 && due.balance === 135, 'The unpaid remainder must match the ledger');
    await request('POST', '/api/payments', { customer_id: customer.id, job_id: manualJob.id, description: 'Balance received', amount: 135, method: 'Card', date: '2026-07-29' });
    // Reproduce the desktop scenario: increase a taxed part after collecting the entire original total.
    const dearer = paidJobItems.map(item => item.description === 'Shop part' ? { ...item, rate: 70, amount: 70 } : item);
    const repriced = await request('PUT', `/api/jobs/${manualJob.id}`, { invoice_status: 'Paid', travel_fee: 25, items: dearer });
    const afterReprice = await request('GET', `/api/jobs/${manualJob.id}/balance`);
    assert(repriced.payment === null && repriced.invoice_status === 'Partial', 'A price increase must not insert cash for an already-paid job');
    assert(afterReprice.total === 177 && afterReprice.paid === 155 && afterReprice.balance === 22, 'Repricing must preserve actual cash and show amount due');
    assert((await request('GET', '/api/payments')).filter(row => row.job_id === manualJob.id).length === 2, 'The ledger should retain exactly the two explicit payments');    const paidAgain = await request('PUT', `/api/jobs/${manualJob.id}`, {
      repair_order_number: manualJobRecord.repair_order_number,
      service: manualJobRecord.service,
      date: manualJobRecord.date,
      status: manualJobRecord.status,
      invoice_status: 'Paid',
      travel_fee: 25,
      items: paidJobItems,
    });
    assert(paidAgain.payment === null, 'Repeated Paid job save created another automatic payment');
    const paidNoteCorrection = await request('PUT', `/api/jobs/${manualJob.id}`, { notes: 'Receipt note corrected' });
    assert(paidNoteCorrection.payment === null && paidNoteCorrection.invoice_status === 'Paid', 'Partial correction of a paid job created a duplicate payment or changed invoice status');
    const completedPaidJob = await request('PUT', `/api/jobs/${manualJob.id}`, { status: 'Complete' });
    assert(completedPaidJob.status === 'Complete' && completedPaidJob.invoice_status === 'Paid', 'Paid repair order could not be completed before locking');
    const lockedJobUpdate = await requestRaw('PUT', `/api/jobs/${manualJob.id}`, { notes: 'Must not change a locked repair order' });
    assert(lockedJobUpdate.status === 409 && /completed and paid/i.test(lockedJobUpdate.body.error), 'Completed and paid repair order was not locked against API edits');
    const manualJobPayments = (await request('GET', '/api/payments')).filter(payment => payment.job_id === manualJob.id);
    assert(manualJobPayments.length === 2 && manualJobPayments.reduce((sum, payment) => sum + payment.amount, 0) === 155, 'Job payments do not equal the paid job total with parts-only tax');
    assert(manualJobPayments.every(payment => payment.repair_order_number === 'RO-00043'), 'Job-linked payments did not return their repair-order number');

    const rollbackJob = await request('POST', '/api/jobs', {
      customer_id: customer.id,
      vehicle_id: vehicle.id,
      repair_order_number: 'RO-00044',
      service: 'Payment rollback check',
      date: '2026-07-29',
      items: [{ type: 'labor', description: 'Labor', qty: 1, rate: 50, amount: 50, taxable: 0 }],
    });
    const hintedPaid = await request('PUT', `/api/jobs/${rollbackJob.id}`, { invoice_status: 'Paid', notes: 'Legacy client status hint' });
    assert(hintedPaid.payment === null && hintedPaid.invoice_status === 'Unpaid', 'Paid without a collection must not change the ledger or state');
    const unpaidCreate = await request('POST', '/api/jobs', {
      customer_id: customer.id, vehicle_id: vehicle.id, repair_order_number: 'RO-00045', service: 'New job status hint',
      date: '2026-07-29', invoice_status: 'Paid', items: [{ type: 'labor', description: 'Labor', qty: 1, rate: 50 }],
    });
    assert(unpaidCreate.payment === null && unpaidCreate.invoice_status === 'Unpaid', 'A new job cannot record payment');
    assert(!(await request('GET', '/api/payments')).some(row => [rollbackJob.id, unpaidCreate.id].includes(row.job_id)), 'Job saves must not create payment rows');    const invalidRepairOrder = await requestRaw('PUT', `/api/jobs/${manualJob.id}`, { date: manualJobRecord.date, repair_order_number: { invalid: true } });
    assert(invalidRepairOrder.status === 400 && invalidRepairOrder.body.field === 'repair_order_number', 'Invalid repair order input should return field-specific HTTP 400');
    const invalidJobStatus = await requestRaw('POST', '/api/jobs', { customer_id: customer.id, vehicle_id: vehicle.id, date: '2026-07-29', status: 'Almost done' });
    assert(invalidJobStatus.status === 400 && invalidJobStatus.body.field === 'status', 'Invalid work-order status should return field-specific HTTP 400');
    const invalidInvoiceStatus = await requestRaw('PUT', `/api/jobs/${manualJob.id}`, { date: manualJobRecord.date, invoice_status: 'Maybe paid' });
    assert(invalidInvoiceStatus.status === 400 && invalidInvoiceStatus.body.field === 'invoice_status', 'Invalid invoice status should return field-specific HTTP 400');
    const invalidItemDescription = await requestRaw('PUT', `/api/jobs/${manualJob.id}`, { date: manualJobRecord.date, items: [{ type: 'labor', description: { invalid: true }, qty: 1, rate: 10 }] });
    assert(invalidItemDescription.status === 400 && invalidItemDescription.body.field === 'description', 'Invalid line-item description should return field-specific HTTP 400');
    const jobAfterRejectedUpdates = (await request('GET', '/api/jobs')).find(job => job.id === manualJob.id);
    assert(jobAfterRejectedUpdates.repair_order_number === manualJobRecord.repair_order_number && jobAfterRejectedUpdates.invoice_status === 'Paid', 'Rejected job updates changed the saved repair order');
    const inventory = await request('POST', '/api/inventory', {
      name: 'Brake Pad Set',
      quantity: 1,
      cost: 40,
      retail_price: 80,
    });
    const estimate = await request('POST', '/api/estimates', {
      customer_id: customer.id,
      vehicle_id: vehicle.id,
      date: '2026-07-29',
      miles: 13500,
      status: 'Approved',
      customer_complaint: 'Brake noise',
      items: [{
        type: 'part',
        description: 'Brake pads',
        qty: 2,
        rate: 80,
        amount: 160,
        inventory_id: inventory.id,
      }],
    });
    const taxedEstimate = await request('POST', '/api/estimates', {
      customer_id: customer.id,
      vehicle_id: vehicle.id,
      date: '2026-07-29',
      estimate_number: 'EST-9999',
      miles: 12000,
      tax_rate: 10,
      total: 999,
      items: [
        { type: 'labor', description: 'Labor', qty: 1, rate: 100, amount: 100 },
        { type: 'parts', description: 'Part', qty: 1, rate: 50, amount: 50 },
      ],
    });
    assert(taxedEstimate.total === 155, `Estimate should tax only parts and ignore a supplied total, got ${taxedEstimate.total}`);
    const firstEstimateSequence = Number(estimate.estimate_number.match(/^EST-(\d+)$/)?.[1]);
    const secondEstimateSequence = Number(taxedEstimate.estimate_number.match(/^EST-(\d+)$/)?.[1]);
    assert(Number.isSafeInteger(firstEstimateSequence), `First estimate did not receive an EST-#### number: ${estimate.estimate_number}`);
    assert(secondEstimateSequence === firstEstimateSequence + 1, `Estimate numbers were not sequential: ${estimate.estimate_number}, ${taxedEstimate.estimate_number}`);
    assert(taxedEstimate.estimate_number !== 'EST-9999', 'Client input overrode the server-assigned estimate number');
    const legacyEstimateDb = new Database(path.join(dataDir, 'wrenchpro.db'));
    legacyEstimateDb.prepare("UPDATE estimate_items SET inventory_id=? WHERE estimate_id=? AND type='labor'").run(inventory.id, taxedEstimate.id);
    legacyEstimateDb.close();
    let estimateMileageVehicle = (await request('GET', '/api/vehicles')).find(row => row.id === vehicle.id);
    assert(estimateMileageVehicle.miles === 13500, 'Estimate creation did not advance vehicle mileage or allowed a lower estimate to reduce it');
    const negativeEstimateMileage = await requestRaw('PUT', `/api/estimates/${estimate.id}`, { miles: -1 });
    assert(negativeEstimateMileage.status === 400 && negativeEstimateMileage.body.field === 'miles', 'Negative estimate mileage should return field-specific HTTP 400');
    const fractionalEstimateMileage = await requestRaw('PUT', `/api/estimates/${estimate.id}`, { miles: 13500.5 });
    assert(fractionalEstimateMileage.status === 400 && fractionalEstimateMileage.body.field === 'miles', 'Fractional estimate mileage should return field-specific HTTP 400');
    const orderedEstimates = await request('GET', '/api/estimates');
    assert(orderedEstimates[0].id === taxedEstimate.id && orderedEstimates[1].id === estimate.id, 'Same-day estimates were not returned newest first');

    const insufficient = await requestRaw('POST', `/api/estimates/${estimate.id}/convert`);
    assert(insufficient.status === 409, `Insufficient inventory should return 409, got ${insufficient.status}`);
    let inventoryRows = await request('GET', '/api/inventory');
    assert(inventoryRows.find(row => row.id === inventory.id).quantity === 1, 'Rejected conversion changed inventory');

    await request('PUT', `/api/estimates/${estimate.id}`, {
      status: 'Approved',
      customer_complaint: 'Brake noise',
      miles: 14000,
      items: [{
        type: 'part',
        description: 'Brake pads',
        qty: 1,
        rate: 80,
        amount: 80,
        inventory_id: inventory.id,
      }],
    });
    estimateMileageVehicle = (await request('GET', '/api/vehicles')).find(row => row.id === vehicle.id);
    assert(estimateMileageVehicle.miles === 14000, 'Editing an estimate did not advance vehicle mileage');
    await request('PUT', `/api/estimates/${taxedEstimate.id}`, { status: 'Draft', miles: 11000 });
    estimateMileageVehicle = (await request('GET', '/api/vehicles')).find(row => row.id === vehicle.id);
    assert(estimateMileageVehicle.miles === 14000, 'Editing an older estimate reduced vehicle mileage');
    const firstEstimateConversion = await request('POST', `/api/estimates/${estimate.id}/convert`);
    const secondEstimateConversion = await request('POST', `/api/estimates/${estimate.id}/convert`);
    assert(firstEstimateConversion.job_id === secondEstimateConversion.job_id, 'Repeat estimate conversion created a second job');
    assert(secondEstimateConversion.already_converted === true, 'Repeat estimate conversion was not identified as idempotent');
    assert(/^RO-\d{4,}$/.test(firstEstimateConversion.repair_order_number), `Converted estimate did not receive an RO-#### number: ${firstEstimateConversion.repair_order_number}`);
    assert(secondEstimateConversion.repair_order_number === firstEstimateConversion.repair_order_number, 'Repeat estimate conversion changed the repair-order number');
    const convertedEstimateJob = (await request('GET', '/api/jobs')).find(job => job.id === firstEstimateConversion.job_id);
    assert(convertedEstimateJob.labor_hours === 0 && convertedEstimateJob.labor_rate === 0, 'Parts-only estimate conversion created phantom labor hours');
    assert(convertedEstimateJob.miles === 14000, 'Estimate mileage was not carried into the converted repair order');
    await request('PUT', `/api/estimates/${taxedEstimate.id}`, { status: 'Approved', discount: 30 });
    const discountedConversion = await request('POST', `/api/estimates/${taxedEstimate.id}/convert`);
    const discountedJob = (await request('GET', '/api/jobs')).find(job => job.id === discountedConversion.job_id);
    assert(discountedJob.items.find(item => item.type === 'labor').inventory_id === null, 'Estimate conversion retained a legacy inventory link on labor');
    assert(discountedJob.labor_hours === 1 && discountedJob.labor_rate === 100, 'Converted estimate did not preserve derived labor hours and rate');
    assert(discountedJob.discount === 30, 'Estimate discount was not carried into the converted repair order');
    assert(discountedJob.tax_rate === 10, 'Partial estimate update discarded the saved tax rate before conversion');
    const discountedBalance = await request('GET', `/api/jobs/${discountedJob.id}/balance`);
    assert(discountedBalance.total === 124 && discountedBalance.tax === 4, `Converted discount pricing changed from the approved $124 total: ${JSON.stringify(discountedBalance)}`);
    const paidDiscountedJob = await request('PUT', `/api/jobs/${discountedJob.id}`, {
      service: discountedJob.service, repair_order_number: discountedJob.repair_order_number, date: discountedJob.date,
      status: 'Complete', invoice_status: 'Paid', discount: 30, items: discountedJob.items,
    });
    assert(paidDiscountedJob.payment === null && paidDiscountedJob.invoice_status === 'Unpaid', `Paid conversion recorded ${paidDiscountedJob.payment?.amount} instead of the discounted $124 balance`);
    inventoryRows = await request('GET', '/api/inventory');
    assert(inventoryRows.find(row => row.id === inventory.id).quantity === 0, 'Successful conversion did not deduct inventory exactly once');

    await request('PUT', `/api/jobs/${firstEstimateConversion.job_id}`, {
      service: 'Brake pads',
      date: '2026-07-29',
      status: 'Complete',
      estimate_id: estimate.id,
      items: [{ type: 'part', description: 'Brake pads', qty: 1, rate: 80, amount: 80, taxable: 1 }],
    });
    let jobs = await request('GET', '/api/jobs');
    assert(jobs.find(job => job.id === firstEstimateConversion.job_id).closed_at, 'Completed job did not receive closed_at');

    await request('PUT', `/api/jobs/${firstEstimateConversion.job_id}`, {
      service: 'Brake pads',
      date: '2026-07-29',
      status: 'In Progress',
      estimate_id: estimate.id,
      items: [{ type: 'part', description: 'Brake pads', qty: 1, rate: 80, amount: 80, taxable: 1 }],
    });
    jobs = await request('GET', '/api/jobs');
    assert(jobs.find(job => job.id === firstEstimateConversion.job_id).closed_at === null, 'Reopened job retained closed_at');

    const dashboardBefore = await request('GET', '/api/dashboard');
    const dashboardDate = new Date();
    const dashboardDateString = `${dashboardDate.getFullYear()}-${String(dashboardDate.getMonth() + 1).padStart(2, '0')}-${String(dashboardDate.getDate()).padStart(2, '0')}`;
    await request('POST', '/api/payments', { customer_id: customer.id, description: 'Dashboard monthly revenue QA', amount: 123, method: 'Cash', date: dashboardDateString });
    await request('POST', '/api/expenses', { description: 'Dashboard monthly expense QA', category: 'Other', amount: 23, date: dashboardDateString });
    const dashboardAfter = await request('GET', '/api/dashboard');
    assert(dashboardAfter.monthRevenue - dashboardBefore.monthRevenue === 123, 'Dashboard monthly revenue did not use payment dates');
    assert(dashboardAfter.monthExpenses - dashboardBefore.monthExpenses === 23, 'Dashboard monthly expenses did not use expense dates');
    assert(dashboardAfter.monthNetProfit - dashboardBefore.monthNetProfit === 100, 'Dashboard monthly net profit did not equal monthly revenue minus expenses');
    assert(dashboardAfter.totalRevenue - dashboardBefore.totalRevenue === 123 && dashboardAfter.totalExpenses - dashboardBefore.totalExpenses === 23, 'Dashboard all-time totals changed inconsistently with monthly totals');

    const invoiceJob = await request('POST', '/api/jobs', {
      customer_id: customer.id, vehicle_id: vehicle.id, date: '2026-07-29',
      service: 'Invoice lock QA', items: [{ type: 'part', description: 'Brake pads', qty: 1, rate: 80 }],
    });
    const invoiceRoute = `/api/jobs/${invoiceJob.id}/issued-invoice`;
    assert((await request('GET', invoiceRoute)).invoice === null, 'An unissued order must not invent invoice history');
    const beforeIssue = await request('GET', `/api/jobs/${invoiceJob.id}/balance`);
    const issueResult = await requestRaw('POST', invoiceRoute);
    const { invoice } = issueResult.body;
    assert(issueResult.status === 201 && invoice.invoice_number.endsWith('-01') && invoice.job.items[0].amount === 80, 'Invoice did not persist the original amount using a new numbering format');
    assert((await requestRaw('POST', invoiceRoute)).status === 200, 'Repeat issuance did not return the original invoice');
    assert((await requestRaw('PUT', `/api/jobs/${invoiceJob.id}`, {
      items: [{ ...invoice.job.items[0], rate: 100 }],
    })).status === 409, 'Issued invoice allowed RO repricing');
    assert((await requestRaw('DELETE', `/api/jobs/${invoiceJob.id}`)).status === 409, 'Issued but unpaid invoice was deleted');
    await request('PUT', `/api/jobs/${invoiceJob.id}`, { notes:'Internal note after issue', status:'Complete', items:invoice.job.items });
    await request('PUT', '/api/settings', { tax_rate: 15, invoice_terms:'Changed terms' });
    const afterSettings = await request('GET', `/api/jobs/${invoiceJob.id}/balance`);
    assert(afterSettings.total === beforeIssue.total, 'Settings change modified the issued RO balance');
    await request('POST', '/api/payments', { customer_id: customer.id, job_id: invoiceJob.id, description:'Invoice payment', amount:20, method:'Cash', date:'2026-07-29' });
    const afterInvoicePay = await request('GET', `/api/jobs/${invoiceJob.id}/balance`);
    assert(afterInvoicePay.paid === 20 && afterInvoicePay.total === beforeIssue.total, 'Payment failed to update the ledger without repricing');
    assert(JSON.stringify((await request('GET', invoiceRoute)).invoice) === JSON.stringify(invoice), 'Reopened invoice changed after payments, settings, or job updates');

    const legacyInvoiceJob = await request('POST', '/api/jobs', {
      customer_id: customer.id, vehicle_id: vehicle.id, date: '2026-07-29',
      service: 'Aggregate-only invoice QA', labor: 110, parts: 80, discount: 10,
    });
    await request('POST', `/api/jobs/${legacyInvoiceJob.id}/issued-invoice`);
    const legacyUpdated = await request('PUT', `/api/jobs/${legacyInvoiceJob.id}`, { notes:'Legacy note after issue' });
    assert(legacyUpdated.invoice_issued && legacyUpdated.notes==='Legacy note after issue' && legacyUpdated.items.length===0 && legacyUpdated.parts===80, 'Issued aggregate-only RO could not be edited without introducing line items');

    console.log('Local desktop API QA passed:', JSON.stringify({
      port,
      leadId: lead.id,
      customerId: customer.id,
      estimateId: estimate.id,
      jobId: firstEstimateConversion.job_id,
    }));
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await new Promise(resolve => child.once('exit', resolve));
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error.stack || error.message || String(error));
  process.exit(1);
});
