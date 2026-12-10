import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { appFixture, syntheticSchedule, syntheticForecast, ADMIN_PASSWORD } from './helpers.js';

function rowByLabel(sheet, label) {
  let number;
  sheet.eachRow(row => { if (row.getCell(1).value === label) number = row.number; });
  assert.ok(number, `导出缺少行：${label}`);
  return number;
}

function valueByHeader(sheet, row, header) {
  const column = sheet.getRow(1).values.indexOf(header);
  assert.ok(column > 0, `导出缺少列：${header}`);
  return sheet.getRow(row).getCell(column).value;
}

test('分期批注经上传持久化、父子汇总及导出后已付未付一致，预估只加一次', async t => {
  const f = await appFixture(t);
  const admin = await f.login();
  const source = new ExcelJS.Workbook(); await source.xlsx.load(await syntheticSchedule());
  const sheet = source.getWorksheet('谈判付款');
  sheet.getCell('P1').value = '2026年11月2日';
  sheet.getCell('P2').value = 150;
  sheet.getCell('P2').note = '11月5日核实-已支付';
  await f.upload('schedule', Buffer.from(await source.xlsx.writeBuffer()), admin);
  for (const [slot, cents] of [['shipment', 10], ['after_sales', 20], ['unregistered', 30]]) {
    await f.upload(slot, await syntheticForecast(cents), admin);
  }
  const query = '?from=2026-11&to=2026-11';
  const dashboard = (await f.request(`/dashboard${query}`, { session: admin })).data;
  const total = dashboard.paymentTable.rows.find(row => row.id === 'total');
  assert.deepEqual(total.cells['2026-11'], { paidCents: 35000, unpaidCents: 51000, totalCents: 86000,
    paymentReviewCents: 0, uncertainCount: 0, appliedUnpaidCents: 0, unappliedUnpaidCents: 51000,
    applicationReviewCents: 0, applicationReviewCount: 0 });
  const negotiated = dashboard.records.find(row => row.category === 'negotiated');
  assert.equal(negotiated.selectedPaidCents, 15000);
  assert.equal(negotiated.selectedUnpaidCents, 45000);
  assert.equal(negotiated.selectedPlans[0].paymentEvidence[0].sourceCell, 'P2');
  const exported = await f.request(`/dashboard/export${query}`, { session: admin });
  assert.equal(exported.status, 200);
  const book = new ExcelJS.Workbook(); await book.xlsx.load(exported.bytes);
  const monthly = book.getWorksheet('月度付款汇总');
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '2026-11已付（元）'), 350);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '2026-11未付（元）'), 510);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '所选期间合计（元）'), 860);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '2026-11未提交申请单金额（元）'), 510);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '所选期间未提交申请单金额（元）'), dashboard.summary.unappliedUnpaidCents / 100);
  const details = book.getWorksheet('筛选明细');
  assert.equal(valueByHeader(details, 2, '选定范围已付（新规则）'), 150);
  assert.match(valueByHeader(details, 2, '付款判定依据'), /P2.*150元.*11月5日核实-已支付/s);
  assert.equal(valueByHeader(details, 2, '批注付款日期'), '2026-11：11月5日');
  assert.match(valueByHeader(details, 3, '付款依据版本'), /xlsx.*[a-f0-9-]{36}/);
  const metrics = book.getWorksheet('统计口径');
  assert.equal(valueByHeader(metrics, rowByLabel(metrics, '期间计划（含预估）'), '金额或说明'), dashboard.summary.planCents / 100);
  assert.equal(valueByHeader(metrics, rowByLabel(metrics, '期间已付'), '金额或说明'), dashboard.summary.paidCents / 100);
  assert.equal(valueByHeader(metrics, rowByLabel(metrics, '期间未付'), '金额或说明'), dashboard.summary.remainingCents / 100);
  assert.equal(valueByHeader(metrics, rowByLabel(metrics, '已申请未付'), '金额或说明'), 0);
  const paymentDetails = book.getWorksheet('付款明细');
  assert.equal(paymentDetails.rowCount, dashboard.records.length + 1);
  assert.equal(valueByHeader(paymentDetails, 2, '总金额（元）'), 600);
  assert.equal(valueByHeader(paymentDetails, 2, '已申请未付金额（元）'), 0);
  assert.equal(valueByHeader(paymentDetails, 2, '未申请金额（元）'), 450);
  assert.match(valueByHeader(paymentDetails, 2, '申请判定依据'), /未提交/);
  assert.equal(valueByHeader(paymentDetails, 3, '总金额（元）'), 200);
  assert.equal(valueByHeader(paymentDetails, 3, '已申请未付金额（元）'), 0);
  assert.equal(valueByHeader(paymentDetails, 3, '未申请金额（元）'), 0);
  assert.equal(valueByHeader(paymentDetails, 4, '未申请金额（元）'), 10);
  for (const [header, cents] of [['总金额（元）', dashboard.summary.planCents],
    ['已申请未付金额（元）', dashboard.summary.appliedUnpaidCents], ['未申请金额（元）', dashboard.summary.unappliedUnpaidCents]]) {
    const total = paymentDetails.getRows(2, dashboard.records.length).reduce((sum, row) => sum + valueByHeader(paymentDetails, row.number, header), 0);
    assert.equal(total, cents / 100);
  }
});

test('申请批注按金额格逐批统计，跨月汇总、导出、重启和恢复同一口径', async t => {
  const f = await appFixture(t);
  const admin = await f.login();
  const source = new ExcelJS.Workbook(); await source.xlsx.load(await syntheticSchedule());
  const sheet = source.getWorksheet('谈判付款');
  for (const [column, date, amount, comment] of [
    ['P', '2026年11月2日', 150, '申请日期（付款节奏跟进）：2026年11月2日\n付款时间（付款节奏跟进）：2026年11月5日'],
    ['Q', '2026年11月16日', 200, '申请日期（付款节奏跟进）：2026年11月10日（批次归属待核对）'],
    ['R', '2026年11月30日', 250, ''],
    ['S', '2026年12月14日', 400, ''],
  ]) {
    sheet.getCell(`${column}1`).value = date;
    sheet.getCell(`${column}2`).value = amount;
    if (comment) sheet.getCell(`${column}2`).note = comment;
  }
  const normal = source.getWorksheet('正常付款');
  normal.getCell('L1').value = '是否提交付款申请单';
  normal.getCell('L2').value = '未提交';
  normal.getCell('L3').value = '未提交';
  const initial = await f.upload('schedule', Buffer.from(await source.xlsx.writeBuffer()), admin, '逐批申请_V1.xlsx');
  const query = '?from=2026-11&to=2026-12';
  const read = async () => (await f.request(`/dashboard${query}`, { session: admin })).data;
  const data = await read();
  const negotiated = data.records.find(record => record.category === 'negotiated');
  assert.equal(negotiated.applicationState, 'partial');
  assert.deepEqual(negotiated.selectedPlans.map(plan => [plan.month, plan.appliedUnpaidCents, plan.unappliedUnpaidCents]),
    [['2026-11', 20000, 25000], ['2026-12', 0, 40000]]);
  assert.ok(negotiated.selectedPlans[0].applicationEvidence.some(evidence => evidence.sourceCell === 'Q2' && evidence.amountCents === 20000));
  assert.equal(data.summary.appliedUnpaidCents, 20000);
  assert.equal(data.summary.unappliedUnpaidCents, 95000);
  assert.equal(data.summary.appliedUnpaidCents + data.summary.unappliedUnpaidCents, data.summary.remainingCents);
  assert.deepEqual(data.appliedUnpaidRecords.map(record => record.key), [negotiated.key]);
  const exported = new ExcelJS.Workbook();
  await exported.xlsx.load((await f.request(`/dashboard/export${query}`, { session: admin })).bytes);
  assert.equal(valueByHeader(exported.getWorksheet('付款明细'), 2, '已申请未付金额（元）'), 200);
  assert.equal(valueByHeader(exported.getWorksheet('付款明细'), 2, '未申请金额（元）'), 650);
  assert.match(valueByHeader(exported.getWorksheet('筛选明细'), 2, '申请依据位置及原文'), /（批次归属待核对）/);
  const monthly = exported.getWorksheet('月度付款汇总');
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '2026-11未提交申请单金额（元）'), 250);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '2026-12未提交申请单金额（元）'), 700);
  await f.restart();
  assert.deepEqual((await read()).paymentTable, data.paymentTable);
  sheet.getCell('Q2').note = '';
  const replacement = await f.upload('schedule', Buffer.from(await source.xlsx.writeBuffer()), admin, '逐批申请_V2.xlsx');
  assert.equal((await read()).summary.appliedUnpaidCents, 0);
  const restored = await f.request('/files/schedule/restore', { method: 'POST', session: admin,
    body: { versionId: initial.versionId, baseRevision: replacement.activated.data.slot.revision } });
  assert.equal(restored.status, 200, JSON.stringify(restored.data));
  assert.deepEqual((await read()).paymentTable, data.paymentTable);
});

test('上传后已确认与两类待核对金额分别汇总，API、下载下钻及重启保持同一口径', async t => {
  const f = await appFixture(t), admin = await f.login();
  const source = new ExcelJS.Workbook(); await source.xlsx.load(await syntheticSchedule());
  const negotiated = source.getWorksheet('谈判付款');
  negotiated.getCell('P1').value = '2026年11月2日';
  negotiated.getCell('P2').value = 150;
  negotiated.getCell('P2').note = '11月5日-已付部分';
  const normal = source.getWorksheet('正常付款');
  normal.getCell('L1').value = '是否提交付款申请单';
  normal.getCell('L3').value = '部分提交';
  await f.upload('schedule', Buffer.from(await source.xlsx.writeBuffer()), admin);
  await f.upload('shipment', await syntheticForecast(10), admin);
  const query = '?from=2026-11&to=2026-12';
  const data = (await f.request(`/dashboard${query}`, { session: admin })).data;
  assert.equal(data.summary.planCents, 151000);
  assert.equal(data.summary.paidCents, 20000);
  assert.equal(data.summary.remainingCents, 71000);
  assert.equal(data.summary.paymentReviewCents, 60000);
  assert.equal(data.summary.uncertainCount, 1);
  assert.equal(data.summary.applicationReviewCents, 30000);
  assert.equal(data.summary.applicationReviewCount, 1);
  const aggregate = data.paymentTable.rows.find(row => row.id === 'total');
  for (const totals of [...Object.values(aggregate.cells), aggregate.period]) {
    assert.equal(totals.totalCents, totals.paidCents + totals.unpaidCents + totals.paymentReviewCents);
    assert.equal(totals.unpaidCents, totals.appliedUnpaidCents + totals.unappliedUnpaidCents + totals.applicationReviewCents);
  }
  assert.equal(data.records.find(row => row.category === 'negotiated').selectedPlans[0].paidCents, null);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load((await f.request(`/dashboard/export${query}`, { session: admin })).bytes);
  const monthly = book.getWorksheet('月度付款汇总'), totalRow = rowByLabel(monthly, '总合计');
  assert.equal(valueByHeader(monthly, totalRow, '所选期间已付（元）'), 200);
  assert.equal(valueByHeader(monthly, totalRow, '所选期间未付（元）'), 710);
  assert.equal(valueByHeader(monthly, totalRow, '所选期间付款待核对金额（元）'), 600);
  assert.equal(valueByHeader(monthly, totalRow, '所选期间申请待核对金额（元）'), 300);
  const review = book.getWorksheet('金额待核对明细');
  assert.equal(review.rowCount, 3);
  assert.deepEqual(review.getRows(2, 2).map(row => valueByHeader(review, row.number, '核对类型')), ['付款状态待核对', '申请状态待核对']);
  assert.equal(valueByHeader(review, 2, '原记录已付（元）'), '待核对');
  assert.equal(valueByHeader(review, 3, '原记录未付（元）'), 300);
  const download = await f.request(`/dashboard/export${query}&exportView=drilldown&table=monthly&rowId=total&detailMonth=2026-11&measure=paymentReviewCents`, { session: admin });
  assert.equal(download.status, 200);
  const drill = new ExcelJS.Workbook(); await drill.xlsx.load(download.bytes);
  const drillRows = drill.getWorksheet('付款金额明细');
  assert.equal(drillRows.rowCount, 3, '一笔业务明细加合计行');
  assert.equal(valueByHeader(drillRows, 2, '供应商'), '合成供应商甲');
  assert.equal(valueByHeader(drillRows, 2, '已付（元）'), '待核对');
  assert.equal(valueByHeader(drillRows, 2, '付款待核对金额（元）'), 600);
  await f.restart();
  const refreshed = (await f.request(`/dashboard${query}`, { session: admin })).data;
  assert.deepEqual(refreshed.summary, data.summary);
  assert.deepEqual(refreshed.paymentTable, data.paymentTable);
});


test('正常付款预估日期经上传归月，六项子类含预估、下钻筛选和导出一致', async t => {
  const f = await appFixture(t);
  const admin = await f.login();
  const source = new ExcelJS.Workbook(); await source.xlsx.load(await syntheticSchedule());
  const sheet = source.getWorksheet('正常付款');
  sheet.getCell('L1').value = '预估时间';
  sheet.getCell('L2').value = '2027年1月'; // 原应付时间在11月，付款进度仍为已付。
  sheet.getCell('L3').value = '待定'; // 不退回原应付时间12月。
  const uploaded = await f.upload('schedule', Buffer.from(await source.xlsx.writeBuffer()), admin);
  assert.deepEqual(uploaded.draft.data.categoryCounts, { negotiated: 1, normal_unreconciled: 2 });
  await f.upload('shipment', await syntheticForecast(50), admin);
  const query = '?from=2026-11&to=2027-01';
  const data = (await f.request(`/dashboard${query}`, { session: admin })).data;
  const normal = data.paymentTable.rows.find(row => row.id === 'normal_group');
  assert.equal(normal.label, '正常付款');
  assert.deepEqual(normal.categories, ['negotiated_normal', 'normal', 'normal_unreconciled', 'shipment', 'after_sales', 'unregistered']);
  assert.equal(normal.cells['2026-11'].totalCents, 5000);
  assert.deepEqual(normal.cells['2027-01'], { paidCents: 20000, unpaidCents: 0, totalCents: 20000,
    paymentReviewCents: 0, uncertainCount: 0, appliedUnpaidCents: 0, unappliedUnpaidCents: 0,
    applicationReviewCents: 0, applicationReviewCount: 0 });
  assert.equal(data.pendingPaymentTable.rows.find(row => row.id === 'normal_group').cells.pending.unpaidCents, 30000);
  const forecast = data.paymentTable.rows.find(row => row.id === 'shipment');
  assert.equal(forecast.parentId, 'normal_group');
  assert.equal(forecast.cells['2026-11'].totalCents, 5000);
  assert.equal(data.paymentTable.rows.find(row => row.id === 'total').period.totalCents, 125000);
  const filtered = (await f.request('/dashboard?category=normal_unreconciled&month=2027-01', { session: admin })).data;
  const dated = filtered.records.filter(record => record.selectedPlans.some(plan => plan.month === '2027-01'));
  assert.equal(dated.length, 1);
  assert.equal(dated[0].sourceRow, 2);
  assert.equal(dated[0].selectedPaidCents, 20000);
  assert.equal(filtered.pendingPaymentTable.rows.find(row => row.id === 'total').cells.pending.totalCents, 30000);
  const output = new ExcelJS.Workbook();
  await output.xlsx.load((await f.request(`/dashboard/export${query}`, { session: admin })).bytes);
  const monthly = output.getWorksheet('月度付款汇总');
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '正常付款-资金台账表'), '2027-01已付（元）'), 200);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '正常付款'), '所选期间合计（元）'), 250);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '正常付款-发货计划预估'), '上级分类'), '正常付款');
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '所选期间合计（元）'), 1250);
  const pending = output.getWorksheet('时间待定付款汇总');
  assert.equal(valueByHeader(pending, rowByLabel(pending, '正常付款-资金台账表'), '时间待定未付（元）'), 300);
  assert.equal(valueByHeader(pending, rowByLabel(pending, '正常付款-资金台账表'), '时间待定未提交申请单金额（元）'), 300);
  assert.equal(data.records.length, 3);
  assert.equal(data.pendingRecords.length, 1);
  assert.equal(output.getWorksheet('筛选明细').rowCount, 4);
  assert.equal(output.getWorksheet('时间待定明细').rowCount, 2);
  assert.equal(valueByHeader(output.getWorksheet('时间待定明细'), 2, '选定期间计划金额'), 300);
  await f.restart();
  assert.deepEqual((await f.request(`/dashboard${query}`, { session: admin })).data.paymentTable, data.paymentTable);
});

test('完整 API 挂载的认证、CSRF、Origin 与 JSON 拒绝均在产生副作用前生效并记录', async t => {
  const f = await appFixture(t);
  assert.equal((await f.request('/health')).status, 200);
  assert.equal((await f.request('/auth/status')).data.initialized, true);
  assert.equal((await f.request('/dashboard')).status, 401);
  for (const path of ['/.env', '/.git/config', '/wp-admin/', '/index.php']) {
    assert.equal((await f.request(path)).status, 404, `匿名异常路径 ${path}`);
  }
  const admin = await f.login();
  assert.equal(admin.status, 200);
  assert.match(admin.headers.get('set-cookie'), /HttpOnly/);
  assert.match(admin.headers.get('set-cookie'), /SameSite=Strict/);
  assert.equal((await f.request('/auth/session', { session: admin })).data.user.username, 'admin');
  const noCsrf = await f.request('/files/shipment/restore', { method: 'POST', session: admin, csrf: false, body: { versionId: 'none', baseRevision: 0 } });
  assert.equal(noCsrf.status, 403);
  const originRejected = await f.request('/auth/login', { method: 'POST', body: { username: 'admin', password: ADMIN_PASSWORD }, headers: { Origin: 'https://unrelated.invalid' } });
  assert.equal(originRejected.status, 403);
  const crossSite = await f.request('/auth/login', { method: 'POST', body: { username: 'admin', password: ADMIN_PASSWORD }, headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(crossSite.status, 403);
  const malformed = await f.request('/files/shipment/activate', { method: 'POST', session: admin, rawBody: '{"token":',
    headers: { 'X-Forwarded-For': '203.0.113.99' } });
  assert.equal(malformed.status, 400);
  for (const path of ['/files/shipment/activate', '/files/shipment/restore']) {
    assert.equal((await f.request(path, { method: 'POST', session: admin })).status, 400, `空请求体 ${path}`);
  }
  assert.equal((await f.request('/files/shipment/activate', { method: 'POST', session: admin, body: [] })).status, 400);
  const logs = await f.request('/logs?kind=security', { session: admin });
  assert.equal(logs.status, 200);
  assert.ok(logs.data.items.some(log => log.action === '请求校验失败' && log.status === 403));
  assert.equal(logs.data.items.filter(log => log.action === '跨站请求已拦截').length, 2);
  assert.ok(logs.data.items.some(log => log.status === 400));
  assert.ok(logs.data.items.filter(log => log.status === 400).every(log => log.ip === '127.0.0.1'));
  const scans = logs.data.items.filter(log => log.action === '疑似路径探测');
  assert.equal(scans.length, 4);
  assert.ok(scans.every(log => log.status === 404 && log.actorName === '' && log.outcome === 'blocked'));
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM file_versions').get().n, 0);
  assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM audit_logs').all()).includes(ADMIN_PASSWORD));
});

test('四个槽位支持中文文件名、分表校验及独立激活，坏文件不替换旧数据', async t => {
  const f = await appFixture(t);
  const admin = await f.login();
  const scheduleBytes = await syntheticSchedule();
  const initial = await f.request('/files', { session: admin });
  assert.equal(initial.data.slots.length, 5);
  assert.ok(initial.data.slots.every(slot => slot.currentVersionId === null));
  const schedule = await f.upload('schedule', scheduleBytes, admin, '付款节奏合成_V1.xlsx');
  assert.equal(schedule.draft.data.filename, '付款节奏合成_V1.xlsx');
  assert.deepEqual(schedule.draft.data.categoryCounts, { negotiated: 1, normal: 2 });
  assert.equal(schedule.activated.data.slot.revision, 1);
  for (const [slotId, amount] of [['shipment', 10], ['after_sales', 20], ['unregistered', 30]]) {
    const result = await f.upload(slotId, await syntheticForecast(amount), admin, `${slotId}_预估.xlsx`);
    assert.equal(result.activated.data.slot.recordCount, 1);
    assert.deepEqual(result.draft.data.selectedSheets, ['合成人员']);
  }
  const before = (await f.request('/files', { session: admin })).data.slots;
  const badDraft = await f.preview('shipment', await syntheticForecast(50, { invalid: true }), admin, '金额无效.xlsx');
  assert.equal(badDraft.status, 200);
  assert.ok(badDraft.data.validationError);
  const badActivation = await f.activate('shipment', badDraft, admin);
  assert.equal(badActivation.status, 422);
  assert.ok(badActivation.data.issues.some(issue => issue.sourceRow === 2));
  assert.equal((await f.preview('shipment', Buffer.from('not-an-xlsx'), admin)).status, 422);
  assert.equal((await f.preview('shipment', scheduleBytes, admin, '错误扩展名.xls')).status, 422);
  const after = (await f.request('/files', { session: admin })).data.slots;
  assert.deepEqual(after, before);
  const data = await f.request('/dashboard?from=2026-11&to=2026-11', { session: admin });
  assert.equal(data.status, 200);
  assert.equal(data.data.summary.planCents, 86000);
  assert.equal(data.data.summary.paidCents, 20000);
  assert.equal(data.data.summary.remainingCents, 66000);
  assert.equal(data.data.summary.missingPaidCount, 0);
  assert.deepEqual(data.data.summary.forecastCents, { shipment: 1000, after_sales: 2000, unregistered: 3000 });
  assert.equal(data.data.summary.missingSourceCount, 0);
});

test('新三类付款和空金额通过预览激活、筛选及导出，重新打开后仍按零保存', async t => {
  const f = await appFixture(t);
  const admin = await f.login();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await syntheticSchedule());
  const negotiated = workbook.getWorksheet('谈判付款');
  negotiated.addRow(['丙', '合成非分批供应商', '合成主体', 'MDST-DGFK20261101004', '非分批款', 500, '2027-01-01', null, 500, '否', '未归档', 150, 350, '', '否']);
  const schedule = await f.upload('schedule', Buffer.from(await workbook.xlsx.writeBuffer()), admin);
  assert.deepEqual(schedule.draft.data.categoryCounts, { negotiated: 1, negotiated_normal: 1, normal: 2 });
  for (const [slotId, amount] of [['shipment', null], ['after_sales', { formula: '10+20' }], ['unregistered', 0]]) {
    const result = await f.upload(slotId, await syntheticForecast(amount), admin);
    assert.equal(result.activated.data.slot.recordCount, 1);
  }
  const response = await f.request('/dashboard?from=2026-11&to=2026-11', { session: admin });
  assert.equal(response.status, 200);
  assert.equal(response.data.summary.planCents, 95000);
  assert.equal(response.data.summary.ledgerRecordCount, 3);
  assert.deepEqual(response.data.summary.forecastCents, { shipment: 0, after_sales: 0, unregistered: 0 });
  const filtered = await f.request('/dashboard?category=negotiated_normal&month=2026-11', { session: admin });
  assert.equal(filtered.status, 200);
  assert.equal(filtered.data.records.length, 1);
  assert.equal(filtered.data.records[0].sourceSheet, '谈判付款');
  assert.equal(filtered.data.records[0].sourceRow, 3);
  assert.equal(filtered.data.records[0].selectedPlanCents, 15000);
  assert.equal(filtered.data.records[0].paidCents, 0);
  const exported = await f.request('/dashboard/export?from=2026-11&to=2026-11', { session: admin });
  assert.equal(exported.status, 200);
  const output = new ExcelJS.Workbook(); await output.xlsx.load(exported.bytes);
  const monthly = output.getWorksheet('月度付款汇总');
  assert.equal(valueByHeader(monthly, 3, '2026-11合计（元）'), 600);
  assert.equal(valueByHeader(monthly, 5, '2026-11合计（元）'), 150);
  assert.equal(valueByHeader(monthly, 6, '2026-11合计（元）'), 200);
  assert.equal(valueByHeader(monthly, 4, '2026-11合计（元）'), 350);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '2026-11合计（元）'), 950);
  const details = output.getWorksheet('筛选明细');
  assert.deepEqual(details.getRows(2, 3).map(row => row.getCell(1).value), ['谈判付款-谈判付款表', '正常付款-谈判付款表', '正常付款-正常对账表']);
  assert.equal(valueByHeader(details, 3, '原台账累计已付'), 0);
  await f.restart();
  const after = (await f.request('/dashboard?category=negotiated_normal&month=2026-11', { session: admin })).data;
  assert.deepEqual(after.records, filtered.data.records);
});

test('历史查看、原文件下载和恢复可追溯，跨槽位版本及重复激活被拒绝', async t => {
  const f = await appFixture(t);
  const admin = await f.login();
  const v1Bytes = await syntheticForecast(50);
  const v1 = await f.upload('shipment', v1Bytes, admin, '发货计划_V1.xlsx');
  const other = await f.upload('after_sales', await syntheticForecast(20), admin, '售后配件.xlsx');
  const v2 = await f.upload('shipment', await syntheticForecast(70), admin, '发货计划_V2.xlsx');
  const histories = await f.request('/files/shipment/versions', { session: admin });
  assert.equal(histories.status, 200);
  assert.equal(histories.data.versions.length, 2);
  assert.equal(histories.data.versions[0].id, v2.versionId);
  assert.equal(histories.data.versions[0].current, true);
  const details = await f.request(`/files/shipment/versions/${v1.versionId}`, { session: admin });
  assert.equal(details.status, 200);
  assert.equal(details.data.records[0].amountCents, 5000);
  assert.equal(details.data.version.filename, '发货计划_V1.xlsx');
  assert.equal(details.data.content, undefined);
  const downloaded = await f.request(`/files/shipment/versions/${v1.versionId}/download`, { session: admin });
  assert.equal(downloaded.status, 200);
  assert.deepEqual(downloaded.bytes, v1Bytes);
  assert.ok(downloaded.headers.get('content-disposition').includes(encodeURIComponent('发货计划_V1.xlsx')));
  for (const suffix of ['', '/download']) {
    assert.equal((await f.request(`/files/after_sales/versions/${v1.versionId}${suffix}`, { session: admin })).status, 404);
  }
  assert.equal((await f.request('/files/after_sales/restore', { method: 'POST', session: admin,
    body: { versionId: v1.versionId, baseRevision: 1 } })).status, 404);
  assert.equal((await f.activate('shipment', v2.draft, admin)).status, 409);
  const restored = await f.request('/files/shipment/restore', { method: 'POST', session: admin,
    body: { versionId: v1.versionId, baseRevision: 2 } });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.slot.currentVersionId, v1.versionId);
  assert.equal(restored.data.slot.revision, 3);
  const slots = (await f.request('/files', { session: admin })).data.slots;
  assert.equal(slots.find(slot => slot.id === 'after_sales').currentVersionId, other.versionId);
  assert.equal(slots.find(slot => slot.id === 'after_sales').revision, 1);
  assert.equal((await f.request('/files/shipment/restore', { method: 'POST', session: admin,
    body: { versionId: v2.versionId, baseRevision: 2 } })).status, 409);
  const logs = (await f.request('/logs?kind=operation', { session: admin })).data.items;
  const restore = logs.find(log => log.action === '恢复历史版本');
  assert.equal(restore.actorName, 'admin');
  assert.equal(restore.details.previousVersionId, v2.versionId);
  assert.equal(restore.details.versionId, v1.versionId);
});

test('两个用户并发上传以版本校验防止覆盖，草稿不可跨用户使用', async t => {
  const f = await appFixture(t);
  const admin = await f.login();
  const { session: worker } = await f.newUser(admin, 'uploader', ['files', 'upload']);
  await f.upload('shipment', await syntheticForecast(10), admin, '初始.xlsx');
  const adminDraft = await f.preview('shipment', await syntheticForecast(20), admin, '管理员草稿.xlsx');
  const workerDraft = await f.preview('shipment', await syntheticForecast(30), worker, '上传者草稿.xlsx');
  assert.equal(adminDraft.data.baseRevision, 1);
  assert.equal(workerDraft.data.baseRevision, 1);
  assert.equal((await f.activate('shipment', adminDraft, worker)).status, 409);
  const competing = await Promise.all([f.activate('shipment', workerDraft, worker), f.activate('shipment', adminDraft, admin)]);
  assert.equal(competing.filter(result => result.status === 200).length, 1);
  assert.ok([409, 429].includes(competing.find(result => result.status !== 200).status));
  const winner = competing.find(result => result.status === 200);
  const workerWon = competing[0].status === 200;
  const staleDraft = workerWon ? adminDraft : workerDraft;
  const staleSession = workerWon ? admin : worker;
  assert.equal((await f.activate('shipment', staleDraft, staleSession)).status, 409);
  assert.equal((await f.activate('shipment', staleDraft, staleSession, { baseRevision: 2 })).status, 409);
  const versions = (await f.request('/files/shipment/versions', { session: admin })).data.versions;
  assert.equal(versions.length, 2);
  assert.equal(versions[0].id, winner.data.version.id);
  assert.equal(versions[0].uploadedBy, workerWon ? 'uploader' : 'admin');
});

test('过期草稿、无效选表及非整数版本号不改变当前有效文件', async t => {
  const f = await appFixture(t);
  const admin = await f.login();
  const uploaded = await f.upload('shipment', await syntheticForecast(10), admin);
  const draft = await f.preview('shipment', await syntheticForecast(20), admin);
  assert.equal((await f.activate('shipment', draft, admin, { selectedSheets: [] })).status, 422);
  assert.equal((await f.activate('shipment', draft, admin, { selectedSheets: ['不存在'] })).status, 422);
  assert.equal((await f.activate('shipment', draft, admin, { baseRevision: '1' })).status, 409);
  f.db.prepare('UPDATE upload_drafts SET created_at=? WHERE token=?')
    .run(new Date(Date.now() - 7200000).toISOString(), draft.data.token);
  assert.equal((await f.activate('shipment', draft, admin)).status, 409);
  const versions = (await f.request('/files/shipment/versions', { session: admin })).data.versions;
  assert.equal(versions.length, 1);
  assert.equal(versions[0].id, uploaded.versionId);
  assert.equal(versions[0].current, true);
});

test('重启后原文件、解析快照、版本和操作记录仍存在，旧会话可按有效期使用', async t => {
  const f = await appFixture(t);
  const admin = await f.login();
  const bytes = await syntheticSchedule();
  const uploaded = await f.upload('schedule', bytes, admin, '持久化验收.xlsx');
  const before = (await f.request('/dashboard', { session: admin })).data;
  await f.restart();
  const session = await f.request('/auth/session', { session: admin });
  assert.equal(session.status, 200);
  const after = (await f.request('/dashboard', { session: admin })).data;
  assert.deepEqual(after.summary, before.summary);
  assert.deepEqual(after.records, before.records);
  assert.deepEqual(after.slots, before.slots);
  assert.deepEqual((await f.request(`/files/schedule/versions/${uploaded.versionId}/download`, { session: admin })).bytes, bytes);
  const logs = (await f.request('/logs?kind=operation', { session: admin })).data.items;
  assert.ok(logs.some(log => log.action === '上传并替换文件' && log.details.versionId === uploaded.versionId));
});

test('文件查看、下载、导出和恢复分别服务端授权，GET 越权进入安全日志', async t => {
  const f = await appFixture(t);
  const admin = await f.login();
  const uploaded = await f.upload('schedule', await syntheticSchedule(), admin);
  const { session: viewer } = await f.newUser(admin, 'viewer', ['dashboard']);
  assert.equal((await f.request('/dashboard', { session: viewer })).status, 200);
  for (const path of ['/files', '/files/schedule/versions', `/files/schedule/versions/${uploaded.versionId}`, `/files/schedule/versions/${uploaded.versionId}/download`, '/dashboard/export', '/users', '/logs?kind=login']) {
    assert.equal((await f.request(path, { session: viewer })).status, 403, path);
  }
  const { session: fileViewer } = await f.newUser(admin, 'fileviewer', ['files']);
  assert.equal((await f.request(`/files/schedule/versions/${uploaded.versionId}`, { session: fileViewer })).status, 200);
  assert.equal((await f.request(`/files/schedule/versions/${uploaded.versionId}/download`, { session: fileViewer })).status, 403);
  assert.equal((await f.preview('shipment', await syntheticForecast(20), fileViewer)).status, 403);
  assert.equal((await f.request('/files/schedule/restore', { method: 'POST', session: fileViewer,
    body: { versionId: uploaded.versionId, baseRevision: 1 } })).status, 403);
  const logs = (await f.request('/logs?kind=security', { session: admin })).data.items;
  assert.ok(logs.some(log => log.actorName === 'viewer' && log.method === 'GET' && log.status === 403));
  assert.ok(logs.some(log => log.actorName === 'fileviewer' && log.target === 'download'));
  assert.ok(logs.some(log => log.actorName === 'fileviewer' && log.target === 'restore'));
});

test('筛选导出可重新读取，时间待定中文显示，无 Table/隐藏行，已填内容都有边框', async t => {
  const f = await appFixture(t);
  const admin = await f.login();
  await f.upload('shipment', await syntheticForecast(0), admin, '有效零金额.xlsx');
  const incompleteResponse = await f.request('/dashboard/export?from=2026-11&to=2026-11', { session: admin });
  assert.equal(incompleteResponse.status, 200);
  const incomplete = new ExcelJS.Workbook();
  await incomplete.xlsx.load(incompleteResponse.bytes);
  const incompleteMonthly = incomplete.getWorksheet('月度付款汇总');
  for (const label of ['谈判付款', '谈判付款-谈判付款表', '正常付款-谈判付款表', '正常付款-资金台账表', '正常付款-配件发货预估', '正常付款-已付货未对账预估']) assert.equal(valueByHeader(incompleteMonthly, rowByLabel(incompleteMonthly, label), '2026-11合计（元）'), '未上传');
  assert.equal(valueByHeader(incompleteMonthly, rowByLabel(incompleteMonthly, '正常付款-发货计划预估'), '2026-11合计（元）'), 0);
  assert.equal(valueByHeader(incompleteMonthly, rowByLabel(incompleteMonthly, '正常付款'), '2026-11合计（元）'), 0);
  assert.match(valueByHeader(incompleteMonthly, rowByLabel(incompleteMonthly, '正常付款'), '数据状态'), /已上传部分/);
  const incompleteStats = Object.fromEntries(incomplete.getWorksheet('统计口径').getRows(2, incomplete.getWorksheet('统计口径').rowCount - 1)
    .map(row => [row.getCell(1).value, row.getCell(2).value]));
  for (const name of ['期间计划（含预估）', '期间已付', '期间未付', '已申请未付', '未申请未付']) assert.equal(incompleteStats[name], 0, name);
  assert.match(incompleteStats['父子汇总'], /正常付款展开为来源汇总/);
  await f.upload('schedule', await syntheticSchedule(), admin, '合成付款.xlsx');
  await f.upload('shipment', await syntheticForecast(30, { pending: true }), admin, '时间待定.xlsx');
  const response = await f.request('/dashboard/export?from=2026-11&to=2026-11', { session: admin });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /spreadsheetml/);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(response.bytes);
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['月度付款汇总', '时间待定付款汇总', '筛选明细', '时间待定明细',
    '金额待核对明细', '时间待定金额待核对', '付款明细', '统计口径', '待核对', '普通提示']);
  const monthly = workbook.getWorksheet('月度付款汇总');
  const pending = workbook.getWorksheet('时间待定付款汇总');
  assert.ok(!monthly.getRow(1).values.some(value => String(value).includes('时间待定')));
  assert.ok(!pending.getRow(1).values.some(value => String(value).includes('所选期间')));
  assert.equal(monthly.rowCount, 10);
  for (const label of ['谈判付款-谈判付款表', '正常付款-谈判付款表', '正常付款-资金台账表']) assert.equal(valueByHeader(pending, rowByLabel(pending, label), '时间待定合计（元）'), 0);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '正常付款-发货计划预估'), '2026-11合计（元）'), 0);
  assert.equal(valueByHeader(pending, rowByLabel(pending, '正常付款-发货计划预估'), '时间待定未付（元）'), 30);
  assert.equal(valueByHeader(pending, rowByLabel(pending, '总合计'), '时间待定合计（元）'), 30);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '正常付款-发货计划预估'), '所选期间合计（元）'), 0);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '2026-11已付（元）'), 200);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '2026-11未付（元）'), 600);
  assert.equal(valueByHeader(monthly, rowByLabel(monthly, '总合计'), '所选期间合计（元）'), 800);
  for (const label of ['正常付款-配件发货预估', '正常付款-已付货未对账预估']) {
    assert.equal(valueByHeader(monthly, rowByLabel(monthly, label), '2026-11合计（元）'), '未上传');
    assert.equal(valueByHeader(pending, rowByLabel(pending, label), '时间待定合计（元）'), '未上传');
  }
  const details = workbook.getWorksheet('筛选明细');
  assert.equal(details.rowCount, 3);
  assert.equal(workbook.getWorksheet('时间待定明细').rowCount, 2);
  assert.equal(details.getCell('E2').value, 600);
  assert.equal(details.getCell('G2').value, 250);
  assert.equal(details.getCell('M2').value, '=1+1');
  assert.equal(details.getCell('M2').formula, undefined);
  assert.equal(details.getCell('I2').value, '2026-11');
  for (const sheet of workbook.worksheets) {
    assert.equal(sheet.getTables().length, 0);
    assert.ok(sheet.autoFilter);
    assert.equal(sheet.views[0].ySplit, 1);
    for (let r = 1; r <= sheet.rowCount; r++) {
      const row = sheet.getRow(r);
      assert.notEqual(row.hidden, true);
      for (let c = 1; c <= sheet.columnCount; c++) {
        const cell = row.getCell(c);
        if (cell.value === null || cell.value === undefined) continue;
        for (const side of ['top', 'right', 'bottom', 'left']) assert.equal(cell.border?.[side]?.style, 'thin', `${sheet.name}!${cell.address} ${side}`);
      }
    }
  }
  const logsResponse = await f.request('/logs/export?kind=operation', { session: admin });
  assert.equal(logsResponse.status, 200);
  const logsBook = new ExcelJS.Workbook();
  await logsBook.xlsx.load(logsResponse.bytes);
  const logs = logsBook.getWorksheet('操作记录');
  assert.ok(logs.rowCount > 1);
  for (let row = 2; row <= logs.rowCount; row++) assert.equal(logs.getCell(`B${row}`).value, 'admin');
});
