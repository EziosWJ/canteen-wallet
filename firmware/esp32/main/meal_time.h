#pragma once

#include <stdbool.h>
#include <stddef.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief 启动 SNTP 校时（非阻塞）
 *
 * 需在 WiFi / esp_netif 初始化之后调用。联网后自动向配置的 NTP 服务器同步时间，
 * 用于本地判断当前是否在就餐时段。设备采用固定 UTC+8（北京时间）。
 */
esp_err_t meal_time_init(void);

/**
 * @brief 读取当前本地时间（UTC+8）
 *
 * @return false 表示尚未完成校时，hour / minute 保持不变
 */
bool meal_time_get_local(int *hour, int *minute);

/**
 * @brief 当前是否允许就餐扫码
 *
 * 在配置的早餐 / 午餐 / 晚餐任一窗口内返回 true（含开始时刻、不含结束时刻）。
 * 尚未完成校时时返回 true，不拦截，交给服务端判断。
 */
bool meal_time_is_allowed(void);

/**
 * @brief 格式化供餐时段文本，例如 "供餐时间 06:00-09:00 11:00-14:00 17:00-20:00"
 */
void meal_time_format_schedule(char *buf, size_t size);

#ifdef __cplusplus
}
#endif
