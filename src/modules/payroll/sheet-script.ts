/** Apps Script the owner pastes into a new Google Apps Script project (script.google.com) and deploys as a web app; the app posts the closed month to it. */
export function payrollSheetScriptCode(secret: string): string {
  return `const SECRET = '${secret}';
const BAD = '[]*?:/' + String.fromCharCode(92);
const POS = { pt_fulltime: 'PT full-time', pt_parttime: 'PT part-time', marketing: 'Marketing', sale: 'Sale', other: 'Khác' };

function doPost(e) {
  try {
    const b = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (b.key !== SECRET) return out({ ok: false, error: 'key' });
    if (b.action !== 'create_payroll_sheets') return out({ ok: false, error: 'action' });
    const folder = b.folder_id ? DriveApp.getFolderById(b.folder_id) : DriveApp.getRootFolder();
    const r = build(folder, b.month, b.staff || []);
    return out({ ok: true, url: r.url, tabs: r.tabs });
  } catch (err) {
    return out({ ok: false, error: String(err) });
  }
}

function out(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function ym(m) {
  return m.slice(5, 7) + '/' + m.slice(0, 4);
}

function dmy(d) {
  return d.slice(8, 10) + '/' + d.slice(5, 7) + '/' + d.slice(0, 4);
}

function build(folder, month, staff) {
  const name = 'Lương tháng ' + ym(month).replace('/', '-');
  const found = folder.getFilesByName(name);
  let ss;
  if (found.hasNext()) {
    ss = SpreadsheetApp.open(found.next());
  } else {
    ss = SpreadsheetApp.create(name);
    const f = DriveApp.getFileById(ss.getId());
    folder.addFile(f);
    DriveApp.getRootFolder().removeFile(f);
  }
  const old = ss.getSheets();
  const first = old[0];
  first.clear();
  first.setName('Tổng hợp');
  for (let i = 1; i < old.length; i++) ss.deleteSheet(old[i]);
  summary(first, month, staff);
  const tabs = [];
  const used = { 'Tổng hợp': true };
  staff.forEach(function (s) {
    try {
      let tab = String(s.name);
      BAD.split('').forEach(function (c) { tab = tab.split(c).join(' '); });
      tab = tab.slice(0, 90);
      let n = 2;
      while (used[tab]) tab = String(s.name).slice(0, 85) + ' ' + n++;
      used[tab] = true;
      const sh = ss.insertSheet(tab);
      fill(sh, s);
      tabs.push({ user_id: s.user_id, gid: sh.getSheetId() });
    } catch (err) {
      tabs.push({ user_id: s.user_id, error: String(err) });
    }
  });
  SpreadsheetApp.flush();
  return { url: ss.getUrl(), tabs: tabs };
}

function summary(sh, month, staff) {
  const head = ['Nhân viên', 'Chức vụ', 'Lương cơ bản', 'HH hội viên', 'HH marketing', 'HH gói PT (nhận liền)', 'Lương buổi PT', 'Số buổi PT', 'Tiền lớp nhóm', 'Tổng thu nhập', 'Bảo hiểm', 'Thuế', 'Phạt', 'Điều chỉnh', 'Thực lĩnh'];
  const rows = [['BẢNG LƯƠNG THÁNG ' + ym(month)].concat(head.slice(1).map(function () { return ''; })), head];
  const tot = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  staff.forEach(function (s) {
    const r = s.summary;
    const v = [r.base_salary, r.member_commission, r.marketing_commission, r.pt_immediate, r.pt_session_pay, r.pt_sessions_taught, r.group_pay, r.gross, r.insurance, r.tax, r.penalty, r.adjustment, r.net];
    v.forEach(function (x, i) { tot[i] += x; });
    rows.push([s.name, POS[r.position] || r.position].concat(v));
  });
  rows.push(['Tổng', ''].concat(tot));
  sh.getRange(1, 1, rows.length, head.length).setValues(rows);
  sh.getRange(1, 1, 1, head.length).setFontWeight('bold');
  sh.getRange(2, 1, 1, head.length).setFontWeight('bold');
  sh.getRange(rows.length, 1, 1, head.length).setFontWeight('bold');
  sh.getRange(3, 3, rows.length - 2, head.length - 2).setNumberFormat('#,##0');
  sh.setColumnWidths(1, 2, 160);
  sh.setColumnWidths(3, head.length - 2, 120);
}

function fill(sh, s) {
  const r = s.summary;
  const rows = [];
  const bold = [];
  const money = [];
  function add(vals, opt) {
    rows.push(vals);
    const n = rows.length;
    if (opt && opt.bold) bold.push(n);
    if (opt && opt.money) money.push([n, opt.money]);
  }
  add(['BẢNG LƯƠNG THÁNG ' + ym(s.month) + ' - ' + s.name, '', '', '', '', ''], { bold: true });
  add(['Chức vụ', POS[r.position] || r.position, '', '', '', '']);
  add(['', '', '', '', '', '']);
  add(['TỔNG HỢP', '', '', '', '', ''], { bold: true });
  const sum = [
    ['Lương cơ bản', r.base_salary],
    ['Doanh số hội viên (thực thu)', r.member_sales],
    ['Hoa hồng hội viên', r.member_commission],
    ['Hoa hồng marketing', r.marketing_commission],
    ['Doanh số PT (thực thu)', r.pt_sales],
    ['Tỉ lệ hoa hồng PT (%)', r.pt_rate],
    ['Hoa hồng PT 40% ngay', r.pt_immediate],
    ['Lương buổi PT 60%', r.pt_session_pay],
    ['Phần bù HH dạy', r.pt_session_makeup || 0],
    ['Số buổi PT đã dạy', r.pt_sessions_taught],
    ['Số lớp nhóm đã dạy', r.group_classes],
    ['Tiền lớp nhóm', r.group_pay],
    ['Tổng thu nhập', r.gross],
    ['Bảo hiểm', r.insurance],
    ['Thuế', r.tax],
    ['Phạt', r.penalty],
    ['Điều chỉnh', r.adjustment],
    ['THỰC LĨNH', r.net],
  ];
  sum.forEach(function (x, i) {
    const isCount = x[0].indexOf('Số ') === 0 || x[0].indexOf('Tỉ lệ') === 0;
    add([x[0], x[1], '', '', '', ''], { bold: i === sum.length - 1, money: isCount ? '' : '#,##0' });
  });
  if (r.note) add(['Ghi chú', r.note, '', '', '', '']);
  add(['', '', '', '', '', '']);

  add(['DOANH SỐ / THỰC THU HƯỞNG HOA HỒNG', '', '', '', '', ''], { bold: true });
  add(['Ngày', 'Loại', 'Mã HĐ', 'Khách', 'Gói', 'Số tiền'], { bold: true });
  let total = 0;
  (s.sales || []).forEach(function (l) {
    total += l.amount;
    add([dmy(l.date), l.kind === 'pt' ? 'PT' : 'Hội viên', l.contract_code, l.member_name, l.package_name, l.amount], { money: '#,##0' });
  });
  if (!(s.sales || []).length) add(['Không có', '', '', '', '', '']);
  add(['Tổng', '', '', '', '', total], { bold: true, money: '#,##0' });
  if (s.gym_member_total !== null && s.gym_member_total !== undefined) {
    add(['Tổng thực thu hội viên toàn hệ thống (cơ sở tính hoa hồng marketing)', '', '', '', '', s.gym_member_total], { bold: true, money: '#,##0' });
  }

  if (r.position === 'pt_fulltime' || r.position === 'pt_parttime') {
    add(['', '', '', '', '', '']);
    add(['BUỔI PT 1-1 / 1:2 ĐÃ DẠY TRONG THÁNG', '', '', '', '', ''], { bold: true });
    add(['Khách', 'Gói', 'Mã HĐ', 'Số buổi đã tập trong tháng', 'Đơn giá / buổi', 'Thành tiền'], { bold: true });
    let sessions = 0;
    let pay = 0;
    (s.sessions || []).forEach(function (l) {
      sessions += l.sessions;
      pay += l.amount;
      add([l.member_name, l.package_name + ' (' + l.package_kind + ')', l.contract_code, l.sessions, l.unit_price, l.amount], { money: '#,##0' });
    });
    if (!(s.sessions || []).length) add(['Không có', '', '', '', '', '']);
    add(['Tổng', '', '', sessions, '', pay], { bold: true, money: '#,##0' });
  }

  sh.getRange(1, 1, rows.length, 6).setValues(rows);
  bold.forEach(function (n) { sh.getRange(n, 1, 1, 6).setFontWeight('bold'); });
  money.forEach(function (m) {
    if (m[1]) sh.getRange(m[0], 2, 1, 5).setNumberFormat(m[1]);
  });
  sh.setColumnWidths(1, 1, 260);
  sh.setColumnWidths(2, 5, 150);
  sh.getRange(1, 1, rows.length, 6).setHorizontalAlignment('left');
}
`;
}
