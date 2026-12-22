const { scanPath } = require('../../config');
const { request, unauthorized } = require('../../utils/request');
const qrCore = require('../../utils/qrcode-core');
const { parseDate, dateTimeMinute, yuan, text } = require('../../utils/format');
const employeeApi = require('../../utils/employee-api').employeeApi;
const employeeSession = require('../../utils/employee-session');
const helpers = require('../../utils/employee-helpers');

const AVATAR_FALLBACK = '/assets/ui/default-avatar.png';
const PAY_TICK_MS = 1000;
/** 状态查询使用服务端长轮询（?wait=秒），状态变化立即返回，超时后自动续上。 */
const PRESENTATION_WAIT_SECONDS = 20;
const SESSION_CHECK_MS = 30000;

function randomHex32() {
  const chars = '0123456789abcdef';
  let result = '';
  for (let i = 0; i < 32; i += 1) result += chars[Math.floor(Math.random() * 16)];
  return result;
}

function emptyPaymentFields() {
  return {
    payClosed: false,
    payMessage: '',
    payState: '',
    payResult: null,
    payValidToken: false,
    paySeconds: 0,
    payDeciding: false,
    payStatusLabel: '动态更新',
    payAccountLabel: '',
    payAmountText: '',
    payMealText: '',
    payTimeText: '',
    payConsumptionNo: '',
    payDeadlineText: '',
    payPendingExpired: false,
    payFailureText: '',
    payRetryVisible: false,
  };
}

function emptySelfServiceFields() {
  return {
    ssPhase: 'loading',
    ssPreview: null,
    ssConsumptionView: null,
    ssMessage: '',
    ssNotice: '',
    ssUnavailableCode: '',
    ssBusy: false,
    ssUnavailableTitle: '',
    ssUnavailableSub: '',
    ssShowClosedHint: false,
    ssShowSuspendedHint: false,
  };
}

Page({
  data: Object.assign({
    screen: 'login',
    view: 'home',
    // 登录
    phone: '',
    password: '',
    showPassword: false,
    loginBusy: false,
    loginError: '',
    linkError: '',
    // 启动错误
    bootError: '',
    // 修改密码
    pwdForced: false,
    pwdOld: '',
    pwdNew: '',
    pwdConfirm: '',
    pwdError: '',
    pwdBusy: false,
    // 员工与账户
    employeeName: '',
    employeeNo: '',
    department: '',
    phoneText: '',
    employeeStatusText: '',
    employeeStatusClass: '',
    accountStatusText: '',
    accountStatusClass: '',
    avatarUrl: AVATAR_FALLBACK,
    greetingText: '',
    balanceText: '¥0.00',
    balanceHidden: false,
    logoutBusy: false,
    // 消费入口与餐次
    modes: { payment_code: true, self_service: true },
    anyEntrance: true,
    mealsPhase: 'idle',
    meals: [],
    mealsMessage: '',
    // 资金流水
    ledgerPhase: 'idle',
    ledgerRows: [],
    recentRows: [],
    ledgerCursor: '',
    hasLedgerCursor: false,
    ledgerMessage: '',
    // 线下充值弹窗
    rechargeOpen: false,
  }, emptyPaymentFields(), emptySelfServiceFields()),

  onLoad(options) {
    this.visible = true;
    this.session = employeeSession.readSession();
    this.employee = null;
    this.account = null;
    this.ledgerItems = [];
    this.initialView = 'home';
    this.pay = {
      active: false, token: null, presentationId: '', status: null, offsetMs: 0,
      message: '', closed: false, deciding: false, issueBusy: false, statusBusy: false,
      retryAt: 0, nextSyncAt: 0, flowVersion: 0, initialized: false,
      ticker: null, drawnToken: '',
    };
    this.ss = {
      phase: 'loading', preview: null, consumption: null, message: '', notice: '',
      unavailableCode: '', busy: false, confirming: null,
    };
    this.ssRunId = 0;
    this.sessionTimer = null;

    const q = options ? options.q : undefined;
    if (q !== undefined) {
      const path = scanPath(q);
      if (!path) {
        this.setData({ screen: 'linkError', linkError: '二维码入口无效，请扫描食堂提供的固定入口二维码。' });
        return;
      }
      this.initialView = path === '/payment-code' ? 'qr' : 'self-service';
    }

    if (this.session) {
      this.startSessionTimer();
      this.refreshProfile(this.session, true);
    } else {
      this.setData({ screen: 'login' });
    }
  },

  onShow() {
    this.visible = true;
    if (this.data.screen !== 'app' || !this.session) return;
    this.checkSessionVisible();
    if (this.data.view === 'home') this.loadModes();
    if (this.data.view === 'qr') this.payResume();
  },

  onHide() {
    this.visible = false;
    this.payPause();
  },

  onUnload() {
    this.visible = false;
    this.payLeave();
    this.stopSessionTimer();
    this.ssRunId += 1;
  },

  isCurrent(session) {
    return !!this.session && !!session && this.session.access_token === session.access_token;
  },

  // ---------- 会话与启动 ----------

  startSessionTimer() {
    this.stopSessionTimer();
    this.sessionTimer = setInterval(() => this.checkSessionVisible(), SESSION_CHECK_MS);
  },

  stopSessionTimer() {
    if (this.sessionTimer) {
      clearInterval(this.sessionTimer);
      this.sessionTimer = null;
    }
  },

  checkSessionVisible() {
    const session = this.session;
    if (!session || !this.isCurrent(session)) return;
    const expires = parseDate(session.expires_at);
    if (!expires || expires.getTime() <= Date.now()) {
      this.expireSession(session);
      return;
    }
    employeeApi.me(session).then(me => {
      if (this.isCurrent(session) && me && me.must_change_password) this.enterForcedPassword(session);
    }).catch(error => {
      if (unauthorized(error) && this.isCurrent(session)) this.expireSession(session);
    });
  },

  expireSession(expected) {
    if (expected && !this.isCurrent(expected)) return;
    this.payLeave();
    this.stopSessionTimer();
    this.ssRunId += 1;
    employeeSession.clearSession();
    this.session = null;
    this.employee = null;
    this.account = null;
    this.setData(Object.assign({
      screen: 'login',
      view: 'home',
      phone: '',
      password: '',
      showPassword: false,
      loginBusy: false,
      loginError: '',
      pwdForced: false,
      pwdOld: '',
      pwdNew: '',
      pwdConfirm: '',
      pwdError: '',
      pwdBusy: false,
      logoutBusy: false,
      rechargeOpen: false,
      bootError: '',
    }, emptyPaymentFields(), emptySelfServiceFields()));
  },

  /** 读取 /api/me 与 /api/me/account。showBoot 为 true 时覆盖整个页面显示启动态。 */
  refreshProfile(session, showBoot) {
    if (!session) return;
    if (showBoot) this.setData({ screen: 'boot', bootError: '' });
    employeeApi.me(session).then(me => {
      if (!this.isCurrent(session)) return;
      if (me && me.must_change_password) {
        this.enterForcedPassword(session);
        return;
      }
      return employeeApi.account(session).then(funds => {
        if (!this.isCurrent(session)) return;
        this.applyEmployee(me, funds);
        if (showBoot) {
          const view = this.initialView || 'home';
          this.initialView = 'home';
          this.setData({ screen: 'app', view });
          this.enterView(view);
        }
      });
    }).catch(error => {
      if (!this.isCurrent(session)) return;
      if (unauthorized(error)) {
        this.expireSession(session);
        return;
      }
      if (error && error.code === 'PASSWORD_CHANGE_REQUIRED') {
        this.enterForcedPassword(session);
        return;
      }
      if (showBoot) this.setData({ screen: 'bootError', bootError: helpers.messageFor(error) });
    });
  },

  applyEmployee(me, funds) {
    this.employee = me;
    this.account = funds;
    const employeeStatus = helpers.statusInfo(me.status);
    const accountStatus = helpers.statusInfo(me.account_status);
    this.setData({
      employeeName: text(me.name),
      employeeNo: text(me.employee_no),
      department: text(me.department),
      phoneText: text(me.phone),
      employeeStatusText: employeeStatus.label,
      employeeStatusClass: employeeStatus.className,
      accountStatusText: accountStatus.label,
      accountStatusClass: accountStatus.className,
      avatarUrl: me.photo_url || AVATAR_FALLBACK,
      greetingText: helpers.greeting(),
      balanceText: yuan(funds.balance),
      balanceHidden: false,
      payAccountLabel: me.account_status === 'ACTIVE' ? '账户正常' : '账户暂不可用',
    });
  },

  retryBoot() {
    if (!this.session) return;
    this.refreshProfile(this.session, true);
  },

  // ---------- 登录 ----------

  onInput(event) {
    const field = event.currentTarget.dataset.field;
    if (!field) return;
    const patch = {};
    patch[field] = event.detail.value;
    if (field === 'phone' || field === 'password') patch.loginError = '';
    if (field === 'pwdOld' || field === 'pwdNew' || field === 'pwdConfirm') patch.pwdError = '';
    this.setData(patch);
  },

  toggleShowPassword() {
    this.setData({ showPassword: !this.data.showPassword });
  },

  submitLogin() {
    if (this.data.loginBusy) return;
    const phone = (this.data.phone || '').trim();
    const password = this.data.password || '';
    if (!/^1[3-9]\d{9}$/.test(phone)) {
      this.setData({ loginError: '请输入正确的 11 位手机号。' });
      return;
    }
    if (!password) {
      this.setData({ loginError: '请输入密码。' });
      return;
    }
    this.setData({ loginBusy: true, loginError: '' });
    employeeApi.login(phone, password).then(session => {
      employeeSession.saveSession(session);
      this.session = session;
      this.setData({ loginBusy: false, password: '', phone: '', showPassword: false });
      this.startSessionTimer();
      this.refreshProfile(session, true);
    }).catch(error => {
      this.setData({ loginBusy: false, loginError: helpers.messageFor(error) });
    });
  },

  logout() {
    if (this.data.logoutBusy || !this.session) return;
    const session = this.session;
    this.setData({ logoutBusy: true });
    employeeApi.logout(session).catch(() => {}).then(() => {
      if (!this.isCurrent(session)) return;
      this.setData({ logoutBusy: false });
      this.expireSession(session);
    });
  },

  // ---------- 修改密码 ----------

  enterForcedPassword(session) {
    if (!this.isCurrent(session)) return;
    this.payLeave();
    this.ssRunId += 1;
    if (this.data.screen === 'app') this.initialView = this.data.view === 'qr' || this.data.view === 'self-service' ? this.data.view : 'home';
    this.setData({
      screen: 'password', pwdForced: true, pwdOld: '', pwdNew: '', pwdConfirm: '',
      pwdError: '', pwdBusy: false, rechargeOpen: false,
    });
  },

  goChangePassword() {
    this.setData({
      screen: 'password', pwdForced: false, pwdOld: '', pwdNew: '', pwdConfirm: '',
      pwdError: '', pwdBusy: false,
    });
  },

  cancelPassword() {
    if (this.data.pwdBusy) return;
    if (this.data.pwdForced) {
      this.logout();
      return;
    }
    this.setData({ screen: 'app', view: 'profile', pwdOld: '', pwdNew: '', pwdConfirm: '', pwdError: '' });
  },

  submitPassword() {
    if (this.data.pwdBusy || !this.session) return;
    const oldPassword = this.data.pwdOld || '';
    const newPassword = this.data.pwdNew || '';
    const confirm = this.data.pwdConfirm || '';
    if (!oldPassword) {
      this.setData({ pwdError: '请输入当前密码。' });
      return;
    }
    if (Array.from(newPassword).length < 6) {
      this.setData({ pwdError: '新密码至少需要 6 位，不限制字符类型。' });
      return;
    }
    if (newPassword === oldPassword) {
      this.setData({ pwdError: '新密码不能与当前密码相同。' });
      return;
    }
    if (newPassword !== confirm) {
      this.setData({ pwdError: '两次输入的新密码不一致。' });
      return;
    }
    const session = this.session;
    const forced = this.data.pwdForced;
    this.setData({ pwdBusy: true, pwdError: '' });
    employeeApi.changePassword(session, oldPassword, newPassword).then(next => {
      if (!this.session) return;
      employeeSession.saveSession(next);
      this.session = next;
      this.setData({ pwdBusy: false, pwdOld: '', pwdNew: '', pwdConfirm: '' });
      if (forced) {
        this.refreshProfile(next, true);
      } else {
        this.setData({ screen: 'app', view: 'profile', pwdForced: false });
        this.refreshProfile(next, false);
      }
    }).catch(error => {
      if (unauthorized(error)) {
        this.expireSession(session);
        return;
      }
      this.setData({ pwdBusy: false, pwdError: helpers.messageFor(error) });
    });
  },

  // ---------- 页面导航 ----------

  switchView(event) {
    const next = event.currentTarget.dataset.view;
    if (!next) return;
    this.navigate(next);
  },

  navigate(next) {
    if (this.data.screen !== 'app') return;
    const current = this.data.view;
    if (next === current) return;
    if (current === 'qr') this.payLeave();
    if (current === 'self-service') this.ssRunId += 1;
    this.setData({ view: next, rechargeOpen: false });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    this.enterView(next);
  },

  enterView(view) {
    if (view === 'home') {
      this.loadModes();
      this.refreshProfile(this.session, false);
      this.loadLedger();
      this.loadMeals();
    } else if (view === 'ledger') {
      this.loadLedger();
    } else if (view === 'qr') {
      this.payEnter();
    } else if (view === 'self-service') {
      this.ssEnterPage();
    }
  },

  // ---------- 首页 ----------

  loadModes() {
    employeeApi.consumptionModes().then(modes => {
      if (!this.session || !modes) return;
      this.setData({
        modes,
        anyEntrance: !!(modes.payment_code || modes.self_service),
      });
    }).catch(() => {
      // 读取失败时保持两个入口可见，由服务端拒绝已关闭的入口。
    });
  },

  loadMeals() {
    const session = this.session;
    if (!session) return;
    this.setData({ mealsPhase: 'loading', mealsMessage: '' });
    employeeApi.mealPeriods(session).then(result => {
      if (!this.isCurrent(session)) return;
      const periods = (result && result.meal_periods) || [];
      const meals = periods.map(period => ({
        code: period.code,
        name: period.name,
        timeText: period.start_time + '–' + period.end_time,
        enabled: !!period.enabled,
        priceText: period.enabled ? yuan(period.price_cents) : '未开放',
      }));
      this.setData({ mealsPhase: 'ready', meals, mealsMessage: '' });
    }).catch(error => {
      if (!this.isCurrent(session)) return;
      if (unauthorized(error)) { this.expireSession(session); return; }
      if (error && error.code === 'PASSWORD_CHANGE_REQUIRED') { this.enterForcedPassword(session); return; }
      this.setData({ mealsPhase: 'error', mealsMessage: helpers.messageFor(error) });
    });
  },

  loadLedger(cursor) {
    const session = this.session;
    if (!session) return;
    const isMore = !!cursor;
    if (isMore) {
      this.setData({ ledgerPhase: 'loading', ledgerMessage: '' });
    } else {
      this.ledgerItems = [];
      this.setData({
        ledgerPhase: 'loading', ledgerMessage: '', ledgerRows: [], recentRows: [],
        ledgerCursor: '', hasLedgerCursor: false,
      });
    }
    employeeApi.transactions(session, cursor).then(result => {
      if (!this.isCurrent(session)) return;
      const items = (result && result.items) || [];
      this.ledgerItems = isMore ? this.ledgerItems.concat(items) : items;
      const rows = this.ledgerItems.map(helpers.transactionRow);
      const nextCursor = (result && result.next_cursor) || '';
      this.setData({
        ledgerPhase: 'ready', ledgerRows: rows, recentRows: rows.slice(0, 2),
        ledgerCursor: nextCursor, hasLedgerCursor: !!nextCursor, ledgerMessage: '',
      });
    }).catch(error => {
      if (!this.isCurrent(session)) return;
      if (unauthorized(error)) { this.expireSession(session); return; }
      if (error && error.code === 'PASSWORD_CHANGE_REQUIRED') { this.enterForcedPassword(session); return; }
      this.setData({ ledgerPhase: 'error', ledgerMessage: helpers.messageFor(error) });
    });
  },

  refreshLedger() {
    this.loadLedger();
  },

  loadMoreLedger() {
    if (!this.data.hasLedgerCursor || this.data.ledgerPhase === 'loading') return;
    this.loadLedger(this.data.ledgerCursor);
  },

  retryMeals() {
    this.loadMeals();
  },

  toggleBalance() {
    this.setData({ balanceHidden: !this.data.balanceHidden });
  },

  openRecharge() {
    this.setData({ rechargeOpen: true });
  },

  closeRecharge() {
    this.setData({ rechargeOpen: false });
  },

  noop() {},

  onCopyTransaction(event) {
    const copy = event.currentTarget.dataset.copy || '';
    if (!copy) return;
    wx.setClipboardData({
      data: copy,
      success: () => wx.showToast({ title: '已复制', icon: 'none' }),
      fail: () => wx.showToast({ title: '复制失败，请重试', icon: 'none' }),
    });
  },

  onAvatarError() {
    if (this.data.avatarUrl !== AVATAR_FALLBACK) this.setData({ avatarUrl: AVATAR_FALLBACK });
  },

  onBrandTap() {
    wx.navigateTo({ url: '/pages/verify/verify' });
  },

  // ---------- 就餐码 ----------

  payEnter() {
    const session = this.session;
    if (!session) return;
    const p = this.pay;
    p.active = true;
    p.closed = false;
    p.message = '';
    p.deciding = false;
    p.issueBusy = false;
    p.statusBusy = false;
    p.retryAt = 0;
    p.nextSyncAt = 0;
    p.flowVersion = 0;
    p.initialized = false;
    p.token = null;
    p.presentationId = '';
    p.status = null;
    p.offsetMs = 0;
    p.drawnToken = '';
    const cached = employeeSession.readPaymentCache(session);
    if (cached && cached.presentation_id) {
      p.token = cached.token || null;
      p.presentationId = cached.presentation_id;
      p.status = cached.status || null;
      p.offsetMs = cached.offset_ms || 0;
      p.initialized = true;
    }
    this.renderPayment();
    this.payStartTicker();
    this.syncPayStatus();
  },

  payResume() {
    if (this.data.screen !== 'app' || this.data.view !== 'qr' || !this.session) return;
    const p = this.pay;
    p.active = true;
    p.drawnToken = '';
    this.renderPayment();
    this.payStartTicker();
    const state = p.status && p.status.state;
    if (state !== 'SUCCESS' && state !== 'FAILED') {
      p.nextSyncAt = 0;
      this.syncPayStatus();
    }
  },

  payPause() {
    const p = this.pay;
    p.active = false;
    this.payStopTicker();
    p.drawnToken = '';
  },

  payLeave() {
    this.payPause();
  },

  payStartTicker() {
    this.payStopTicker();
    const p = this.pay;
    if (p.ticker) return;
    p.ticker = setInterval(() => this.payTick(), PAY_TICK_MS);
  },

  payStopTicker() {
    const p = this.pay;
    if (p.ticker) {
      clearInterval(p.ticker);
      p.ticker = null;
    }
  },

  payTick() {
    const p = this.pay;
    if (!p.active || !this.visible || this.data.view !== 'qr') return;
    const now = Date.now();
    if (!p.closed) {
      const state = p.status && p.status.state;
      const final = state === 'SUCCESS' || state === 'FAILED';
      if (!final) {
        if (now >= p.nextSyncAt) this.syncPayStatus();
        if (p.initialized && (!p.status || state === 'WAITING')) {
          const tokenRefresh = p.token ? parseDate(p.token.refresh_after) : null;
          const target = tokenRefresh ? tokenRefresh.getTime() - p.offsetMs : 0;
          if (now >= Math.max(target, p.retryAt) && !p.issueBusy) {
            this.issuePayment(p.presentationId || undefined);
          }
        }
      }
    }
    this.renderPayment();
  },

  applyPayment(nextToken, nextId, nextStatus, nextOffset, persist) {
    const p = this.pay;
    if (nextId !== p.presentationId) {
      p.flowVersion += 1;
      p.nextSyncAt = 0;
    }
    p.token = nextToken;
    p.presentationId = nextId;
    p.status = nextStatus;
    p.offsetMs = nextOffset;
    if (persist !== false && nextId && this.session) {
      employeeSession.savePaymentCache(this.session, {
        presentation_id: nextId, token: nextToken, offset_ms: nextOffset, status: nextStatus,
      });
    }
    this.renderPayment();
  },

  issuePayment(nextId) {
    const p = this.pay;
    const session = this.session;
    if (!session || !p.active || p.issueBusy) return;
    p.issueBusy = true;
    const requestedVersion = p.flowVersion;
    employeeApi.paymentToken(session, nextId).then(issued => {
      if (!p.active || requestedVersion !== p.flowVersion ||
        (nextId && p.presentationId && p.presentationId !== nextId) ||
        (p.status && p.status.state !== 'WAITING')) return;
      const serverTime = parseDate(issued.server_time);
      const offset = serverTime ? serverTime.getTime() - Date.now() : p.offsetMs;
      p.retryAt = 0;
      p.message = '';
      this.applyPayment(issued, issued.presentation_id, null, offset);
    }).catch(error => {
      if (!p.active) return;
      if (unauthorized(error)) { this.expireSession(session); return; }
      if (error && error.code === 'PASSWORD_CHANGE_REQUIRED') { this.enterForcedPassword(session); return; }
      if (error && error.code === 'ENTRANCE_DISABLED') {
        employeeSession.clearPaymentCache(session);
        p.closed = true;
        p.message = helpers.paymentErrorMessage(error);
        this.applyPayment(null, '', null, p.offsetMs);
        return;
      }
      if (error && error.code === 'REFRESH_TOO_SOON' && error.presentationId && !p.presentationId) {
        this.applyPayment(null, error.presentationId, null, p.offsetMs);
      }
      if (error && error.code === 'REFRESH_TOO_SOON' && error.refreshAfter) {
        const retry = parseDate(error.refreshAfter);
        p.retryAt = retry ? retry.getTime() - p.offsetMs : Date.now() + 5000;
      } else {
        p.retryAt = Date.now() + 5000;
      }
      p.message = helpers.paymentErrorMessage(error);
      this.renderPayment();
    }).then(() => {
      p.issueBusy = false;
    });
  },

  syncPayStatus() {
    const p = this.pay;
    const session = this.session;
    if (!session || p.statusBusy || !p.active || !this.visible) return;
    if (p.issueBusy && !p.token) return;
    p.statusBusy = true;
    const startedAt = Date.now();
    let failed = false;
    const requestedId = p.presentationId;
    const requestedVersion = p.flowVersion;
    employeeApi.paymentPresentation(session, undefined, PRESENTATION_WAIT_SECONDS).then(current => {
      if (!p.active || requestedVersion !== p.flowVersion) return;
      const serverTime = parseDate(current.server_time);
      const nextOffset = serverTime ? serverTime.getTime() - Date.now() : p.offsetMs;
      const currentToken = p.token && p.token.presentation_id === current.presentation_id ? p.token : null;
      this.applyPayment(currentToken, current.presentation_id, current, nextOffset);
      p.message = '';
      if (current.state === 'WAITING') {
        const expires = currentToken ? parseDate(currentToken.expires_at) : null;
        if (!expires || expires.getTime() <= Date.now() + nextOffset) this.issuePayment(current.presentation_id);
      }
      this.renderPayment();
    }).catch(error => {
      failed = true;
      if (!p.active) return;
      if (unauthorized(error)) { this.expireSession(session); return; }
      if (error && error.status === 404) {
        if (requestedId) {
          employeeSession.clearPaymentCache(session);
          this.applyPayment(null, '', null, p.offsetMs);
        }
        this.issuePayment();
        return;
      }
      if (error && error.code === 'PASSWORD_CHANGE_REQUIRED') { this.enterForcedPassword(session); return; }
      p.message = helpers.paymentErrorMessage(error);
      this.renderPayment();
    }).then(() => {
      p.initialized = true;
      p.statusBusy = false;
      const state = p.status && p.status.state;
      if (state === 'SUCCESS' || state === 'FAILED' || p.closed) {
        p.nextSyncAt = Number.MAX_SAFE_INTEGER;
      } else if (failed) {
        p.nextSyncAt = Date.now() + 2000;
      } else if (Date.now() - startedAt >= 1500) {
        // 长轮询到点（或旧服务端按 2 秒节奏返回）：立即续上下一次等待
        p.nextSyncAt = 0;
      } else {
        // 状态刚变化，或服务端不支持长轮询：短暂退避，避免紧循环
        p.nextSyncAt = Date.now() + 800;
      }
    });
  },

  renderPayment() {
    const p = this.pay;
    const now = Date.now();
    const state = p.status && p.status.state ? p.status.state : '';
    const result = p.status && p.status.result ? p.status.result : null;
    const expires = p.token ? parseDate(p.token.expires_at) : null;
    const validToken = !!p.token && !!expires && now + p.offsetMs < expires.getTime() - 1000;
    const refreshAt = p.token ? parseDate(p.token.refresh_after) : null;
    const seconds = refreshAt ? Math.max(0, Math.ceil((refreshAt.getTime() - now - p.offsetMs) / 1000)) : 0;
    const view = helpers.paymentResultView(result);
    const finalSuccess = state === 'SUCCESS' && !!result;
    const finalPending = state === 'PENDING' && !!result;
    const finalFailed = state === 'FAILED' && !!result;
    let deadlineText = '';
    let pendingExpired = false;
    if (finalPending && result.expires_at) {
      const deadline = parseDate(result.expires_at);
      if (deadline) {
        deadlineText = dateTimeMinute(result.expires_at);
        pendingExpired = now + p.offsetMs >= deadline.getTime();
      }
    }
    const showQr = validToken && !finalSuccess && !finalPending && !finalFailed;
    const statusLabel = state === 'PENDING' ? '等待本人确认' : state === 'SUCCESS' ? '消费已完成' : '动态更新';
    const patch = {
      payClosed: p.closed,
      payMessage: p.message || '',
      payState: state,
      payResult: result || null,
      payValidToken: validToken,
      paySeconds: seconds,
      payDeciding: p.deciding,
      payStatusLabel: statusLabel,
      payAccountLabel: this.employee && this.employee.account_status === 'ACTIVE' ? '账户正常' : '账户暂不可用',
      payAmountText: view ? view.amountText : '',
      payMealText: view ? view.mealText : '',
      payTimeText: view ? view.timeText : '',
      payConsumptionNo: view ? view.consumptionNo : '',
      payDeadlineText: deadlineText,
      payPendingExpired: pendingExpired,
      payFailureText: result ? (text(result.message) || text(result.code) || '本次消费未完成。') : '',
      payRetryVisible: !!p.message && p.retryAt > now,
    };
    this.setData(patch, () => {
      if (showQr && p.token && p.active && p.drawnToken !== p.token.token) {
        this.drawPaymentQr(p.token.token);
      }
    });
  },

  drawPaymentQr(tokenText) {
    const p = this.pay;
    const query = wx.createSelectorQuery().in(this);
    query.select('#paymentQr').fields({ node: true, size: true }).exec(res => {
      const entry = res && res[0];
      if (!entry || !entry.node) return;
      const canvas = entry.node;
      const width = entry.width || 320;
      const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      const dpr = info.pixelRatio || 1;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(width * dpr);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      try {
        ctx.scale(dpr, dpr);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, width, width);
        const qr = qrCore.create(tokenText, { errorCorrectionLevel: 'M' });
        const count = qr.modules.size;
        const margin = 2;
        const total = count + margin * 2;
        const cell = width / total;
        ctx.fillStyle = '#17324D';
        for (let row = 0; row < count; row += 1) {
          for (let col = 0; col < count; col += 1) {
            if (qr.modules.data[row * count + col]) {
              const x = Math.floor((col + margin) * cell);
              const y = Math.floor((row + margin) * cell);
              ctx.fillRect(x, y, Math.ceil(cell), Math.ceil(cell));
            }
          }
        }
        p.drawnToken = tokenText;
      } catch (error) {
        console.error('draw payment qr failed', error);
        p.drawnToken = tokenText;
        p.message = '二维码生成失败，请稍后重试。';
        this.renderPayment();
      }
    });
  },

  refreshPayNow() {
    const p = this.pay;
    const now = Date.now();
    const refreshAt = p.token ? parseDate(p.token.refresh_after) : null;
    const seconds = refreshAt ? Math.max(0, Math.ceil((refreshAt.getTime() - now - p.offsetMs) / 1000)) : 0;
    if (seconds > 0 || p.issueBusy) return;
    this.issuePayment(p.presentationId || undefined);
  },

  startAgainPay() {
    const p = this.pay;
    const nextId = 'prs_' + randomHex32();
    p.message = '';
    p.retryAt = 0;
    p.nextSyncAt = 0;
    this.applyPayment(null, nextId, null, p.offsetMs);
    this.issuePayment(nextId);
  },

  decidePay(event) {
    const decision = event.currentTarget.dataset.decision;
    const p = this.pay;
    const session = this.session;
    if (!session || !decision) return;
    const pendingId = p.status && p.status.result && p.status.result.pending_id;
    if (!pendingId || p.deciding) return;
    p.deciding = true;
    this.renderPayment();
    employeeApi.decidePending(session, pendingId, decision).then(result => {
      if (!this.isCurrent(session) || !p.active) return;
      p.message = '';
      this.applyPayment(p.token, p.presentationId, {
        presentation_id: p.presentationId, state: result.status,
        server_time: new Date().toISOString(), result,
      }, p.offsetMs);
    }).catch(error => {
      if (!this.isCurrent(session)) return;
      if (unauthorized(error)) { this.expireSession(session); return; }
      p.message = helpers.paymentErrorMessage(error);
      this.syncPayStatus();
    }).then(() => {
      p.deciding = false;
      this.renderPayment();
    });
  },

  retryPaySync() {
    this.syncPayStatus();
  },

  recheckPay() {
    const p = this.pay;
    p.closed = false;
    p.initialized = true;
    p.active = true;
    p.nextSyncAt = 0;
    this.payStartTicker();
    this.syncPayStatus();
  },

  // ---------- 自助消费 ----------

  ssEnterPage() {
    const session = this.session;
    if (!session) return;
    this.ssRunId += 1;
    const runId = this.ssRunId;
    const s = this.ss;
    s.phase = 'loading';
    s.preview = null;
    s.consumption = null;
    s.message = '';
    s.notice = '';
    s.unavailableCode = '';
    s.busy = false;
    s.confirming = null;
    this.renderSelfService();

    const remembered = employeeSession.readLastSelfServiceIntent(session);
    if (remembered) {
      s.busy = true;
      this.renderSelfService();
      employeeApi.selfServiceResult(session, remembered).then(outcome => {
        if (runId !== this.ssRunId || !this.isCurrent(session)) return;
        if (outcome && outcome.status === 'SUCCESS' && outcome.consumption) {
          s.consumption = outcome.consumption;
          s.phase = 'ready';
          s.busy = false;
          this.renderSelfService();
        } else if (outcome && outcome.status === 'REJECTED') {
          s.unavailableCode = outcome.code || '';
          s.phase = 'unavailable';
          s.message = outcome.message || '消费未完成。';
          s.busy = false;
          this.renderSelfService();
        } else {
          s.busy = false;
          this.ssEnter(runId);
        }
      }).catch(error => {
        if (runId !== this.ssRunId || !this.isCurrent(session)) return;
        s.busy = false;
        if (error && error.status === 404) {
          employeeSession.clearLastSelfServiceIntent(session);
          this.ssEnter(runId);
          return;
        }
        this.ssHandleError(error, runId);
      });
      return;
    }
    this.ssEnter(runId);
  },

  ssEnter(runId) {
    const session = this.session;
    if (!session) return;
    const activeRun = runId === undefined ? this.ssRunId : runId;
    const s = this.ss;
    s.busy = true;
    s.phase = 'loading';
    s.message = '';
    this.renderSelfService();
    employeeApi.openSelfService(session).then(current => {
      if (activeRun !== this.ssRunId || !this.isCurrent(session)) return;
      if (current && current.intent_id) employeeSession.saveLastSelfServiceIntent(session, current.intent_id);
      s.preview = current || null;
      s.unavailableCode = (current && current.code) || '';
      s.message = (current && current.message) || '';
      s.phase = current && current.status === 'READY' ? 'ready' : 'unavailable';
      s.busy = false;
      this.renderSelfService();
    }).catch(error => {
      if (activeRun !== this.ssRunId || !this.isCurrent(session)) return;
      s.busy = false;
      this.ssHandleError(error, activeRun);
    });
  },

  ssHandleError(error, runId) {
    const session = this.session;
    if (!session) return;
    if (runId !== undefined && runId !== this.ssRunId) return;
    if (unauthorized(error)) { this.expireSession(session); return; }
    if (error && error.code === 'PASSWORD_CHANGE_REQUIRED') { this.enterForcedPassword(session); return; }
    this.ss.phase = 'error';
    this.ss.message = helpers.messageFor(error);
    this.ss.busy = false;
    this.renderSelfService();
  },

  ssConfirm() {
    const session = this.session;
    const s = this.ss;
    if (!session || s.busy) return;
    const intentId = s.preview && s.preview.intent_id;
    if (!intentId) return;
    const runId = this.ssRunId;
    s.busy = true;
    s.confirming = intentId;
    s.notice = '';
    this.renderSelfService();
    employeeApi.confirmSelfService(session, intentId).then(outcome => {
      if (runId !== this.ssRunId || !this.isCurrent(session)) return;
      if (outcome && outcome.status === 'SUCCESS' && outcome.consumption) {
        s.consumption = outcome.consumption;
        s.phase = 'ready';
        s.preview = null;
        employeeSession.saveLastSelfServiceIntent(session, intentId);
      } else if (outcome && outcome.status === 'CONFIRM_REQUIRED' && outcome.preview) {
        s.preview = outcome.preview;
        s.unavailableCode = outcome.preview.code || '';
        if (outcome.preview.status !== 'READY') s.message = outcome.preview.message || '';
        s.phase = outcome.preview.status === 'READY' ? 'ready' : 'unavailable';
        s.notice = outcome.message || '餐次信息已更新，请确认后再消费。';
      } else {
        s.unavailableCode = (outcome && outcome.code) || '';
        s.phase = 'unavailable';
        s.message = (outcome && outcome.message) || '消费未完成。';
      }
      s.busy = false;
      s.confirming = null;
      this.renderSelfService();
    }).catch(error => {
      if (runId !== this.ssRunId || !this.isCurrent(session)) return;
      s.busy = false;
      s.confirming = null;
      this.ssHandleError(error, runId);
    });
  },

  ssRecheck() {
    this.ssEnter(this.ssRunId);
  },

  ssConsumeAgain() {
    if (!this.session) return;
    employeeSession.clearLastSelfServiceIntent(this.session);
    this.ss.consumption = null;
    this.ss.notice = '';
    this.ssEnter(this.ssRunId);
  },

  renderSelfService() {
    const s = this.ss;
    const preview = s.preview;
    const consumption = s.consumption;
    const closed = s.unavailableCode === 'MODE_DISABLED';
    const suspended = s.unavailableCode === 'MEALS_SUSPENDED';
    let title = '';
    let sub = s.message || '';
    if (s.phase === 'unavailable') {
      title = closed ? '自助消费已关闭' : suspended ? '食堂当前未开放供餐' : '当前无法自助消费';
      if (!sub) sub = '当前不在用餐时段。';
    }
    const existingNote = preview && preview.existing_count >= 1
      ? '本餐次已消费 ' + preview.existing_count + ' 次，继续消费将再扣一笔。'
      : '';
    this.setData({
      ssPhase: s.phase,
      ssPreview: preview ? {
        intent_id: preview.intent_id || '',
        mealTitle: preview.meal_name || preview.meal_code || '当前餐次',
        amountText: yuan(preview.amount_cents),
        businessDate: preview.business_date || '—',
        existingText: preview.existing_count + ' 次',
        existingNote,
      } : null,
      ssConsumptionView: consumption ? helpers.paymentResultView(consumption) : null,
      ssMessage: s.message || '',
      ssNotice: s.notice || '',
      ssUnavailableCode: s.unavailableCode || '',
      ssBusy: !!s.busy,
      ssUnavailableTitle: title,
      ssUnavailableSub: sub,
      ssShowClosedHint: closed,
      ssShowSuspendedHint: suspended,
    });
  },
});