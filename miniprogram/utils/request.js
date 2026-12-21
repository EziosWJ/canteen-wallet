const { h5Origin } = require('../config');

function normalizeError(status, body) {
  const data = body && typeof body === 'object' ? body : {};
  return {
    status,
    code: typeof data.code === 'string' ? data.code : '',
    message: typeof data.message === 'string' ? data.message : '',
    refreshAfter: typeof data.refresh_after === 'string' ? data.refresh_after : '',
    presentationId: typeof data.presentation_id === 'string' ? data.presentation_id : '',
  };
}

/**
 * 调用 {h5Origin} 下的同源接口。
 * 成功时 resolve 响应 JSON（204 时 resolve undefined）；HTTP 非 2xx 时 reject {status, code, message}；
 * 网络失败或超时 reject {status: 0, code: 'NETWORK'}。
 */
function request(options) {
  const { path, method = 'GET', data, token, timeout = 15000 } = options;
  return new Promise((resolve, reject) => {
    const header = { Accept: 'application/json' };
    if (data !== undefined) header['Content-Type'] = 'application/json';
    if (token) header.Authorization = 'Bearer ' + token;
    wx.request({
      url: h5Origin + path,
      method,
      data,
      header,
      timeout,
      dataType: 'json',
      success(res) {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.statusCode === 204 ? undefined : res.data);
          return;
        }
        reject(normalizeError(res.statusCode, res.data));
      },
      fail() {
        reject({ status: 0, code: 'NETWORK', message: '网络连接失败或请求超时，请重试。', refreshAfter: '', presentationId: '' });
      },
    });
  });
}

function unauthorized(error) {
  return !!error && (error.status === 401 || error.code === 'UNAUTHORIZED');
}

module.exports = { request, unauthorized };