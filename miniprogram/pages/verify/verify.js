const { request, unauthorized } = require('../../utils/request');
const { parseDate, dateTime, money, text } = require('../../utils/format');

const STORAGE_KEY = 'canteen-admin-session';
// 就餐码由服务端签发：pmt_ 前缀加 43 位 URL 安全的随机字符。
const TOKEN_PATTERN = /^pmt_[A-Za-z0-9_-]{43}$/;
const POLL_INTERVAL = 2000;
// 待确认结果使用服务端长轮询（?wait=秒）：员工确认/取消/到期时立即返回。
const PENDING_WAIT_SECONDS = 20;

function readSession() {
  try {
    const stored = wx.getStorageSync(STORAGE_KEY);
    if (!stored || typeof stored !== 'object') return null;
    if (typeof stored.access_token !== 'string' || !stored.access_token) return null;
    const expires = parseDate(stored.expires_at);
    if (!expires || expires.getTime() <= Date.now()) return null;
    return stored;
  } catch (error) {
    return null;
  }
}

function clearStoredSession() {
  try {
    wx.removeStorageSync(STORAGE_KEY);
  } catch (error) {
    // 存储不可用时忽略；内存中的会话仍会被清除。
  }
}

function secondsText(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return (minutes < 10 ? '0' + minutes : String(minutes)) + ':' +
    (seconds < 10 ? '0' + seconds : String(seconds));
}

function loginErrorMessage(error) {
  if (!error) return '登录失败，请稍后重试。';
  if (error.status === 0) return '网络连接失败，请检查网络后重试。';
  if (error.status === 401) return '管理员账号、密码或动态验证码不正确。';
  if (error.status === 503) return '服务暂时不可用，请稍后重试。';
  if (error.message) return error.message;
  return error.code ? '登录失败：' + error.code + '。' : '登录失败，请稍后重试。';
}

function scanErrorMessage(error) {
  if (!error) return '核销请求失败，请重新扫码。';
  if (error.status === 0) return '网络连接失败或请求超时，请检查网络后重试。';
  if (error.status === 503) return '核销服务暂时不可用，请稍后重试。';
  if (error.message) return error.message;
  return error.code ? '核销请求失败：' + error.code + '。' : '核销请求失败，请重新扫码。';
}

function pollErrorMessage(error) {
  if (!error) return '暂时无法查询确认结果，请重试。';
  if (error.status === 0) return '网络连接失败，确认结果尚未返回，请重试查询。';
  if (error.status === 404) return '未找到本次待确认请求，请重新扫码。';
  if (error.status === 503) return '核销服务暂时不可用，确认结果尚未返回，请重试查询。';
  if (error.message) return error.message;
  return error.code ? '暂时无法查询确认结果：' + error.code + '。' : '暂时无法查询确认结果，请重试。';
}

function emptyVerification() {
  return {
    scanState: 'idle',
    pendingId: '',
    employeeName: '',
    mealText: '',
    amountText: '',
    timeText: '',
    consumptionNo: '',
    failureText: '',
    failureCode: '',
    replayNote: '',
    countdownText: '',
    pendingExpired: false,
    pollError: '',
    requestError: '',
  };
}

Page({
  data: Object.assign({
    view: 'login',
    username: '',
    password: '',
    secondFactorCode: '',
    submitting: false,
    loginError: '',
    adminName: '',
  }, emptyVerification()),

  onLoad() {
    this.visible = false;
    this.pollBusy = false;
    this.scanBusy = false;
    this.loginBusy = false;
    this.pollTimer = null;
    this.countdownTimer = null;
    this.pendingDeadline = null;

    const session = readSession();
    if (!session) {
      // 清掉过期或损坏的本地会话，登录视图为默认状态。
      clearStoredSession();
      return;
    }
    this.session = session;
    this.setData({
      view: 'verify',
      adminName: session.username || '',
      username: session.username || '',
    });
  },

  onShow() {
    this.visible = true;
    if (this.data.view !== 'verify' || this.data.scanState !== 'pending' || !this.data.pendingId) return;
    this.startCountdown();
    if (!this.data.pollError) this.startPolling();
  },

  onHide() {
    this.visible = false;
    this.stopTimers();
  },

  onUnload() {
    this.visible = false;
    this.stopTimers();
  },

  onInput(event) {
    const field = event.currentTarget.dataset.field;
    if (!field) return;
    const patch = { loginError: '' };
    patch[field] = event.detail.value;
    this.setData(patch);
  },

  onLogin() {
    if (this.loginBusy || this.data.submitting) return;
    const username = (this.data.username || '').trim();
    const password = this.data.password || '';
    const secondFactorCode = (this.data.secondFactorCode || '').trim();
    if (!username || !password) {
      this.setData({ loginError: '请输入管理员账号和密码。' });
      return;
    }

    const payload = { username, password };
    if (secondFactorCode) payload.second_factor_code = secondFactorCode;

    this.loginBusy = true;
    this.setData({ submitting: true, loginError: '' });
    request({ path: '/api/admin/login', method: 'POST', data: payload }).then(
      body => {
        this.loginBusy = false;
        const accessToken = body && typeof body.access_token === 'string' ? body.access_token : '';
        const expiresAt = body && body.expires_at;
        const administrator = body && body.administrator;
        const expires = parseDate(expiresAt);
        if (!accessToken || !expires || expires.getTime() <= Date.now()) {
          this.setData({ submitting: false, loginError: '登录响应无效，请稍后重试。' });
          return;
        }

        const session = {
          access_token: accessToken,
          expires_at: expiresAt,
          username: (administrator && administrator.username) || username,
        };
        try {
          wx.setStorageSync(STORAGE_KEY, session);
        } catch (error) {
          // 存储失败只影响下次启动恢复，本次仍可继续使用登录会话。
        }
        this.session = session;
        this.pendingDeadline = null;
        this.setData(Object.assign({
          view: 'verify',
          adminName: session.username,
          username: session.username,
          password: '',
          secondFactorCode: '',
          submitting: false,
          loginError: '',
        }, emptyVerification()));
      },
      error => {
        this.loginBusy = false;
        this.setData({ submitting: false, loginError: loginErrorMessage(error) });
      },
    );
  },

  onLogout() {
    const session = this.session;
    this.stopTimers();
    clearStoredSession();
    this.session = null;
    this.pollBusy = false;
    this.pendingDeadline = null;
    if (session) {
      // 尽力注销服务端会话；离线或失败不影响本地退出。
      request({ path: '/api/admin/logout', method: 'POST', token: session.access_token }).catch(() => {});
    }
    this.setData(Object.assign({
      view: 'login',
      adminName: '',
      password: '',
      secondFactorCode: '',
      submitting: false,
      loginError: '',
    }, emptyVerification()));
  },

  handleUnauthorized() {
    this.stopTimers();
    clearStoredSession();
    this.session = null;
    this.pollBusy = false;
    this.pendingDeadline = null;
    this.setData(Object.assign({
      view: 'login',
      adminName: '',
      password: '',
      secondFactorCode: '',
      submitting: false,
      loginError: '登录已过期，请重新登录',
    }, emptyVerification()));
  },

  onScan() {
    if (this.data.view !== 'verify') return;
    if (this.scanBusy || this.data.scanState === 'submitting') return;
    if (!this.session) {
      this.handleUnauthorized();
      return;
    }

    this.scanBusy = true;
    wx.scanCode({
      onlyFromCamera: false,
      scanType: ['qrCode'],
      success: res => {
        const token = typeof res.result === 'string' ? res.result.trim() : '';
        if (!TOKEN_PATTERN.test(token)) {
          wx.showToast({ title: '请扫描员工的就餐码', icon: 'none' });
          return;
        }
        this.submitScan(token);
      },
      fail: err => {
        const message = err && err.errMsg ? err.errMsg : '';
        if (message.indexOf('cancel') !== -1) return;
        wx.showToast({ title: '扫码未完成，请重试', icon: 'none' });
      },
      complete: () => {
        this.scanBusy = false;
      },
    });
  },

  submitScan(token) {
    this.stopTimers();
    this.pendingDeadline = null;
    this.pollBusy = false;
    this.setData(Object.assign(emptyVerification(), { scanState: 'submitting' }));
    request({
      path: '/api/admin/mobile-verify/scan',
      method: 'POST',
      token: this.session.access_token,
      data: { token },
    }).then(
      result => this.handleResult(result, false),
      error => this.handleScanError(error),
    );
  },

  handleScanError(error) {
    if (unauthorized(error)) {
      this.handleUnauthorized();
      return;
    }
    this.stopTimers();
    this.pendingDeadline = null;
    this.setData(Object.assign(emptyVerification(), {
      scanState: 'error',
      requestError: scanErrorMessage(error),
    }));
  },

  handleResult(result, fromPoll) {
    if (!result || typeof result !== 'object' ||
      ['SUCCESS', 'PENDING', 'FAILED'].indexOf(result.status) === -1) {
      this.stopTimers();
      this.setData(Object.assign(emptyVerification(), {
        scanState: 'error',
        requestError: '核销结果无法识别，请重新扫码。',
      }));
      return;
    }

    const replayNote = result.replayed || result.duplicate_trigger
      ? '显示的是这张就餐码的原结果' : '';
    const common = {
      employeeName: text(result.employee_name) || '—',
      mealText: text(result.meal_name) || text(result.meal_code) || '—',
      amountText: money(result.amount_cents),
      timeText: dateTime(result.occurred_at),
      consumptionNo: text(result.consumption_no) || text(result.transaction_no) ||
        text(result.transaction_id) || '—',
      replayNote,
    };

    if (result.status === 'PENDING') {
      const pendingId = text(result.pending_id) || this.data.pendingId;
      if (!pendingId) {
        this.stopTimers();
        this.setData(Object.assign(emptyVerification(), {
          scanState: 'error',
          requestError: '待确认请求缺少编号，请重新扫码。',
          replayNote,
        }));
        return;
      }
      const deadline = parseDate(result.expires_at);
      if (deadline) this.pendingDeadline = deadline;
      this.setData(Object.assign(common, {
        scanState: 'pending',
        pendingId,
        failureText: '',
        failureCode: '',
        pollError: '',
        requestError: '',
      }));
      if (!fromPoll) {
        this.startCountdown();
        this.startPolling();
      } else if (this.visible && !this.countdownTimer) {
        this.startCountdown();
      }
      return;
    }

    this.stopTimers();
    this.pendingDeadline = null;
    if (result.status === 'SUCCESS') {
      this.setData(Object.assign(common, {
        scanState: 'success',
        pendingId: '',
        failureText: '',
        failureCode: '',
        countdownText: '',
        pendingExpired: false,
        pollError: '',
        requestError: '',
      }));
      return;
    }

    this.setData(Object.assign(common, {
      scanState: 'failed',
      pendingId: '',
      failureText: text(result.message) || '本次核销未完成。',
      failureCode: text(result.code),
      countdownText: '',
      pendingExpired: false,
      pollError: '',
      requestError: '',
    }));
  },

  startPolling() {
    this.stopPolling();
    if (!this.visible || this.data.scanState !== 'pending' || !this.data.pendingId) return;
    this.pollTimer = setInterval(() => this.pollPending(), POLL_INTERVAL);
  },

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  },

  startCountdown() {
    this.stopCountdown();
    this.updateCountdown();
    this.countdownTimer = setInterval(() => this.updateCountdown(), 1000);
  },

  stopCountdown() {
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
  },

  stopTimers() {
    this.stopPolling();
    this.stopCountdown();
  },

  updateCountdown() {
    if (this.data.scanState !== 'pending') return;
    if (!this.pendingDeadline) {
      this.setData({ countdownText: '', pendingExpired: false });
      return;
    }
    const remaining = this.pendingDeadline.getTime() - Date.now();
    if (remaining <= 0) {
      this.setData({ countdownText: '00:00', pendingExpired: true });
      return;
    }
    this.setData({ countdownText: secondsText(remaining), pendingExpired: false });
  },

  pollPending() {
    if (this.pollBusy || !this.visible || !this.session) return;
    if (this.data.scanState !== 'pending' || !this.data.pendingId) return;
    this.pollBusy = true;
    const pendingId = this.data.pendingId;
    const startedAt = Date.now();
    request({
      path: '/api/admin/mobile-verify/pending/' + encodeURIComponent(pendingId) +
        '?wait=' + PENDING_WAIT_SECONDS,
      method: 'GET',
      token: this.session.access_token,
      // 长轮询最多挂起 PENDING_WAIT_SECONDS 秒，默认 15 秒超时必须放宽。
      timeout: 30000,
    }).then(
      result => {
        this.pollBusy = false;
        if (this.data.scanState !== 'pending' || this.data.pendingId !== pendingId) return;
        this.handleResult(result, true);
        if (result && result.status === 'PENDING' && Date.now() - startedAt >= 1500 &&
          this.visible && this.data.scanState === 'pending' && !this.data.pollError) {
          // 长轮询等待窗口到点且仍在待确认：立即续上下一轮，不等定时器
          this.pollPending();
        }
      },
      error => {
        this.pollBusy = false;
        if (this.data.scanState !== 'pending' || this.data.pendingId !== pendingId) return;
        this.handlePollError(error);
      },
    );
  },

  handlePollError(error) {
    if (unauthorized(error)) {
      this.handleUnauthorized();
      return;
    }
    this.stopPolling();
    this.setData({ pollError: pollErrorMessage(error) });
  },

  retryPending() {
    if (!this.visible || !this.session || !this.data.pendingId) return;
    this.setData({ pollError: '' });
    this.pollPending();
    this.startPolling();
  },
});
