const fs = require('fs');
const assert = require('assert');
const vm = require('vm');
const path = require('path');
const root = path.resolve(__dirname, '..') + path.sep;

const cg = fs.readFileSync(root + 'Code.gs', 'utf8');
assert(cg.includes('ScriptApp.WeekDay.SATURDAY'), 'Missing SATURDAY trigger');
assert(cg.includes('.atHour(18)'), 'Missing atHour(18)');
assert(cg.includes('.nearMinute(0)'), 'Missing nearMinute(0)');
assert(cg.includes('.inTimezone("Asia/Kolkata")'), 'Missing Asia/Kolkata timezone');
assert(cg.includes('function installDefaultSaturdayBackupTrigger()'), 'Missing installDefaultSaturdayBackupTrigger');
assert(cg.includes('function fetchSupabaseBackupSnapshot()'), 'Missing fetchSupabaseBackupSnapshot');
assert(cg.includes('function buildTempExcelBlobFromData('), 'Missing buildTempExcelBlobFromData');
assert(cg.includes('BACKUP_TARGET_EMAIL'), 'Missing BACKUP_TARGET_EMAIL');
assert(!/SUNDAY/i.test(cg), 'SUNDAY still referenced in Code.gs');

// Test trigger scheduling in mocked GAS sandbox
const createdTriggers = [];
let deletedCount = 0;
const sandbox = {
  ScriptApp: {
    WeekDay: { SATURDAY: 'SATURDAY' },
    getProjectTriggers: () => [
      { getHandlerFunction: () => 'triggerWeeklyStoreBackup' },
      { getHandlerFunction: () => 'otherTrigger' }
    ],
    deleteTrigger: () => { deletedCount++; },
    newTrigger: (fn) => {
      const t = { fn };
      const chain = {
        timeBased: () => chain,
        onWeekDay: (d) => { t.day = d; return chain; },
        onMonthDay: (d) => { t.monthDay = d; return chain; },
        atHour: (h) => { t.hour = h; return chain; },
        nearMinute: (m) => { t.min = m; return chain; },
        inTimezone: (tz) => { t.tz = tz; return chain; },
        create: () => { createdTriggers.push(t); return t; }
      };
      return chain;
    }
  },
  Logger: { log: () => {} }
};
vm.runInNewContext(cg, sandbox);
sandbox.installDefaultSaturdayBackupTrigger();
assert.strictEqual(deletedCount, 1, 'Should delete old weekly trigger only');
assert.strictEqual(createdTriggers.length, 1);
assert.deepStrictEqual(createdTriggers[0], {
  fn: 'triggerWeeklyStoreBackup',
  day: 'SATURDAY',
  hour: 18,
  min: 0,
  tz: 'Asia/Kolkata'
});
console.log('PASS: Code.gs default trigger installs Saturday 18:00 Asia/Kolkata');

const html = fs.readFileSync(root + 'index.html', 'utf8');
assert(html.includes('rel="preconnect" href="https://ynlkftlvksptaxtpmhkg.supabase.co"'));
assert(html.includes('<option value="weekly" selected>Weekly Default (Every Saturday 6:00 PM IST)</option>'));
assert(!html.includes('Sundays 8 PM') && !html.includes('Every Sunday 8:00 PM'));
console.log('PASS: index.html preconnect & Saturday 6:00 PM IST default option');

const iv5 = fs.readFileSync(root + 'index_v5.js', 'utf8');
assert(iv5.includes("istWeekday === 'Sat' && istHour >= 18"));
assert(iv5.includes("timeZone: 'Asia/Kolkata'"));
assert(iv5.includes('triggerDatabaseSync(true);'));
assert(!iv5.includes('pullSupabaseCloudData'));
const backupFn = iv5.slice(iv5.indexOf('window.sendDataBackupToEmail ='), iv5.indexOf('window.saveBackupScheduleSettings ='));
assert(!backupFn.includes("no-cors"), 'sendDataBackupToEmail must not silently mask failures with no-cors');
const schedFn = iv5.slice(iv5.indexOf('window.saveBackupScheduleSettings ='), iv5.indexOf('window.importDataBackupJSON ='));
assert(!schedFn.includes("no-cors"), 'saveBackupScheduleSettings must not silently mask failures with no-cors');
console.log('PASS: index_v5.js Saturday watcher, real CORS feedback, and Supabase sync trigger');

const sb = fs.readFileSync(root + 'supabase-adapter.js', 'utf8');
assert(sb.includes('async fetchAllData('));
assert(sb.includes('dedupeRead('));
assert(sb.includes('runBatchesInParallel('));
assert(sb.includes('partiesListCache'));
assert(sb.includes('authCheckCache'));
assert(!/\.upsert\([\s\S]{0,200}\)\.catch\(/.test(sb), 'Do not call .catch directly on PostgrestBuilder');
console.log('PASS: supabase-adapter.js speed optimizations');

console.log('ALL SATURDAY BACKUP & SPEED CHECKS PASSED');
