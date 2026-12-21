#pragma once

#include <stdbool.h>
#include <stddef.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* 服务端一次心跳最多下发的启用时段数 */
#define MEAL_TIME_MAX_WINDOWS 8

typedef struct {
    int start_minute; /* 当日分钟数，0..1439，包含 */
    int end_minute;   /* 当日分钟数，1..1440，不包含；小于 start 表示跨午夜 */
} meal_time_window_t;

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
 * @brief 用服务端下发的餐次配置替换本地时段
 *
 * 心跳任务收到服务端 meal_periods 后调用，成功后立即用于本地就餐时段判断。
 * 后台修改餐次时间或暂停供应后，设备在下次心跳（最多约 10 秒）自动生效。
 *
 * @param windows 已启用的时段数组，按分钟计，左闭右开
 * @param count   已启用时段数量；0 表示服务端暂停了全部餐次
 * @return true 已应用；false 参数无效，保留原配置
 */
bool meal_time_set_schedule(const meal_time_window_t *windows, size_t count);

/**
 * @brief 当前是否使用服务端下发的餐次配置
 *
 * false 表示尚未同步成功，仍使用固件 Kconfig 中的默认时段。
 */
bool meal_time_uses_remote_schedule(void);

/**
 * @brief 当前是否允许就餐扫码
 *
 * 在任一启用时段内返回 true（含开始时刻、不含结束时刻），全部餐次暂停时返回
 * false。尚未完成校时时返回 true，不拦截，交给服务端判断。
 */
bool meal_time_is_allowed(void);

/**
 * @brief 格式化当前供餐时段文本，例如 "供餐时间 06:00-09:00 11:00-14:00 17:00-20:00"
 *
 * 全部餐次暂停时输出 "食堂当前未开放供餐"。
 */
void meal_time_format_schedule(char *buf, size_t size);

#ifdef __cplusplus
}
#endif
