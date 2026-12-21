#include "meal_time.h"

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#include "esp_log.h"
#include "esp_netif_sntp.h"
#include "esp_netif.h"
#include "freertos/FreeRTOS.h"
#include "sdkconfig.h"

/* 固定北京时间，不依赖 newlib 时区数据库 */
#define MEAL_TIME_UTC_OFFSET_SECONDS (8 * 3600)
/* 早于该时间视为尚未校时（2023-11-14T22:13:20Z） */
#define MEAL_TIME_VALID_EPOCH 1700000000LL
#define MEAL_TIME_DAY_SECONDS 86400

#ifndef CONFIG_CANTEEN_SNTP_SERVER
#define CONFIG_CANTEEN_SNTP_SERVER "ntp.aliyun.com"
#endif
#ifndef CONFIG_CANTEEN_MEAL_BREAKFAST_START_HOUR
#define CONFIG_CANTEEN_MEAL_BREAKFAST_START_HOUR 6
#endif
#ifndef CONFIG_CANTEEN_MEAL_BREAKFAST_END_HOUR
#define CONFIG_CANTEEN_MEAL_BREAKFAST_END_HOUR 9
#endif
#ifndef CONFIG_CANTEEN_MEAL_LUNCH_START_HOUR
#define CONFIG_CANTEEN_MEAL_LUNCH_START_HOUR 11
#endif
#ifndef CONFIG_CANTEEN_MEAL_LUNCH_END_HOUR
#define CONFIG_CANTEEN_MEAL_LUNCH_END_HOUR 14
#endif
#ifndef CONFIG_CANTEEN_MEAL_DINNER_START_HOUR
#define CONFIG_CANTEEN_MEAL_DINNER_START_HOUR 17
#endif
#ifndef CONFIG_CANTEEN_MEAL_DINNER_END_HOUR
#define CONFIG_CANTEEN_MEAL_DINNER_END_HOUR 20
#endif

static const char *TAG = "meal_time";

/*
 * 时段按 [start_minute, end_minute) 判断（UTC+8）。初始值是 Kconfig 默认时段，
 * 便于尚未从服务端同步时离线拦截；心跳任务收到服务端 meal_periods 后整体替换。
 * 心跳任务写，扫码与显示任务读，统一由 s_lock 保护。
 */
static meal_time_window_t s_windows[MEAL_TIME_MAX_WINDOWS] = {
    {CONFIG_CANTEEN_MEAL_BREAKFAST_START_HOUR * 60, CONFIG_CANTEEN_MEAL_BREAKFAST_END_HOUR * 60},
    {CONFIG_CANTEEN_MEAL_LUNCH_START_HOUR * 60, CONFIG_CANTEEN_MEAL_LUNCH_END_HOUR * 60},
    {CONFIG_CANTEEN_MEAL_DINNER_START_HOUR * 60, CONFIG_CANTEEN_MEAL_DINNER_END_HOUR * 60},
};
static size_t s_window_count = 3;
static bool s_remote_schedule;
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;

static void log_time_synced(struct timeval *tv)
{
    time_t local = (time_t)(tv->tv_sec + MEAL_TIME_UTC_OFFSET_SECONDS);
    struct tm tm;
    if (gmtime_r(&local, &tm) != NULL) {
        char buf[24];
        strftime(buf, sizeof(buf), "%Y-%m-%d %H:%M:%S", &tm);
        ESP_LOGI(TAG, "SNTP synced, local time %s (UTC+8)", buf);
    }
}

esp_err_t meal_time_init(void)
{
    static bool s_started = false;
    if (s_started) {
        return ESP_OK;
    }

    esp_err_t err = esp_netif_init();
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        ESP_LOGE(TAG, "esp_netif_init failed: %s", esp_err_to_name(err));
        return err;
    }

    esp_sntp_config_t config = ESP_NETIF_SNTP_DEFAULT_CONFIG(CONFIG_CANTEEN_SNTP_SERVER);
    config.sync_cb = log_time_synced;

    err = esp_netif_sntp_init(&config);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "SNTP init failed: %s", esp_err_to_name(err));
        return err;
    }

    s_started = true;
    ESP_LOGI(TAG, "SNTP started (%s), UTC+8", CONFIG_CANTEEN_SNTP_SERVER);
    return ESP_OK;
}

/* 返回自本地零时起的秒数；未校时返回 -1 */
static int64_t local_seconds_of_day(void)
{
    time_t now = time(NULL);
    if ((int64_t)now < MEAL_TIME_VALID_EPOCH) {
        return -1;
    }
    int64_t local = (int64_t)now + MEAL_TIME_UTC_OFFSET_SECONDS;
    return local % MEAL_TIME_DAY_SECONDS;
}

bool meal_time_get_local(int *hour, int *minute)
{
    int64_t sec_of_day = local_seconds_of_day();
    if (sec_of_day < 0) {
        return false;
    }
    if (hour != NULL) {
        *hour = (int)(sec_of_day / 3600);
    }
    if (minute != NULL) {
        *minute = (int)((sec_of_day % 3600) / 60);
    }
    return true;
}

static bool in_window(int minute_of_day, int start_minute, int end_minute)
{
    if (start_minute == end_minute) {
        return false;
    }
    if (start_minute < end_minute) {
        return minute_of_day >= start_minute && minute_of_day < end_minute;
    }
    /* 跨午夜时段，例如 22:00-02:00 */
    return minute_of_day >= start_minute || minute_of_day < end_minute;
}

bool meal_time_set_schedule(const meal_time_window_t *windows, size_t count)
{
    if (count > MEAL_TIME_MAX_WINDOWS || (count > 0 && windows == NULL)) {
        return false;
    }

    meal_time_window_t copy[MEAL_TIME_MAX_WINDOWS];
    for (size_t i = 0; i < count; i++) {
        if (windows[i].start_minute < 0 || windows[i].start_minute >= 1440 ||
            windows[i].end_minute <= 0 || windows[i].end_minute > 1440 ||
            windows[i].start_minute == windows[i].end_minute) {
            return false;
        }
        copy[i] = windows[i];
    }

    bool changed;
    portENTER_CRITICAL(&s_lock);
    changed = !s_remote_schedule || count != s_window_count ||
              (count > 0 && memcmp(copy, s_windows, count * sizeof(copy[0])) != 0);
    if (count > 0) {
        memcpy(s_windows, copy, count * sizeof(copy[0]));
    }
    s_window_count = count;
    s_remote_schedule = true;
    portEXIT_CRITICAL(&s_lock);

    if (changed) {
        char schedule[160];
        meal_time_format_schedule(schedule, sizeof(schedule));
        ESP_LOGI(TAG, "meal schedule updated from server: %s (%u open period(s))",
                 schedule, (unsigned)count);
    }
    return true;
}

bool meal_time_uses_remote_schedule(void)
{
    portENTER_CRITICAL(&s_lock);
    bool remote = s_remote_schedule;
    portEXIT_CRITICAL(&s_lock);
    return remote;
}

bool meal_time_is_allowed(void)
{
    int64_t sec_of_day = local_seconds_of_day();
    if (sec_of_day < 0) {
        /* 尚未校时：无法判断，不拦截，由服务端按其规则处理 */
        return true;
    }
    int minute_of_day = (int)(sec_of_day / 60);

    meal_time_window_t snapshot[MEAL_TIME_MAX_WINDOWS];
    portENTER_CRITICAL(&s_lock);
    size_t count = s_window_count;
    if (count > 0) {
        memcpy(snapshot, s_windows, count * sizeof(snapshot[0]));
    }
    portEXIT_CRITICAL(&s_lock);

    for (size_t i = 0; i < count; i++) {
        if (in_window(minute_of_day, snapshot[i].start_minute, snapshot[i].end_minute)) {
            return true;
        }
    }
    return false;
}

void meal_time_format_schedule(char *buf, size_t size)
{
    if (buf == NULL || size == 0) {
        return;
    }

    meal_time_window_t snapshot[MEAL_TIME_MAX_WINDOWS];
    portENTER_CRITICAL(&s_lock);
    size_t count = s_window_count;
    if (count > 0) {
        memcpy(snapshot, s_windows, count * sizeof(snapshot[0]));
    }
    portEXIT_CRITICAL(&s_lock);

    if (count == 0) {
        snprintf(buf, size, "食堂当前未开放供餐");
        return;
    }

    size_t off = 0;
    int n = snprintf(buf, size, "供餐时间");
    if (n < 0 || (size_t)n >= size) {
        buf[0] = '\0';
        return;
    }
    off = (size_t)n;

    for (size_t i = 0; i < count; i++) {
        n = snprintf(buf + off, size - off, " %02d:%02d-%02d:%02d",
                     snapshot[i].start_minute / 60, snapshot[i].start_minute % 60,
                     snapshot[i].end_minute / 60, snapshot[i].end_minute % 60);
        if (n < 0 || (size_t)n >= size - off) {
            break;
        }
        off += (size_t)n;
    }
}
