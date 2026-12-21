// iOS JSCore 对小数秒超过 3 位的 ISO 时间可能返回 Invalid Date。
// 统一先截断到毫秒，再交给 Date 解析。
function parseDate(value) {
  if (!value) return null;
  const text = typeof value === 'string' ? value : String(value);
  const date = new Date(text.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(date.getTime()) ? null : date;
}

function pad(value) {
  return value < 10 ? '0' + value : String(value);
}

function dateTime(value) {
  const date = parseDate(value);
  if (!date) return '—';
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
}

/** H5 员工页使用 zh-CN 的「年/月/日 时:分」格式。 */
function dateTimeMinute(value) {
  const date = parseDate(value);
  if (!date) return '—';
  return date.getFullYear() + '/' + pad(date.getMonth() + 1) + '/' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function timeOfDay(value) {
  const date = parseDate(value);
  if (!date) return '';
  return pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function money(cents) {
  if (typeof cents !== 'number' || !isFinite(cents)) return '—';
  return '¥' + (cents / 100).toFixed(2);
}

function yuan(cents) {
  const value = typeof cents === 'number' && isFinite(cents) ? cents : 0;
  return '¥' + (value / 100).toFixed(2);
}

function text(value) {
  if (value === undefined || value === null || value === '') return '';
  return String(value);
}

module.exports = { parseDate, dateTime, dateTimeMinute, timeOfDay, money, yuan, text };