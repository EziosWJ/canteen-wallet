const { parseDate } = require('./format');

const EMPLOYEE_SESSION_KEY = 'canteen-employee-session';
const SELF_SERVICE_RECOVERY_MS = 5 * 60 * 1000;

function readStoredSession() {
  try {
    const raw = wx.getStorageSync(EMPLOYEE_SESSION_KEY);
    if (!raw) return null;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (error) {
    return null;
  }
}

function readSession() {
  try {
    const session = readStoredSession();
    if (!session || typeof session !== 'object' || !session.access_token) return null;
    const expires = parseDate(session.expires_at);
    if (!expires || expires.getTime() <= Date.now()) {
      clearSession();
      return null;
    }
    return session;
  } catch (error) {
    clearSession();
    return null;
  }
}

function clearPaymentCache(session) {
  if (!session || session.employee_id === undefined) return;
  try {
    wx.removeStorageSync('canteen-payment-' + session.employee_id);
  } catch (error) {
    // 存储不可用时忽略。
  }
}

function saveSession(session) {
  const previous = readStoredSession();
  if (previous && previous.access_token && previous.access_token !== session.access_token) {
    clearPaymentCache(previous);
  }
  try {
    wx.setStorageSync(EMPLOYEE_SESSION_KEY, JSON.stringify(session));
  } catch (error) {
    // 存储失败只影响下次恢复，本次会话继续可用。
  }
}

function clearSession() {
  const session = readStoredSession();
  if (session) clearPaymentCache(session);
  try {
    wx.removeStorageSync(EMPLOYEE_SESSION_KEY);
  } catch (error) {
    // 存储不可用时忽略。
  }
}

function paymentCacheKey(session) {
  return 'canteen-payment-' + session.employee_id;
}

function readPaymentCache(session) {
  try {
    const raw = wx.getStorageSync(paymentCacheKey(session));
    if (!raw) return null;
    const cache = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!cache || cache.session_marker !== session.access_token.slice(-12)) return null;
    return cache;
  } catch (error) {
    return null;
  }
}

function savePaymentCache(session, cache) {
  if (!session) return;
  const encoded = JSON.stringify(Object.assign({}, cache, { session_marker: session.access_token.slice(-12) }));
  try {
    wx.setStorageSync(paymentCacheKey(session), encoded);
  } catch (error) {
    // 存储不可用时忽略。
  }
}

function selfServiceKey(session) {
  return 'canteen-self-service-' + session.employee_id;
}

function readLastSelfServiceIntent(session) {
  try {
    const raw = wx.getStorageSync(selfServiceKey(session));
    if (!raw) return null;
    const saved = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!saved || !saved.intent_id || typeof saved.at !== 'number' || Date.now() - saved.at > SELF_SERVICE_RECOVERY_MS) {
      wx.removeStorageSync(selfServiceKey(session));
      return null;
    }
    return saved.intent_id;
  } catch (error) {
    return null;
  }
}

function saveLastSelfServiceIntent(session, intentId) {
  try {
    wx.setStorageSync(selfServiceKey(session), JSON.stringify({ intent_id: intentId, at: Date.now() }));
  } catch (error) {
    // 存储不可用时忽略。
  }
}

function clearLastSelfServiceIntent(session) {
  try {
    wx.removeStorageSync(selfServiceKey(session));
  } catch (error) {
    // 存储不可用时忽略。
  }
}

module.exports = {
  EMPLOYEE_SESSION_KEY,
  readSession,
  saveSession,
  clearSession,
  readPaymentCache,
  savePaymentCache,
  clearPaymentCache,
  readLastSelfServiceIntent,
  saveLastSelfServiceIntent,
  clearLastSelfServiceIntent,
};