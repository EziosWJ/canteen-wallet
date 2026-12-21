#include "meal_time.h"

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <time.h>

#include "esp_log.h"
#include "esp_netif_sntp.h"
#include "esp_netif.h"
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

typedef struct {
    int start_hour;
    int end_hour;
} meal_window_t;

/* 时段按 [start, end) 判断（整点小时，UTC+8） */
static const meal_window_t s_windows[] = {
    {CONFIG_CANTEEN_MEAL_BREAKFAST_START_HOUR, CONFIG_CANTEEN_MEAL_BREAKFAST_END_HOUR},
    {CONFIG_CANTEEN_MEAL_LUNCH_START_HOUR, CONFIG_CANTEEN_MEAL_LUNCH_END_HOUR},
    {CONFIG_CANTEEN_MEAL_DINNER_START_HOUR, CONFIG_CANTEEN_MEAL_DINNER_END_HOUR},
};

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

static bool in_window(int64_t sec_of_day, int start_hour, int end_hour)
{
    int64_t start = (int64_t)start_hour * 3600;
    int64_t end = (int64_t)end_hour * 3600;
    if (start == end) {
        return false;
    }
    if (start < end) {
        return sec_of_day >= start && sec_of_day < end;
    }
    /* 跨午夜时段，例如 22:00-02:00 */
    return sec_of_day >= start || sec_of_day < end;
}

bool meal_time_is_allowed(void)
{
    int64_t sec_of_day = local_seconds_of_day();
    if (sec_of_day < 0) {
        /* 尚未校时：无法判断，不拦截，由服务端按其规则处理 */
        return true;
    }

    for (size_t i = 0; i < sizeof(s_windows) / sizeof(s_windows[0]); i++) {
        if (in_window(sec_of_day, s_windows[i].start_hour, s_windows[i].end_hour)) {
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
    size_t off = 0;
    int n = snprintf(buf, size, "供餐时间");
    if (n < 0 || (size_t)n >= size) {
        buf[0] = '\0';
        return;
    }
    off = (size_t)n;

    for (size_t i = 0; i < sizeof(s_windows) / sizeof(s_windows[0]); i++) {
        int start = s_windows[i].start_hour % 24;
        int end = s_windows[i].end_hour % 24;
        char start_buf[16];
        char end_buf[16];
        snprintf(start_buf, sizeof(start_buf), "%02d:00", start);
        snprintf(end_buf, sizeof(end_buf), "%02d:00", end);
        n = snprintf(buf + off, size - off, " %s-%s", start_buf, end_buf);
        if (n < 0 || (size_t)n >= size - off) {
            break;
        }
        off += (size_t)n;
    }
}
