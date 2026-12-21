const { parseDate, dateTimeMinute, timeOfDay, yuan, text } = require('./format');

const TRANSACTION_LABELS = {
  CONSUME: '餐费消费',
  RECHARGE: '线下充值',
  RECHARGE_REVERSAL: '充值冲正',
  REFUND: '消费退款',
  BALANCE_ADJUSTMENT: '余额调整',
  BALANCE_WITHDRAWAL: '余额清退',
};

// 仅作静态兜底：历史快照可能缺少 meal_name，当前餐次配置不能代表历史扣款。
const MEAL_LABELS = { BREAKFAST: '早餐', LUNCH: '午餐', DINNER: '晚餐' };

function messageFor(error) {
  if (!error) return '请求失败，请稍后重试。';
  if (error.status === 0 || error.code === 'NETWORK') return '无法连接服务，请检查网络后重试。';
  switch (error.code) {
    case 'INVALID_CREDENTIALS': return '手机号或密码不正确，请重新输入。';
    case 'ACCOUNT_UNAVAILABLE': return '账户暂不可用，请联系管理员。';
    case 'PASSWORD_CHANGE_REQUIRED': return '请先修改临时密码。';
    case 'SERVICE_UNAVAILABLE': return '服务暂不可用，请稍后重试。';
    case 'REFRESH_TOO_SOON': return '就餐码更新过于频繁，请稍后再试。';
    case 'ENTRANCE_DISABLED': return '食堂已关闭就餐码消费，请改用其他消费模式。';
    default: return error.status === 404 ? '所需服务尚未开放，请稍后再试。' : (error.message || '请求失败，请稍后重试。');
  }
}

/** 就餐码页对网络错误和关闭入口使用更具体的提示。 */
function paymentErrorMessage(error) {
  if (!error) return '请求失败，请稍后重试。';
  if (error.code === 'NETWORK' || error.status === 0) return '手机暂时无法连接服务；当前就餐码在到期前仍可出示。';
  if (error.code === 'REFRESH_TOO_SOON') return '正在等待下一个就餐码。';
  if (error.code === 'ENTRANCE_DISABLED') return '食堂已关闭就餐码消费，请改用其他消费模式。';
  return error.message || '请求失败，请稍后重试。';
}

function statusInfo(status) {
  const active = status === 'ACTIVE';
  return {
    label: active ? '正常使用' : status === 'FROZEN' ? '已冻结' : '不可用',
    className: active ? 'status-good' : 'status-warn',
  };
}

function greeting() {
  const hour = new Date().getHours();
  if (hour < 11) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function mealLabel(meal) {
  return meal.meal_name || MEAL_LABELS[meal.meal_code] || meal.meal_code;
}

function slashDate(value) {
  return value ? value.replace(/-/g, '/') : '';
}

function dateTimeLabel(value) {
  return value ? dateTimeMinute(value) : '时间待确认';
}

function consumptionNumber(id) {
  if (typeof id !== 'number' || id <= 0) return '';
  const digits = String(Math.floor(id));
  return 'C' + ('0000000000' + digits).slice(-Math.max(10, digits.length));
}

function transactionSummary(item) {
  const meal = item.meal_snapshot;
  const date = meal ? slashDate(meal.business_date) : '';
  if (item.type === 'CONSUME' && meal) {
    return date ? mealLabel(meal) + ' · ' + date + ' ' + timeOfDay(item.created_at)
      : mealLabel(meal) + ' · ' + dateTimeLabel(item.created_at);
  }
  if (item.type === 'REFUND' && meal) {
    return date ? '原消费 · ' + mealLabel(meal) + ' · ' + date : '原消费 · ' + mealLabel(meal);
  }
  return dateTimeLabel(item.created_at);
}

function transactionCopyText(item) {
  const meal = item.meal_snapshot;
  const lines = [TRANSACTION_LABELS[item.type] || item.type];
  if (item.type === 'CONSUME' && meal) {
    lines.push('餐次：' + mealLabel(meal), '营业日期：' + meal.business_date);
  }
  if (item.type === 'REFUND' && meal) {
    lines.push('原消费餐次：' + mealLabel(meal), '原消费营业日期：' + meal.business_date);
  }
  lines.push(
    '发生时间：' + dateTimeLabel(item.created_at),
    '金额：' + (item.amount_cents > 0 ? '+' : '−') + yuan(Math.abs(item.amount_cents)),
    '余额：' + yuan(item.balance_after_cents),
  );
  if (item.type === 'CONSUME') {
    const number = consumptionNumber(item.id);
    lines.push(number ? '消费编号：' + number : '流水号：' + item.transaction_no);
  } else if (item.type === 'REFUND') {
    const number = consumptionNumber(item.related_transaction_id);
    lines.push(number ? '原消费编号：' + number : '流水号：' + item.transaction_no);
  } else {
    lines.push('流水号：' + item.transaction_no);
  }
  return lines.join('\n');
}

/** Precompute fields WXML can render directly. */
function transactionRow(item) {
  const positive = item.amount_cents > 0;
  return {
    id: item.id,
    title: TRANSACTION_LABELS[item.type] || item.type,
    summary: transactionSummary(item),
    amountText: (positive ? '+' : '−') + yuan(Math.abs(item.amount_cents)),
    positive,
    balanceText: '余额 ' + yuan(item.balance_after_cents),
    copyText: transactionCopyText(item),
  };
}

function paymentResultView(result) {
  if (!result) return null;
  return {
    amountText: yuan(result.amount_cents),
    mealText: result.meal_name || result.meal_code || '—',
    timeText: dateTimeMinute(result.occurred_at),
    consumptionNo: text(result.consumption_no) || text(result.transaction_id) || '—',
  };
}

function pendingExpired(result) {
  if (!result || !result.expires_at) return false;
  const deadline = parseDate(result.expires_at);
  return !!deadline && deadline.getTime() <= Date.now();
}

module.exports = {
  TRANSACTION_LABELS,
  MEAL_LABELS,
  messageFor,
  paymentErrorMessage,
  statusInfo,
  greeting,
  transactionRow,
  paymentResultView,
  pendingExpired,
};