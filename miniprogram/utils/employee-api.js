const { request } = require('./request');

function requestJson(path, options, session) {
  const opts = options || {};
  return request({
    path,
    method: opts.method || 'GET',
    data: opts.data,
    token: session ? session.access_token : undefined,
  });
}

function jsonOptions(method, body) {
  const opts = { method };
  if (body !== undefined) opts.data = body;
  return opts;
}

const employeeApi = {
  login(phone, password) {
    return requestJson('/api/auth/login', jsonOptions('POST', { phone, password }), null);
  },
  logout(session) {
    return requestJson('/api/auth/logout', jsonOptions('POST'), session);
  },
  me(session) {
    return requestJson('/api/me', {}, session);
  },
  account(session) {
    return requestJson('/api/me/account', {}, session);
  },
  changePassword(session, oldPassword, newPassword) {
    return requestJson('/api/me/change-password', jsonOptions('POST', {
      old_password: oldPassword,
      new_password: newPassword,
    }), session);
  },
  paymentToken(session, presentationId) {
    const body = presentationId ? { presentation_id: presentationId } : undefined;
    return requestJson('/api/me/payment-token', jsonOptions('POST', body), session);
  },
  paymentPresentation(session, presentationId) {
    const query = presentationId ? '?id=' + encodeURIComponent(presentationId) : '';
    return requestJson('/api/me/payment-presentation' + query, {}, session);
  },
  decidePending(session, pendingId, decision) {
    return requestJson('/api/me/pending-consumptions/' + encodeURIComponent(pendingId) + '/' + decision,
      jsonOptions('POST'), session);
  },
  transactions(session, cursor) {
    const query = cursor ? '?cursor=' + encodeURIComponent(cursor) : '';
    return requestJson('/api/me/transactions' + query, {}, session);
  },
  mealPeriods(session) {
    return requestJson('/api/me/meal-periods', {}, session);
  },
  openSelfService(session) {
    return requestJson('/api/me/self-service', jsonOptions('POST'), session);
  },
  confirmSelfService(session, intentId) {
    return requestJson('/api/me/self-service/' + encodeURIComponent(intentId) + '/confirm', jsonOptions('POST'), session);
  },
  selfServiceResult(session, intentId) {
    return requestJson('/api/me/self-service/' + encodeURIComponent(intentId) + '/result', {}, session);
  },
  consumptionModes() {
    return requestJson('/api/consumption-modes', {}, null);
  },
};

module.exports = { employeeApi };