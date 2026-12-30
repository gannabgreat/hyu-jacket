/**
 * HANYANG VARSITY JACKET — order intake
 *
 * Receives one order per POST from https://hyu-jacket.pages.dev/
 * (the github.io and netlify.app copies of the page post here too).
 * and writes it to the bound spreadsheet. There is no doGet, and the only thing
 * that reads back is newOrders(): it needs the organiser's private key and never
 * returns emails, initials, questions or referrers. Keep the spreadsheet itself private (do NOT turn on link sharing) —
 * that is what actually keeps the entries yours only.
 *
 * Setup: Extensions > Apps Script from the sheet, paste this, Deploy > New
 * deployment > Web app, "Execute as: Me", "Who has access: Anyone".
 */

// Must match SHARED_TOKEN in the page. Not a secret (the page is public);
// it only drops bots that hit the URL without reading the page first.
var TOKEN = 'hyu-jacket-2026';

// The spreadsheet this writes to. Always opened by id: getActiveSpreadsheet()
// would return whichever sheet the script happens to be bound to.
// '2026-winter': the winter round's own spreadsheet, from 2026-12-29.
var SHEET_ID     = '17uLuRvsWovxszdrOGUNvSznyruIgf324d8BLTz1qRlM';
// '2026-2': rounds 1 and 2 of the autumn term. Only the hoody list still writes there.
var OLD_SHEET_ID = '1Pv1dVRG_HAVH3epj4tRk_AdW1c7rGU5Oz1oo5OiIH-4';
// One spreadsheet per round: findRow() matches on the browser id, so sharing a tab
// would let an earlier buyer's browser overwrite their old row.
var SHEET_NAME   = 'orders';
var PER_ID_MS    = 20 * 1000;  // same browser: one write per 20s
var FLOOD_MAX    = 20;         // everyone together: max writes per minute
var MAX_LEN      = 300;        // per field, question gets 4x

var HEADERS = ['접수시각', 'id', '이니셜', '국기코드', '국가', '사이즈',
               '이메일', '결제수단', '배송', '합계', '질문', '개인정보동의', '동의시각',
               '유입페이지', '추천인', '수정횟수'];

// What an order costs. The page shows the same numbers; keep them in step.
// Winter round (2026-12-29): one fixed jacket price. MIN and MAX stay so a range can
// come back later; when they are equal, wonRange() prints a single amount.
var BASE_PRICE = 70000;
var BASE_MIN = BASE_PRICE;
var BASE_MAX = BASE_PRICE;
var FLAG_FEE   = 5000;   // only when a flag is actually chosen
var SHIP_FEE   = 3000;   // only when they want it delivered
// The two biggest sizes take more fabric and the factory charges for it.
var SIZE_FEES  = { '4XL': 5000, '5XL': 10000 };

// Where the money goes. Sent to each applicant in the receipt mail, not on the page.
var BANK_NAME   = 'KB Kookmin Bank';
var BANK_CODE   = '004';
var BANK_SWIFT  = 'CZNBKRSE';   // for transfers sent from outside Korea
var BANK_ACCOUNT = '94160201367661';
var BANK_HOLDER = '안현서 (Ahn Hyunseo)';

// Referral discount (2026-12-29), taken off by hand when the bank details go out:
// 3,000 KRW for the person who names a referrer and 3,000 for the referrer;
// a referrer with two or more referrals gets 5,000, and nobody gets more than that.
// The referrer must have signed up this round. The amounts are not published, so the
// page and the mails only say that there is a discount.

function orderTotal(countryCode, delivery, size) {
  var flag = countryCode && countryCode !== 'NONE' ? FLAG_FEE : 0;
  var ship = delivery === 'delivery' ? SHIP_FEE : 0;
  var big  = SIZE_FEES[String(size || '').toUpperCase()] || 0;
  var extras = flag + ship + big;
  return { flag: flag, ship: ship, size: big, total: BASE_PRICE + extras,
           min: BASE_MIN + extras, max: BASE_MAX + extras };
}

function wonRange(cost) {
  if (cost.min === cost.max) return won(cost.max);
  return won(cost.min).replace(' KRW', '') + ' - ' + won(cost.max);
}

function won(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + ' KRW';
}

// The hoody is a separate interest list: email only, its own tab.
var HOODY_SHEET  = 'hoody';
var HOODY_HEADERS = ['접수시각', '이메일', '유입페이지'];

function doGet() {
  // No read path on purpose.
  return ContentService
    .createTextOutput(JSON.stringify({ ok: false, error: 'not available' }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');

    if (body.token !== TOKEN) return json({ ok: false, error: 'bad token' });
    if (body.website) return json({ ok: true });                 // honeypot: swallow silently
    if (body.list === 'visit') return countVisit(body);          // anonymous visit count
    if (body.list === 'orders-check') return newOrders(body);    // organiser's sign-up alert
    if (body.list === 'hoody') return hoodySignup(body);         // email-only waiting list
    // Consent is the legal basis for holding these entries: no consent, no row.
    if (!body.consent) return json({ ok: false, error: 'consent required' });
    var id = clean(body.id);
    if (!id) return json({ ok: false, error: 'missing id' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.email || ''))) {
      return json({ ok: false, error: 'bad email' });
    }

    var cache = CacheService.getScriptCache();
    if (cache.get('rl_' + id)) return json({ ok: false, error: 'too fast' });

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(15000)) return json({ ok: false, error: 'busy' });

    try {
      var minute = 'flood_' + Math.floor(Date.now() / 60000);
      var seen = Number(cache.get(minute) || 0);
      if (seen >= FLOOD_MAX) return json({ ok: false, error: 'rate limited' });
      cache.put(minute, String(seen + 1), 120);
      cache.put('rl_' + id, '1', Math.ceil(PER_ID_MS / 1000));

      var sheet = getSheet();
      var cost = orderTotal(clean(body.country), clean(body.delivery), clean(body.size));
      var row = [
        new Date(), id,
        clean(body.initials), clean(body.flag), clean(body.countryName), clean(body.size),
        clean(body.email), clean(body.payMethod), clean(body.delivery),
        WAITING_FOR_EIGHT ? wonRange(cost) : cost.total,
        clean(body.question, MAX_LEN * 4), clean(body.consent), clean(body.consentTs),
        clean(body.page), clean(body.referrer), 0
      ];

      var at = findRow(sheet, id);
      var updated = false;
      if (at > 0) {
        // Same browser sending again = an edit, not a new order. Keep one row per person.
        var edits = Number(sheet.getRange(at, HEADERS.length).getValue() || 0) + 1;
        row[HEADERS.length - 1] = edits;
        sheet.getRange(at, 1, 1, HEADERS.length).setValues([row]);
        updated = true;
      } else {
        sheet.appendRow(row);
        confirmToApplicant(row, cost, clean(body.lang));
      }

      return json({ ok: true, updated: updated });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return json({ ok: false, error: String(err) });
  }
}

// Email-only sign-ups for the hoody. One row per address, no consent box:
// the page asks for nothing but the address and says what it is used for.
function hoodySignup(body) {
  var email = String(body.email || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, error: 'bad email' });

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return json({ ok: false, error: 'busy' });
  try {
    var ss = SpreadsheetApp.openById(OLD_SHEET_ID);
    var sheet = ss.getSheetByName(HOODY_SHEET) || ss.insertSheet(HOODY_SHEET);
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(HOODY_HEADERS);
      sheet.getRange(1, 1, 1, HOODY_HEADERS.length).setFontWeight('bold');
      sheet.setFrozenRows(1);
    }
    var last = sheet.getLastRow();
    if (last > 1) {
      var seen = sheet.getRange(2, 2, last - 1, 1).getValues();
      for (var i = 0; i < seen.length; i++) {
        // already on the list: say yes without writing the address twice
        if (String(seen[i][0]).toLowerCase() === email.toLowerCase()) {
          return json({ ok: true, duplicate: true });
        }
      }
    }
    sheet.appendRow([new Date(), clean(email), clean(body.page)]);
    return json({ ok: true });
  } finally {
    lock.releaseLock();
  }
}

function getSheet() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var sheet = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

var VISIT_SHEET   = '유입';
var VISIT_HEADERS = ['날짜', '어디서', '방문 수'];
var VISIT_FLOOD   = 120;   // most visits counted per minute

// One row per day and source, nothing about the visitor.
function countVisit(body) {
  var from = String(body.from || 'direct').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20) || 'direct';
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return json({ ok: false, error: 'busy' });
  try {
    var cache = CacheService.getScriptCache();
    var minute = 'visit_' + Math.floor(Date.now() / 60000);
    var seen = Number(cache.get(minute) || 0);
    if (seen >= VISIT_FLOOD) return json({ ok: false, error: 'rate limited' });
    cache.put(minute, String(seen + 1), 120);

    var ss = SpreadsheetApp.openById(SHEET_ID);
    var sheet = ss.getSheetByName(VISIT_SHEET);
    if (!sheet) {
      sheet = ss.insertSheet(VISIT_SHEET, ss.getSheets().length);
      sheet.getRange('A:B').setNumberFormat('@');
      sheet.getRange(1, 1, 1, 3).setValues([VISIT_HEADERS]).setFontWeight('bold');
      sheet.setFrozenRows(1);
    }
    var day = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
    var last = sheet.getLastRow();
    var rows = last > 1 ? sheet.getRange(2, 1, last - 1, 3).getValues() : [];
    for (var i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i][0]) === day && String(rows[i][1]) === from) {
        sheet.getRange(i + 2, 3).setValue(Number(rows[i][2] || 0) + 1);
        return json({ ok: true });
      }
    }
    sheet.getRange(last + 1, 1, 1, 3).setValues([[day, from, 1]]);
    return json({ ok: true });
  } finally {
    lock.releaseLock();
  }
}

// For the organiser's Discord alert (a local script polls this every 5 minutes).
// Only the SHA-256 of the key is here; the key itself stays on the organiser's Mac.
var NOTIFY_KEY_SHA256 = '4debae1f83e40576adc21a572c71ca293363e7b281728fb416a0e03763308621';

function sha256Hex(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}

function newOrders(body) {
  if (sha256Hex(String(body.key || '')) !== NOTIFY_KEY_SHA256) return json({ ok: false, error: 'bad key' });
  var sheet = getSheet();
  var last = sheet.getLastRow();
  var rows = last > 1 ? sheet.getRange(2, 1, last - 1, HEADERS.length).getValues() : [];
  var orders = rows.filter(function (r) { return String(r[1]) !== ''; }).map(function (r) {
    var from = /^from=([a-z0-9_-]+)/.exec(String(r[13]));
    return { k: sha256Hex(String(r[1])).slice(0, 16), size: String(r[5]), country: String(r[4]),
             delivery: String(r[8]), total: String(r[9]), from: from ? from[1] : 'direct' };
  });
  return json({ ok: true, count: orders.length, orders: orders });
}

function findRow(sheet, id) {
  var last = sheet.getLastRow();
  if (last < 2) return -1;
  var ids = sheet.getRange(2, 2, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === id) return i + 2;
  }
  return -1;
}

// The only mail this script sends. No organizer copy: everything is in the
// sheet, and one mail per entry keeps the 100/day consumer quota at 100 entries.
// Same shape as the mail the first batch of applicants got, so everyone reads
// the same numbers. Chinese when the page was in Chinese, English otherwise.
var PAY_DEADLINE    = 'Friday, 18 September';
var PAY_DEADLINE_ZH = '9 月 18 日（周五）';
var PAY_DEADLINE_TW = '9 月 18 日（週五）';

function money(n) { return won(n); }

function receiptEn(row, cost, delivered) {
  var lines = [
    'Hi' + (row[2] ? ' ' + row[2] : '') + ',',
    '',
    'Thanks for joining the Hanyang varsity jacket group order - your order is recorded.',
    '',
    '  Jacket          : ' + money(BASE_PRICE) + ' (sleeve text included)',
    '  Flag patch      : +' + money(FLAG_FEE),
    '  4XL / 5XL       : +5,000 / +10,000 KRW  (they take more fabric)',
    '  Campus pick-up  : included',
    '  Delivery        : +3,000 KRW',
    '',
    'What you signed up for',
    '  Size        : ' + (row[5] || '-'),
    '  Flag        : ' + (row[4] || 'no flag'),
    '  Sleeve text : ' + (row[2] || '(none)'),
    '  Getting it  : ' + (delivered ? 'delivery to your address' : 'campus pick-up'),
    '',
    'What you pay',
    '  Jacket      : ' + money(BASE_PRICE),
    '  Size        : ' + (cost.size ? row[5] + ', +' + money(cost.size) : 'no extra charge'),
    '  Flag patch  : ' + (cost.flag ? '+' + money(cost.flag) : 'none'),
    '  Delivery    : ' + (cost.ship ? '+' + money(cost.ship) : 'campus pick-up, included'),
    '  ---------------------------------',
    '  TOTAL       : ' + money(cost.total),
    '',
    'How to pay (by ' + PAY_DEADLINE + ' please)',
    '  Bank        : ' + BANK_NAME + ' (bank code ' + BANK_CODE + ')',
    '  SWIFT/BIC   : ' + BANK_SWIFT + '  (only needed from outside Korea)',
    '  Account     : ' + BANK_ACCOUNT,
    '  Account name: ' + BANK_HOLDER,
    '  Amount      : ' + money(cost.total),
    '',
    'Please send it under your own name, or reply with the name you transferred under.',
    '',
    'Prefer cash? Write to us first so we can arrange it.',
    '',
    'Our page (the only one that is up to date): https://hyu-jacket.pages.dev',
    'Share it with friends who want to take a piece of Hanyang home with them!',
    '',
    'Any question, just reply to this mail.',
    '',
    'Hanyang Varsity Jacket group order',
    'wpalskdl03@gmail.com'
  ];
  return lines.join('\n');
}

function receiptZh(row, cost, delivered, trad) {
  var W = trad ? '韓元' : '韩元';
  function amt(n) { return money(n).replace(' KRW', ' ' + W); }
  var CN = trad ? { 'China': '中國', 'Taiwan': '台灣', 'Korea': '韓國' }
                : { 'China': '中国', 'Taiwan': '台湾', 'Korea': '韩国' };
  var flag = row[4] ? (CN[row[4]] || row[4]) : '';
  var t = trad ? {
    hi: '你好', lead: '感謝你參加漢陽大學棒球外套團購，你的訂單已登記。',
    jacket: '外套', flagRow: '國旗貼布', big: '4XL / 5XL', pickup: '校內領取', deliver: '快遞配送',
    free: '免費', flagNote: '（每塊貼布單獨製作）', fabric: '（用料更多）',
    signed: '你的申請內容', sz: '尺碼', fl: '國旗', sleeve: '袖子文字', get: '領取方式',
    getPick: '校內領取', getDeliver: '快遞配送到你的地址', noflag: '不要國旗', none: '（無）',
    pay: '你需要支付', sizeRow: '尺碼追加', noExtra: '無追加費用', nothing: '無',
    included: '校內領取，已包含', total: '合計',
    how: '付款方式（請在 ' + PAY_DEADLINE_TW + ' 前完成）',
    bank: '銀行', bankName: 'KB 國民銀行（銀行代碼 004）', swiftNote: '（僅境外匯款需要）',
    acc: '帳號', holder: '戶名', amount: '金額',
    name: '請用你本人的名字轉帳，或回信告訴我們匯款人姓名。',
    cash: '想用現金支付？請先聯絡我們安排。',
    site: '我們的網站（只有這個是最新的）：https://hyu-jacket.pages.dev',
    share: '把這個網站分享給想把漢陽帶回家的朋友吧！',
    ask: '有任何問題，直接回覆這封郵件即可。', sign: '漢陽大學棒球外套團購'
  } : {
    hi: '你好', lead: '感谢你参加汉阳大学棒球外套团购，你的订单已登记。',
    jacket: '外套', flagRow: '国旗贴布', big: '4XL / 5XL', pickup: '校内领取', deliver: '快递配送',
    free: '免费', flagNote: '（每块贴布单独制作）', fabric: '（用料更多）',
    signed: '你的申请内容', sz: '尺码', fl: '国旗', sleeve: '袖子文字', get: '领取方式',
    getPick: '校内领取', getDeliver: '快递配送到你的地址', noflag: '不要国旗', none: '（无）',
    pay: '你需要支付', sizeRow: '尺码追加', noExtra: '无追加费用', nothing: '无',
    included: '校内领取，已包含', total: '合计',
    how: '付款方式（请在 ' + PAY_DEADLINE_ZH + ' 前完成）',
    bank: '银行', bankName: 'KB 国民银行（银行代码 004）', swiftNote: '（仅境外汇款需要）',
    acc: '账号', holder: '户名', amount: '金额',
    name: '请用你本人的名字转账，或回信告诉我们汇款人姓名。',
    cash: '想用现金支付？请先联系我们安排。',
    site: '我们的网站（只有这个是最新的）：https://hyu-jacket.pages.dev',
    share: '把这个网站分享给想把汉阳带回家的朋友吧！',
    ask: '有任何问题，直接回复这封邮件即可。', sign: '汉阳大学棒球外套团购'
  };
  var lines = [
    t.hi + (row[2] ? ' ' + row[2] : '') + '，',
    '',
    t.lead,
    '',
    '  ' + t.jacket + '       : ' + amt(BASE_PRICE),
    '  ' + t.flagRow + '   : +' + amt(FLAG_FEE) + ' ' + t.flagNote,
    '  ' + t.big + '  : +5,000 / +10,000 ' + W + ' ' + t.fabric,
    '  ' + t.pickup + '   : ' + t.free,
    '  ' + t.deliver + '   : +' + amt(SHIP_FEE),
    '',
    t.signed,
    '  ' + t.sz + '      : ' + (row[5] || '-'),
    '  ' + t.fl + '      : ' + (flag || t.noflag),
    '  ' + t.sleeve + '  : ' + (row[2] || t.none),
    '  ' + t.get + '  : ' + (delivered ? t.getDeliver : t.getPick),
    '',
    t.pay,
    '  ' + t.jacket + '      : ' + amt(BASE_PRICE),
    '  ' + t.sizeRow + '  : ' + (cost.size ? row[5] + '，+' + amt(cost.size) : t.noExtra),
    '  ' + t.flagRow + '  : ' + (cost.flag ? '+' + amt(cost.flag) : t.nothing),
    '  ' + t.deliver + '  : ' + (cost.ship ? '+' + amt(cost.ship) : t.included),
    '  ---------------------------------',
    '  ' + t.total + '      : ' + amt(cost.total),
    '',
    t.how,
    '  ' + t.bank + '      : ' + t.bankName,
    '  SWIFT/BIC : ' + BANK_SWIFT + ' ' + t.swiftNote,
    '  ' + t.acc + '      : ' + BANK_ACCOUNT,
    '  ' + t.holder + '      : ' + BANK_HOLDER,
    '  ' + t.amount + '      : ' + amt(cost.total),
    '',
    t.name,
    '',
    t.cash,
    '',
    t.site,
    t.share,
    '',
    t.ask,
    '',
    t.sign,
    'wpalskdl03@gmail.com'
  ];
  return lines.join('\n');
}

/* 2026-09-18 17:00 부로 1차 주문 마감. 공장에 명단이 넘어간 뒤로는 새 신청을
   받아도 이번 차수에 넣을 수 없어서, 접수 확인 대신 마감 안내를 보낸다.
   시트에는 그대로 기록된다 — 2차를 열 때 이 사람들에게 먼저 연락하려는 것이다.
   2차를 열면 이 값을 false 로 되돌리면 원래 접수 메일이 다시 나간다. */
var ORDERS_CLOSED = false;

/* Round 2 (2026-11-05): the order only goes ahead once 8 people have signed up,
   and nobody pays before that. Sign-ups get a "you're on the list" mail with the
   price range instead of the receipt with bank details. When 8 are in and the
   final price is set, turn this off (and set BASE_PRICE) to go back to receipts. */
var WAITING_FOR_EIGHT = true;

function waitingBody_(row, cost, delivered, zh) {
  var size  = cost.size ? row[5] + ' (+' + won(cost.size) + ')' : (row[5] || '-');
  if (zh) {
    return [
      '你好' + (row[2] ? ' ' + row[2] : '') + '，',
      '',
      '感谢报名汉阳大学棒球外套冬季团购，你的申请已经登记。',
      '',
      '这次团购满 8 人才会开团。现在不需要付款。',
      '人数满 8 人后，我们会把汇款账户发邮件给你。满 8 人之后也会继续接受报名。',
      '',
      '你的选择',
      '  尺码     : ' + size,
      '  国旗     : ' + (row[4] || '不要国旗') + (cost.flag ? ' (+' + won(cost.flag) + ')' : ''),
      '  袖子文字 : ' + (row[2] || '(无)'),
      '  领取方式 : ' + (delivered ? '寄到你的地址 (+' + won(cost.ship) + ')' : '校内领取（免费）'),
      '',
      '  外套价格 : ' + won(BASE_PRICE) + '（含袖子文字）',
      '  合计     : ' + wonRange(cost),
      row[14] ? '  推荐人   : ' + row[14] + '（确认后，优惠会在发送汇款账户时扣除）' : null,
      '',
      '向工厂下单后，制作大约需要 4 周。',
      '',
      '人越快凑齐，越早拿到外套。欢迎把网站分享给想要的朋友：',
      'https://hyu-jacket.pages.dev',
      '',
      '有任何问题直接回复这封邮件。',
      '',
      '- 汉阳大学棒球外套团购',
      'wpalskdl03@gmail.com'
    ].filter(function (l) { return l !== null; }).join('\n');
  }
  return [
    'Hi' + (row[2] ? ' ' + row[2] : '') + ',',
    '',
    'Thanks for joining the winter round of the Hanyang varsity jacket group order - you are on the list.',
    '',
    'This round goes ahead once 8 people have signed up. There is nothing to pay now.',
    'When 8 people have joined, we email you the bank details. We keep taking sign-ups after that too.',
    '',
    'What you signed up for',
    '  Size        : ' + size,
    '  Flag        : ' + (row[4] || 'no flag') + (cost.flag ? ' (+' + won(cost.flag) + ')' : ''),
    '  Sleeve text : ' + (row[2] || '(none)'),
    '  Getting it  : ' + (delivered ? 'delivery to your address (+' + won(cost.ship) + ')' : 'campus pick-up, free'),
    '',
    '  Jacket      : ' + won(BASE_PRICE) + ' (sleeve text included)',
    '  Your total  : ' + wonRange(cost),
    row[14] ? '  Referrer    : ' + row[14] + ' (once checked, the discount comes off when we send the bank details)' : null,
    '',
    'Production takes about 4 weeks from the factory order.',
    '',
    'The sooner we reach 8, the sooner you wear it - share the page with friends who want one:',
    'https://hyu-jacket.pages.dev',
    '',
    'Any question, just reply to this mail.',
    '',
    'Hanyang Varsity Jacket group order',
    'wpalskdl03@gmail.com'
  ].filter(function (l) { return l !== null; }).join('\n');
}

function closedBody_(zh) {
  if (zh) {
    return [
      '你好，',
      '',
      '感谢你的申请。本次团购报名已截止。',
      '',
      '你不需要支付任何费用，我们也不会向你收款。',
      '',
      '下次开放时我们会给你发邮件。你的申请我们已经留着了。',
      '',
      '我们的网站：https://hyu-jacket.pages.dev',
      '',
      '- 汉阳大学棒球外套团购'
    ].join('\n');
  }
  return [
    'Hi,',
    '',
    'Thank you for signing up. Sign-ups for this round are closed.',
    '',
    'Nothing is owed and nothing will be charged.',
    '',
    'We will email you when the next round opens. Your entry is kept on the list.',
    '',
    'Our website: https://hyu-jacket.pages.dev',
    '',
    '- Hanyang varsity jacket group order'
  ].join('\n');
}

function confirmToApplicant(row, cost, lang) {
  var to = String(row[6] || '');
  if (!to) return;
  var code = String(lang || '').toLowerCase();
  if (ORDERS_CLOSED) {
    var zh = code.indexOf('zh') === 0;
    try {
      MailApp.sendEmail({
        to: to,
        subject: zh ? '汉阳大学棒球外套团购 - 本次团购已截止' : 'Hanyang varsity jacket - orders are now closed',
        body: closedBody_(zh),
        name: 'Hanyang Varsity Jacket'
      });
    } catch (err) {
      // Mail quota is not a reason to lose the row.
    }
    return;
  }
  var delivered = row[8] === 'delivery';
  var subject, body;
  if (WAITING_FOR_EIGHT) {
    var wzh = code.indexOf('zh') === 0;
    try {
      MailApp.sendEmail({
        to: to,
        subject: wzh ? '汉阳大学棒球外套冬季团购 - 已登记，满 8 人开团'
                     : 'Hanyang varsity jacket winter round - you are on the list',
        body: waitingBody_(row, cost, delivered, wzh),
        name: 'Hanyang Varsity Jacket'
      });
    } catch (err) {
      // Mail quota is not a reason to lose the row.
    }
    return;
  }
  if (code === 'zh-tw' || code === 'zh-hant') {
    subject = '漢陽大學棒球外套團購 - 訂單已登記，這是你的金額';
    body = receiptZh(row, cost, delivered, true);
  } else if (code.indexOf('zh') === 0) {
    subject = '汉阳大学棒球外套团购 - 订单已登记，这是你的金额';
    body = receiptZh(row, cost, delivered, false);
  } else {
    subject = 'Hanyang varsity jacket - your order and how to pay';
    body = receiptEn(row, cost, delivered);
  }
  try {
    MailApp.sendEmail({ to: to, subject: subject, body: body, name: 'Hanyang Varsity Jacket' });
  } catch (err) {
    // Mail quota is not a reason to lose the row.
  }
}

function clean(v, max) {
  return String(v == null ? '' : v).slice(0, max || MAX_LEN);
}

function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o))
    .setMimeType(ContentService.MimeType.JSON);
}
