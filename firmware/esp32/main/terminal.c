#include "terminal.h"

#include <stdio.h>
#include <string.h>

#include "cJSON.h"
#include "esp_crt_bundle.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "sdkconfig.h"

#include "meal_time.h"
#include "player.h"
#include "status_led.h"
#include "terminal_config.h"
#include "wifi_prov.h"

#define TERMINAL_SCAN_PATH "/api/v1/terminal/scan"
#define TERMINAL_HEARTBEAT_PATH "/api/v1/terminal/heartbeat"
#define TERMINAL_PENDING_PATH "/api/v1/terminal/pending/"

#define TERMINAL_TOKEN_MAX 128
/* 扫码管理码：清除 WiFi 凭证并重启进入配网模式（外壳封装、BOOT 键不可及时使用） */
#define TERMINAL_PROV_RESET_CODE "wifi_reset"
#define TERMINAL_QUEUE_DEPTH 4
#define TERMINAL_RESP_MAX 1024
#define TERMINAL_PENDING_ID_MAX 64
#define TERMINAL_PENDING_MAX 4

#define TERMINAL_SCAN_TIMEOUT_MS 10000
#define TERMINAL_HEARTBEAT_TIMEOUT_MS 10000
#define TERMINAL_HEARTBEAT_INTERVAL_MS 10000
#define TERMINAL_HEARTBEAT_RETRY_MS 5000
/* 复用 HTTP/TLS 长连接，避免每次心跳/轮询都重新握手 */
#define TERMINAL_HTTP_KEEPALIVE_IDLE_S 5
#define TERMINAL_HTTP_KEEPALIVE_INTERVAL_S 2
#define TERMINAL_HTTP_KEEPALIVE_COUNT 3

/* 待确认请求：有新请求立即查询一次，等待确认期间每 400 ms 复查最终状态。
 * 状态查询走保活连接，单次请求只有一次 RTT，不再有轮询间隙的握手开销。 */
#define TERMINAL_PENDING_QUERY_INTERVAL_MS 400
#define TERMINAL_PENDING_QUERY_TIMEOUT_MS 8000
#define TERMINAL_PENDING_MAX_DURATION_US (10 * 60 * 1000 * 1000LL)

#define TERMINAL_SCAN_TASK_STACK 8192
#define TERMINAL_HEARTBEAT_TASK_STACK 8192
#define TERMINAL_PENDING_TASK_STACK 8192
#define TERMINAL_SCAN_TASK_PRIO 6
#define TERMINAL_HEARTBEAT_TASK_PRIO 5
#define TERMINAL_PENDING_TASK_PRIO 4

/* Kconfig 未生成时保持静默，方便在旧配置下编译 */
#ifndef CONFIG_CANTEEN_VOICE_TRACK_SUCCESS
#define CONFIG_CANTEEN_VOICE_TRACK_SUCCESS 0
#endif
#ifndef CONFIG_CANTEEN_VOICE_TRACK_FAILED
#define CONFIG_CANTEEN_VOICE_TRACK_FAILED 0
#endif
#ifndef CONFIG_CANTEEN_VOICE_TRACK_FAILED_OTHER
#define CONFIG_CANTEEN_VOICE_TRACK_FAILED_OTHER 0
#endif
#ifndef CONFIG_CANTEEN_VOICE_TRACK_PENDING
#define CONFIG_CANTEEN_VOICE_TRACK_PENDING 0
#endif
#ifndef CONFIG_CANTEEN_VOICE_TRACK_UNCONFIRMED
#define CONFIG_CANTEEN_VOICE_TRACK_UNCONFIRMED 0
#endif
#ifndef CONFIG_CANTEEN_VOICE_TRACK_NOT_MEAL_TIME
#define CONFIG_CANTEEN_VOICE_TRACK_NOT_MEAL_TIME 0
#endif

static const char *TAG = "terminal";

typedef enum {
    TERMINAL_RESULT_SUCCESS = 0,
    TERMINAL_RESULT_FAILED,
    TERMINAL_RESULT_FAILED_OTHER,
    TERMINAL_RESULT_PENDING,
    TERMINAL_RESULT_UNCONFIRMED,
    TERMINAL_RESULT_NOT_MEAL_TIME,
} terminal_result_t;

typedef struct {
    uint16_t len;
    char token[TERMINAL_TOKEN_MAX + 1];
} scan_item_t;

typedef struct {
    char data[TERMINAL_RESP_MAX];
    size_t len;
    bool overflow;
} http_resp_t;

/* 每个调用方复用一个 HTTP 客户端和 TLS 长连接 */
typedef struct {
    esp_http_client_handle_t client;
    http_resp_t resp;
} terminal_http_session_t;

typedef struct {
    bool active;
    int64_t started_us;
    char id[TERMINAL_PENDING_ID_MAX + 1];
} pending_item_t;

static QueueHandle_t s_scan_queue;
static long long s_last_transaction_id = -1;
static portMUX_TYPE s_txid_lock = portMUX_INITIALIZER_UNLOCKED;

static pending_item_t s_pending_items[TERMINAL_PENDING_MAX];
static SemaphoreHandle_t s_pending_lock;
/* 新登记待确认请求时唤醒查询任务，使其立即进行第一次查询 */
static SemaphoreHandle_t s_pending_wake;

/*
 * 扫码与心跳共用同一个长连接（心跳每 10 秒发送一次，可保持连接不被服务端空闲关闭），
 * 用 s_main_http_lock 串行化；待确认查询单独使用一个连接，避免轮询阻塞扫码和心跳。
 */
static terminal_http_session_t s_main_http;
static terminal_http_session_t s_pending_http;
static SemaphoreHandle_t s_main_http_lock;

/* 最近一次扫码事件快照：上报任务写、显示任务读 */
static terminal_snapshot_t s_snapshot;
static uint32_t s_snapshot_seq;
static portMUX_TYPE s_snapshot_lock = portMUX_INITIALIZER_UNLOCKED;

/* 按 UTF-8 字符边界截断，避免显示屏把汉字画成半个字符 */
static void copy_utf8(char *dst, size_t size, const char *src)
{
    if (size == 0) {
        return;
    }
    if (src == NULL) {
        dst[0] = '\0';
        return;
    }

    size_t len = strlen(src);
    if (len >= size) {
        len = size - 1;
        while (len > 0 && ((unsigned char)src[len] & 0xC0) == 0x80) {
            len--;
        }
    }
    memcpy(dst, src, len);
    dst[len] = '\0';
}

static void snapshot_event(terminal_event_t event, int http_status, const char *code,
                           const char *message, const char *employee_name,
                           const char *meal_name, const char *transaction_no,
                           long long amount_cents, const char *token_tail)
{
    terminal_snapshot_t snap = {
        .event = event,
        .http_status = http_status,
        .amount_cents = amount_cents,
    };
    copy_utf8(snap.code, sizeof(snap.code), code);
    copy_utf8(snap.message, sizeof(snap.message), message);
    copy_utf8(snap.employee_name, sizeof(snap.employee_name), employee_name);
    copy_utf8(snap.meal_name, sizeof(snap.meal_name), meal_name);
    copy_utf8(snap.transaction_no, sizeof(snap.transaction_no), transaction_no);
    copy_utf8(snap.token_tail, sizeof(snap.token_tail), token_tail);

    portENTER_CRITICAL(&s_snapshot_lock);
    s_snapshot = snap;
    s_snapshot.seq = ++s_snapshot_seq;
    s_snapshot.updated_us = esp_timer_get_time();
    portEXIT_CRITICAL(&s_snapshot_lock);
}

bool terminal_get_snapshot(terminal_snapshot_t *out)
{
    if (out == NULL) {
        return false;
    }

    portENTER_CRITICAL(&s_snapshot_lock);
    *out = s_snapshot;
    portEXIT_CRITICAL(&s_snapshot_lock);

    return out->event != TERMINAL_EVENT_NONE;
}

static void terminal_feedback(terminal_result_t result, bool play_voice)
{
    switch (result) {
    case TERMINAL_RESULT_SUCCESS:
        status_led_show_result(STATUS_LED_RESULT_SUCCESS);
        if (play_voice) {
            player_play_track(CONFIG_CANTEEN_VOICE_TRACK_SUCCESS);
        }
        break;
    case TERMINAL_RESULT_FAILED:
        status_led_show_result(STATUS_LED_RESULT_FAILED);
        if (play_voice) {
            player_play_track(CONFIG_CANTEEN_VOICE_TRACK_FAILED);
        }
        break;
    case TERMINAL_RESULT_FAILED_OTHER:
        status_led_show_result(STATUS_LED_RESULT_FAILED);
        if (play_voice) {
            player_play_track(CONFIG_CANTEEN_VOICE_TRACK_FAILED_OTHER);
        }
        break;
    case TERMINAL_RESULT_PENDING:
        status_led_show_result(STATUS_LED_RESULT_PENDING);
        if (play_voice) {
            player_play_track(CONFIG_CANTEEN_VOICE_TRACK_PENDING);
        }
        break;
    case TERMINAL_RESULT_UNCONFIRMED:
    default:
        status_led_show_result(STATUS_LED_RESULT_UNCONFIRMED);
        if (play_voice) {
            player_play_track(CONFIG_CANTEEN_VOICE_TRACK_UNCONFIRMED);
        }
        break;
    case TERMINAL_RESULT_NOT_MEAL_TIME:
        status_led_show_result(STATUS_LED_RESULT_NOT_MEAL_TIME);
        if (play_voice) {
            player_play_track(CONFIG_CANTEEN_VOICE_TRACK_NOT_MEAL_TIME);
        }
        break;
    }
}

/*
 * FAILED 只有余额不足才播报“余额不足”曲目；无效就餐码、就餐码过期、无可用餐次等
 * 其它失败原因播报通用失败曲目，避免误导用户以为余额不够。
 */
static bool is_insufficient_funds(const char *code, const char *message)
{
    if (code != NULL && strcmp(code, "INSUFFICIENT_FUNDS") == 0) {
        return true;
    }
    return message != NULL && strstr(message, "余额不足") != NULL;
}

static terminal_result_t failed_result_from(const char *code, const char *message)
{
    return is_insufficient_funds(code, message) ? TERMINAL_RESULT_FAILED
                                                : TERMINAL_RESULT_FAILED_OTHER;
}

/* 只转义 JSON 字符串必需的字符；token 正常情况下是 ASCII */
static bool json_escape(const char *src, char *dst, size_t dst_size)
{
    size_t out = 0;
    for (const unsigned char *p = (const unsigned char *)src; *p != '\0'; p++) {
        const char *rep = NULL;
        char tmp[8];
        if (*p == '"') {
            rep = "\\\"";
        } else if (*p == '\\') {
            rep = "\\\\";
        } else if (*p < 0x20) {
            snprintf(tmp, sizeof(tmp), "\\u%04x", *p);
            rep = tmp;
        }

        size_t len = (rep != NULL) ? strlen(rep) : 1;
        if (out + len >= dst_size) {
            return false;
        }
        if (rep != NULL) {
            memcpy(dst + out, rep, len);
        } else {
            dst[out] = (char)*p;
        }
        out += len;
    }
    dst[out] = '\0';
    return true;
}

static esp_err_t http_event_handler(esp_http_client_event_t *evt)
{
    http_resp_t *resp = (http_resp_t *)evt->user_data;
    if (evt->event_id != HTTP_EVENT_ON_DATA || resp == NULL || evt->data_len <= 0) {
        return ESP_OK;
    }

    size_t len = (size_t)evt->data_len;
    if (resp->len + len < sizeof(resp->data)) {
        memcpy(resp->data + resp->len, evt->data, len);
        resp->len += len;
        resp->data[resp->len] = '\0';
    } else {
        resp->overflow = true;
    }
    return ESP_OK;
}

static void terminal_http_session_close(terminal_http_session_t *session)
{
    if (session->client != NULL) {
        esp_http_client_cleanup(session->client);
        session->client = NULL;
    }
}

static esp_err_t terminal_http_session_create(terminal_http_session_t *session, const char *url,
                                              int timeout_ms)
{
    esp_http_client_config_t config = {
        .url = url,
        .timeout_ms = timeout_ms,
        .event_handler = http_event_handler,
        .user_data = &session->resp,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .disable_auto_redirect = true,
        .keep_alive_enable = true,
        .keep_alive_idle = TERMINAL_HTTP_KEEPALIVE_IDLE_S,
        .keep_alive_interval = TERMINAL_HTTP_KEEPALIVE_INTERVAL_S,
        .keep_alive_count = TERMINAL_HTTP_KEEPALIVE_COUNT,
    };
    session->client = esp_http_client_init(&config);
    return (session->client != NULL) ? ESP_OK : ESP_ERR_NO_MEM;
}

/* 连接失效（如服务端关闭空闲长连接）时释放，下一次请求会重新建立 TCP/TLS 连接 */
static bool terminal_http_error_is_stale_connection(esp_err_t err)
{
    return err == ESP_ERR_HTTP_CONNECTION_CLOSED || err == ESP_ERR_HTTP_FETCH_HEADER ||
           err == ESP_ERR_HTTP_WRITE_DATA || err == ESP_ERR_HTTP_CONNECT || err == ESP_FAIL;
}

/* 复用 session 的长连接发送请求；仅幂等请求在长连接失效时自动重建并重试一次 */
static esp_err_t terminal_http_session_send(terminal_http_session_t *session,
                                            esp_http_client_method_t method, const char *path,
                                            const char *body, int timeout_ms, bool retry,
                                            int *http_status, http_resp_t *resp)
{
    terminal_config_t cfg;
    terminal_config_get(&cfg);
    if (!terminal_config_is_complete(&cfg)) {
        return ESP_ERR_INVALID_STATE;
    }

    char url[TERMINAL_URL_MAX + 128];
    int n = snprintf(url, sizeof(url), "%s%s", cfg.base_url, path);
    if (n < 0 || (size_t)n >= sizeof(url)) {
        return ESP_ERR_INVALID_SIZE;
    }

    char auth[TERMINAL_KEY_MAX + 8];
    n = snprintf(auth, sizeof(auth), "Bearer %s", cfg.key);
    if (n < 0 || (size_t)n >= sizeof(auth)) {
        return ESP_ERR_INVALID_SIZE;
    }

    if (http_status != NULL) {
        *http_status = 0;
    }

    int max_attempts = retry ? 2 : 1;
    esp_err_t err = ESP_FAIL;
    for (int attempt = 0; attempt < max_attempts; attempt++) {
        if (session->client == NULL) {
            err = terminal_http_session_create(session, url, timeout_ms);
            if (err != ESP_OK) {
                return err;
            }
        }

        session->resp.len = 0;
        session->resp.overflow = false;
        session->resp.data[0] = '\0';

        err = esp_http_client_set_url(session->client, url);
        if (err == ESP_OK) {
            err = esp_http_client_set_timeout_ms(session->client, timeout_ms);
        }
        if (err == ESP_OK) {
            err = esp_http_client_set_method(session->client, method);
        }
        if (err == ESP_OK) {
            err = esp_http_client_set_header(session->client, "Authorization", auth);
        }
        if (err == ESP_OK) {
            if (body != NULL) {
                err = esp_http_client_set_header(session->client, "Content-Type",
                                                 "application/json");
                if (err == ESP_OK) {
                    err = esp_http_client_set_post_field(session->client, body, (int)strlen(body));
                }
            } else {
                /* 未设置 Content-Type 时删除会返回 ESP_ERR_NOT_FOUND，属正常情况 */
                err = esp_http_client_set_post_field(session->client, NULL, 0);
                if (err == ESP_ERR_NOT_FOUND) {
                    err = ESP_OK;
                }
            }
        }
        if (err == ESP_OK) {
            err = esp_http_client_perform(session->client);
        }
        if (err == ESP_OK) {
            if (http_status != NULL) {
                *http_status = esp_http_client_get_status_code(session->client);
            }
            if (resp != NULL) {
                *resp = session->resp;
            }
            return ESP_OK;
        }

        bool retryable = retry && attempt + 1 < max_attempts &&
                         terminal_http_error_is_stale_connection(err);
        ESP_LOGD(TAG, "HTTP %s %s failed (%s), closing connection%s",
                 (method == HTTP_METHOD_POST) ? "POST" : "GET", path, esp_err_to_name(err),
                 retryable ? ", retrying once" : "");
        terminal_http_session_close(session);
        if (!retryable) {
            break;
        }
    }
    return err;
}

static esp_err_t terminal_http_post(terminal_http_session_t *session, const char *path,
                                    const char *body, int timeout_ms, bool retry,
                                    int *http_status, http_resp_t *resp)
{
    return terminal_http_session_send(session, HTTP_METHOD_POST, path, body, timeout_ms, retry,
                                      http_status, resp);
}

static esp_err_t terminal_http_get(terminal_http_session_t *session, const char *path,
                                   int timeout_ms, bool retry, int *http_status,
                                   http_resp_t *resp)
{
    return terminal_http_session_send(session, HTTP_METHOD_GET, path, NULL, timeout_ms, retry,
                                      http_status, resp);
}

static const char *json_string(const cJSON *root, const char *name)
{
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(root, name);
    return (cJSON_IsString(item) && item->valuestring != NULL) ? item->valuestring : NULL;
}

static long long json_int(const cJSON *root, const char *name, long long fallback)
{
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(root, name);
    return cJSON_IsNumber(item) ? (long long)item->valuedouble : fallback;
}

static bool json_true(const cJSON *root, const char *name)
{
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(root, name);
    return cJSON_IsTrue(item);
}

static const char *or_dash(const char *s)
{
    return (s != NULL && s[0] != '\0') ? s : "-";
}

static void pending_track(const char *id)
{
    size_t len = strlen(id);
    if (len > TERMINAL_PENDING_ID_MAX) {
        ESP_LOGW(TAG, "pending id is %u bytes (limit %d), final result polling disabled",
                 (unsigned)len, TERMINAL_PENDING_ID_MAX);
        return;
    }

    int slot = -1;
    int oldest = 0;

    xSemaphoreTake(s_pending_lock, portMAX_DELAY);
    for (int i = 0; i < TERMINAL_PENDING_MAX; i++) {
        if (!s_pending_items[i].active) {
            if (slot < 0) {
                slot = i;
            }
        } else if (strcmp(s_pending_items[i].id, id) == 0) {
            /* 重复扫码返回同一个待确认请求：不重复跟踪 */
            xSemaphoreGive(s_pending_lock);
            return;
        } else if (s_pending_items[i].started_us < s_pending_items[oldest].started_us) {
            oldest = i;
        }
    }

    if (slot < 0) {
        /* 队列满：放弃跟踪最久的一条，避免新的扫码拿不到最终结果 */
        slot = oldest;
        ESP_LOGW(TAG, "pending queue full, stop polling %s", s_pending_items[slot].id);
    }

    s_pending_items[slot].active = true;
    s_pending_items[slot].started_us = esp_timer_get_time();
    memcpy(s_pending_items[slot].id, id, len + 1);
    xSemaphoreGive(s_pending_lock);

    /* 立即唤醒查询任务做第一次查询，不等轮询间隔 */
    if (s_pending_wake != NULL) {
        xSemaphoreGive(s_pending_wake);
    }

    ESP_LOGI(TAG, "polling pending %s every %d ms", id, TERMINAL_PENDING_QUERY_INTERVAL_MS);
}

static void pending_untrack(const char *id)
{
    xSemaphoreTake(s_pending_lock, portMAX_DELAY);
    for (int i = 0; i < TERMINAL_PENDING_MAX; i++) {
        if (s_pending_items[i].active && strcmp(s_pending_items[i].id, id) == 0) {
            s_pending_items[i].active = false;
            break;
        }
    }
    xSemaphoreGive(s_pending_lock);
}

/* 查询单个待确认请求；拿到 SUCCESS/FAILED 后停止跟踪并播报最终结果 */
static void pending_query(const char *id)
{
    char path[TERMINAL_PENDING_ID_MAX + 48];
    int n = snprintf(path, sizeof(path), TERMINAL_PENDING_PATH "%s", id);
    if (n < 0 || (size_t)n >= sizeof(path)) {
        pending_untrack(id);
        return;
    }

    int http_status = 0;
    http_resp_t resp;
    esp_err_t err = terminal_http_get(&s_pending_http, path, TERMINAL_PENDING_QUERY_TIMEOUT_MS,
                                      true, &http_status, &resp);
    if (err != ESP_OK) {
        ESP_LOGD(TAG, "pending %s: query failed (%s), will retry", id, esp_err_to_name(err));
        return;
    }
    if (http_status != 200) {
        ESP_LOGW(TAG, "pending %s: HTTP %d, will retry", id, http_status);
        return;
    }

    cJSON *root = resp.data[0] != '\0' ? cJSON_Parse(resp.data) : NULL;
    if (root == NULL) {
        ESP_LOGW(TAG, "pending %s: invalid JSON response, will retry", id);
        return;
    }

    const char *status = json_string(root, "status");
    const char *code = json_string(root, "code");
    const char *message = json_string(root, "message");

    if (status != NULL && strcmp(status, "SUCCESS") == 0) {
        long long txid = json_int(root, "transaction_id", -1);
        ESP_LOGI(TAG,
                 "pending %s confirmed: SUCCESS code=%s amount=%lld tx=%lld employee=%s meal=%s "
                 "transaction_no=%s message=%s",
                 id, or_dash(code), json_int(root, "amount_cents", -1), txid,
                 or_dash(json_string(root, "employee_name")),
                 or_dash(json_string(root, "meal_name")),
                 or_dash(json_string(root, "transaction_no")), or_dash(message));

        if (txid >= 0) {
            portENTER_CRITICAL(&s_txid_lock);
            s_last_transaction_id = txid;
            portEXIT_CRITICAL(&s_txid_lock);
        }
        pending_untrack(id);
        snapshot_event(TERMINAL_EVENT_SUCCESS, http_status, code, message,
                       json_string(root, "employee_name"), json_string(root, "meal_name"),
                       json_string(root, "transaction_no"),
                       json_int(root, "amount_cents", -1), NULL);
        terminal_feedback(TERMINAL_RESULT_SUCCESS, true);
    } else if (status != NULL && strcmp(status, "FAILED") == 0) {
        ESP_LOGW(TAG, "pending %s finished: FAILED code=%s message=%s", id, or_dash(code),
                 or_dash(message));
        pending_untrack(id);
        snapshot_event(TERMINAL_EVENT_FAILED, http_status, code, message, NULL, NULL, NULL,
                       json_int(root, "amount_cents", -1), NULL);
        terminal_feedback(failed_result_from(code, message), true);
    } else if (status != NULL && strcmp(status, "PENDING") == 0) {
        ESP_LOGD(TAG, "pending %s still waiting for employee confirmation", id);
    } else {
        ESP_LOGW(TAG, "pending %s: unknown status=%s, will retry", id, or_dash(status));
    }

    cJSON_Delete(root);
}

static void terminal_pending_task(void *arg)
{
    (void)arg;

    char current[TERMINAL_PENDING_MAX][TERMINAL_PENDING_ID_MAX + 1];

    while (1) {
        if (!wifi_prov_is_connected()) {
            vTaskDelay(pdMS_TO_TICKS(200));
            continue;
        }
        terminal_config_t cfg;
        terminal_config_get(&cfg);
        if (!terminal_config_is_complete(&cfg)) {
            vTaskDelay(pdMS_TO_TICKS(200));
            continue;
        }

        /* HTTP 请求不持锁：只把当前要查询的编号拷出来 */
        int count = 0;
        xSemaphoreTake(s_pending_lock, portMAX_DELAY);
        for (int i = 0; i < TERMINAL_PENDING_MAX; i++) {
            if (!s_pending_items[i].active) {
                continue;
            }
            if (esp_timer_get_time() - s_pending_items[i].started_us >
                TERMINAL_PENDING_MAX_DURATION_US) {
                ESP_LOGW(TAG, "pending %s: no final result after %d s, stop polling (check phone)",
                         s_pending_items[i].id, TERMINAL_PENDING_MAX_DURATION_US / 1000000);
                s_pending_items[i].active = false;
                continue;
            }
            memcpy(current[count], s_pending_items[i].id, sizeof(current[count]));
            count++;
        }
        xSemaphoreGive(s_pending_lock);

        for (int i = 0; i < count; i++) {
            pending_query(current[i]);
        }

        /* 跟踪中的请求：短间隔复查；空闲：等新待确认请求唤醒，或每秒醒来重试 */
        TickType_t wait_ticks = pdMS_TO_TICKS(count > 0 ? TERMINAL_PENDING_QUERY_INTERVAL_MS : 1000);
        xSemaphoreTake(s_pending_wake, wait_ticks);
    }
}

static void handle_scan_response(int http_status, const http_resp_t *resp)
{
    cJSON *root = NULL;
    if (!resp->overflow && resp->data[0] != '\0') {
        root = cJSON_Parse(resp->data);
    }

    /* 必须先判断 HTTP 状态，再解析业务 status */
    if (http_status != 200) {
        const char *code = root != NULL ? json_string(root, "code") : NULL;
        const char *message = root != NULL ? json_string(root, "message") : NULL;
        if (http_status == 401) {
            ESP_LOGE(TAG, "scan rejected: HTTP 401, check terminal key or whether the terminal is disabled");
        } else {
            ESP_LOGW(TAG, "scan failed: HTTP %d code=%s message=%s", http_status,
                     or_dash(code), or_dash(message));
        }
        if (root == NULL) {
            ESP_LOGW(TAG, "scan error response is not valid JSON");
        }
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, http_status, code, message, NULL, NULL, NULL,
                       -1, NULL);
        terminal_feedback(TERMINAL_RESULT_UNCONFIRMED, true);
        cJSON_Delete(root);
        return;
    }

    if (root == NULL) {
        ESP_LOGW(TAG, "scan result unconfirmed: invalid or oversized JSON");
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, http_status, NULL, "响应解析失败", NULL, NULL,
                       NULL, -1, NULL);
        terminal_feedback(TERMINAL_RESULT_UNCONFIRMED, true);
        return;
    }

    const char *status = json_string(root, "status");
    const char *code = json_string(root, "code");
    const char *message = json_string(root, "message");
    long long amount = json_int(root, "amount_cents", -1);

    if (status != NULL && strcmp(status, "SUCCESS") == 0) {
        long long txid = json_int(root, "transaction_id", -1);
        bool replayed = json_true(root, "replayed");
        bool duplicate_trigger = json_true(root, "duplicate_trigger");

        portENTER_CRITICAL(&s_txid_lock);
        bool duplicate = replayed || duplicate_trigger ||
                         (txid >= 0 && txid == s_last_transaction_id);
        if (txid >= 0) {
            s_last_transaction_id = txid;
        }
        portEXIT_CRITICAL(&s_txid_lock);

        ESP_LOGI(TAG,
                 "scan SUCCESS code=%s amount=%lld tx=%lld duplicate=%d employee=%s meal=%s "
                 "transaction_no=%s message=%s",
                 or_dash(code), amount, txid, duplicate ? 1 : 0,
                 or_dash(json_string(root, "employee_name")),
                 or_dash(json_string(root, "meal_name")),
                 or_dash(json_string(root, "transaction_no")), or_dash(message));
        snapshot_event(TERMINAL_EVENT_SUCCESS, http_status, code, message,
                       json_string(root, "employee_name"), json_string(root, "meal_name"),
                       json_string(root, "transaction_no"), amount, NULL);
        terminal_feedback(TERMINAL_RESULT_SUCCESS, !duplicate);
    } else if (status != NULL && strcmp(status, "FAILED") == 0) {
        ESP_LOGW(TAG, "scan FAILED code=%s message=%s", or_dash(code), or_dash(message));
        snapshot_event(TERMINAL_EVENT_FAILED, http_status, code, message, NULL, NULL, NULL, amount,
                       NULL);
        terminal_feedback(failed_result_from(code, message), true);
    } else if (status != NULL && strcmp(status, "PENDING") == 0) {
        const char *pending_id = json_string(root, "pending_id");
        ESP_LOGW(TAG,
                 "scan PENDING code=%s amount=%lld pending_id=%s expires_at=%s message=%s "
                 "(waiting for employee confirmation on phone)",
                 or_dash(code), amount, or_dash(pending_id),
                 or_dash(json_string(root, "expires_at")), or_dash(message));
        snapshot_event(TERMINAL_EVENT_PENDING, http_status, code, message, NULL, NULL, NULL, amount,
                       NULL);
        if (pending_id != NULL && pending_id[0] != '\0') {
            pending_track(pending_id);
        } else {
            ESP_LOGW(TAG, "PENDING without pending_id: cannot poll for the final result");
        }
        terminal_feedback(TERMINAL_RESULT_PENDING, true);
    } else {
        ESP_LOGW(TAG, "scan result unconfirmed: unknown status=%s code=%s",
                 or_dash(status), or_dash(code));
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, http_status, code, message, NULL, NULL, NULL,
                       amount, NULL);
        terminal_feedback(TERMINAL_RESULT_UNCONFIRMED, true);
    }

    cJSON_Delete(root);
}

static void terminal_process_scan(const char *token)
{
    /*
     * 非就餐时段本地拦截：不上报服务端，避免服务端失败结果（如“无可用餐次”）
     * 在本地按 FAILED 播报“余额不足”语音。尚未校时时 meal_time_is_allowed()
     * 返回 true，照常上报。
     */
    if (!meal_time_is_allowed()) {
        int hour = 0;
        int minute = 0;
        (void)meal_time_get_local(&hour, &minute);
        ESP_LOGW(TAG, "scan rejected: not in an open meal period (device time %02d:%02d, UTC+8)",
                 hour, minute);
        char schedule[160];
        meal_time_format_schedule(schedule, sizeof(schedule));
        snapshot_event(TERMINAL_EVENT_NOT_MEAL_TIME, 0, NULL, schedule, NULL, NULL, NULL, -1,
                       NULL);
        terminal_feedback(TERMINAL_RESULT_NOT_MEAL_TIME, true);
        return;
    }

    terminal_config_t cfg;
    terminal_config_get(&cfg);
    if (!terminal_config_is_complete(&cfg)) {
        ESP_LOGW(TAG, "scan dropped: terminal not configured, set server URL and key in provisioning page");
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, 0, NULL, "未配置服务端", NULL, NULL, NULL, -1,
                       NULL);
        status_led_show_result(STATUS_LED_RESULT_UNCONFIRMED);
        return;
    }

    /* 离线扫码不缓存、不补扣 */
    if (!wifi_prov_is_connected()) {
        ESP_LOGW(TAG, "scan result unconfirmed: WiFi offline");
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, 0, NULL, "WiFi 离线", NULL, NULL, NULL, -1,
                       NULL);
        terminal_feedback(TERMINAL_RESULT_UNCONFIRMED, true);
        return;
    }

    char escaped[TERMINAL_TOKEN_MAX * 2 + 1];
    if (!json_escape(token, escaped, sizeof(escaped))) {
        ESP_LOGW(TAG, "scan dropped: token escaping failed");
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, 0, NULL, "请求构造失败", NULL, NULL, NULL, -1,
                       NULL);
        status_led_show_result(STATUS_LED_RESULT_FAILED);
        return;
    }

    char body[TERMINAL_TOKEN_MAX * 2 + 32];
    int n = snprintf(body, sizeof(body), "{\"token\":\"%s\"}", escaped);
    if (n < 0 || (size_t)n >= sizeof(body)) {
        ESP_LOGW(TAG, "scan dropped: request body too long");
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, 0, NULL, "请求构造失败", NULL, NULL, NULL, -1,
                       NULL);
        status_led_show_result(STATUS_LED_RESULT_FAILED);
        return;
    }

    int http_status = 0;
    http_resp_t resp;
    int64_t started_us = esp_timer_get_time();
    xSemaphoreTake(s_main_http_lock, portMAX_DELAY);
    esp_err_t err = terminal_http_post(&s_main_http, TERMINAL_SCAN_PATH, body,
                                       TERMINAL_SCAN_TIMEOUT_MS, false, &http_status, &resp);
    xSemaphoreGive(s_main_http_lock);
    if (err != ESP_OK) {
        /* POST 超时可能发生在服务端扣款之后：只提示结果未确认，不自动重发 */
        ESP_LOGW(TAG,
                 "scan result unconfirmed: request failed (%s) after %lld ms, do not retry automatically",
                 esp_err_to_name(err), (long long)((esp_timer_get_time() - started_us) / 1000));
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, 0, NULL, "请求失败或超时", NULL, NULL, NULL, -1,
                       NULL);
        terminal_feedback(TERMINAL_RESULT_UNCONFIRMED, true);
        return;
    }

    handle_scan_response(http_status, &resp);
}

static void terminal_scan_task(void *arg)
{
    (void)arg;

    scan_item_t item;
    while (1) {
        if (xQueueReceive(s_scan_queue, &item, portMAX_DELAY) != pdTRUE) {
            continue;
        }
        terminal_process_scan(item.token);
    }
}

static bool is_prov_reset_code(const uint8_t *data, size_t len)
{
    const size_t code_len = sizeof(TERMINAL_PROV_RESET_CODE) - 1;
    return len == code_len && memcmp(data, TERMINAL_PROV_RESET_CODE, code_len) == 0;
}

/*
 * 在扫码接收任务上下文执行：清除 WiFi 凭证后重启，重启后自动开启配网热点。
 * 终端配置（服务端地址 / key）保留。清除失败时只提示红灯，设备继续运行。
 */
static void handle_prov_reset_code(void)
{
    ESP_LOGW(TAG, "admin code: erasing WiFi credentials and restarting into provisioning mode");
    esp_err_t err = wifi_prov_erase_credentials();
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "erase WiFi credentials failed: %s", esp_err_to_name(err));
        status_led_show_result(STATUS_LED_RESULT_FAILED);
        return;
    }
    vTaskDelay(pdMS_TO_TICKS(100));
    esp_restart();
}

void terminal_on_scan_frame(const uint8_t *data, size_t len, bool truncated, void *ctx)
{
    (void)ctx;

    if (truncated) {
        ESP_LOGW(TAG, "scan dropped: frame truncated");
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, 0, NULL, "扫码内容过长", NULL, NULL, NULL, -1,
                       NULL);
        status_led_show_result(STATUS_LED_RESULT_FAILED);
        return;
    }
    if (len == 0) {
        return;
    }
    if (is_prov_reset_code(data, len)) {
        handle_prov_reset_code();
        return;
    }
    if (len > TERMINAL_TOKEN_MAX) {
        ESP_LOGW(TAG, "scan dropped: %u bytes exceeds %d-byte token limit",
                 (unsigned)len, TERMINAL_TOKEN_MAX);
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, 0, NULL, "扫码内容过长", NULL, NULL, NULL, -1,
                       NULL);
        status_led_show_result(STATUS_LED_RESULT_FAILED);
        return;
    }
    if (len < 4 || memcmp(data, "pmt_", 4) != 0) {
        ESP_LOGW(TAG, "scan dropped: not a pmt_ meal code");
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, 0, NULL, "非就餐码", NULL, NULL, NULL, -1, NULL);
        status_led_show_result(STATUS_LED_RESULT_FAILED);
        return;
    }
    for (size_t i = 0; i < len; i++) {
        if (data[i] < 0x20 || data[i] == 0x7F) {
            ESP_LOGW(TAG, "scan dropped: contains control character");
            snapshot_event(TERMINAL_EVENT_UNCONFIRMED, 0, NULL, "扫码内容异常", NULL, NULL, NULL,
                           -1, NULL);
            status_led_show_result(STATUS_LED_RESULT_FAILED);
            return;
        }
    }

    if (s_scan_queue == NULL) {
        ESP_LOGW(TAG, "scan dropped: terminal client not started");
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, 0, NULL, "终端未启动", NULL, NULL, NULL, -1,
                       NULL);
        return;
    }

    scan_item_t item;
    item.len = (uint16_t)len;
    memcpy(item.token, data, len);
    item.token[len] = '\0';

    if (xQueueSend(s_scan_queue, &item, 0) != pdTRUE) {
        ESP_LOGW(TAG, "scan dropped: queue full");
        snapshot_event(TERMINAL_EVENT_UNCONFIRMED, 0, NULL, "请求队列已满", NULL, NULL, NULL, -1,
                       NULL);
        status_led_show_result(STATUS_LED_RESULT_UNCONFIRMED);
        return;
    }

    /* 让屏幕立即显示"已扫码、正在上报"，显示就餐码后 12 位 */
    const char *tail = item.token;
    size_t tail_len = strlen(tail);
    if (tail_len > 12) {
        tail += tail_len - 12;
    }
    snapshot_event(TERMINAL_EVENT_PROCESSING, 0, NULL, NULL, NULL, NULL, NULL, -1, tail);
}

/* 解析 "HH:MM"（服务端以 24:00 表示当日结束），成功写入当日分钟数 */
static bool parse_hhmm(const char *text, bool allow_end_of_day, int *out_minutes)
{
    if (text == NULL || strlen(text) != 5 || text[2] != ':') {
        return false;
    }
    for (int i = 0; i < 5; i++) {
        if (i != 2 && (text[i] < '0' || text[i] > '9')) {
            return false;
        }
    }
    int hour = (text[0] - '0') * 10 + (text[1] - '0');
    int minute = (text[3] - '0') * 10 + (text[4] - '0');
    if (minute > 59) {
        return false;
    }
    if (allow_end_of_day && hour == 24 && minute == 0) {
        *out_minutes = 1440;
        return true;
    }
    if (hour > 23) {
        return false;
    }
    *out_minutes = hour * 60 + minute;
    return true;
}

/*
 * 心跳响应携带后台当前餐次配置 meal_periods；解析后立即替换本地时段，
 * 使管理员修改餐次时间或暂停供应后设备在下次心跳（最多约 10 秒）生效。
 * 旧版服务端没有该字段、或数组无法解析时保持当前配置不变。
 */
static void terminal_apply_meal_periods(const cJSON *root)
{
    const cJSON *periods = cJSON_GetObjectItemCaseSensitive(root, "meal_periods");
    if (!cJSON_IsArray(periods)) {
        return;
    }

    meal_time_window_t windows[MEAL_TIME_MAX_WINDOWS];
    size_t enabled_count = 0;
    size_t parsed = 0;
    const cJSON *item = NULL;
    cJSON_ArrayForEach(item, periods) {
        if (!cJSON_IsObject(item)) {
            continue;
        }
        const char *start_text = json_string(item, "start_time");
        const char *end_text = json_string(item, "end_time");
        int start = 0;
        int end = 0;
        if (!parse_hhmm(start_text, false, &start) || !parse_hhmm(end_text, true, &end) ||
            start == end) {
            ESP_LOGW(TAG, "meal_periods: ignoring period with invalid time start=%s end=%s",
                     or_dash(start_text), or_dash(end_text));
            continue;
        }
        parsed++;
        if (!json_true(item, "enabled")) {
            continue;
        }
        if (enabled_count < MEAL_TIME_MAX_WINDOWS) {
            windows[enabled_count].start_minute = start;
            windows[enabled_count].end_minute = end;
            enabled_count++;
        }
    }

    if (parsed == 0) {
        return; /* 空数组或字段无效：保持当前配置 */
    }
    if (!meal_time_set_schedule(windows, enabled_count)) {
        ESP_LOGW(TAG, "meal_periods: failed to apply meal schedule");
    }
}

static esp_err_t terminal_send_heartbeat(int *http_status)
{
    char body[96];
    int n = snprintf(body, sizeof(body),
                     "{\"scanner_status\":\"READY\",\"voice_status\":\"%s\"}",
                     player_is_available() ? "READY" : "UNAVAILABLE");
    if (n < 0 || (size_t)n >= sizeof(body)) {
        return ESP_ERR_INVALID_SIZE;
    }

    http_resp_t resp;
    xSemaphoreTake(s_main_http_lock, portMAX_DELAY);
    esp_err_t err = terminal_http_post(&s_main_http, TERMINAL_HEARTBEAT_PATH, body,
                                       TERMINAL_HEARTBEAT_TIMEOUT_MS, true, http_status, &resp);
    xSemaphoreGive(s_main_http_lock);
    if (err != ESP_OK) {
        return err;
    }
    if (*http_status != 200) {
        return ESP_ERR_INVALID_RESPONSE;
    }

    cJSON *root = resp.data[0] != '\0' ? cJSON_Parse(resp.data) : NULL;
    bool ok = false;
    if (root != NULL) {
        const char *status = json_string(root, "status");
        ok = status != NULL && strcmp(status, "ok") == 0;
        if (ok) {
            terminal_apply_meal_periods(root);
        }
    }
    cJSON_Delete(root);

    return ok ? ESP_OK : ESP_ERR_INVALID_RESPONSE;
}

static void terminal_heartbeat_task(void *arg)
{
    (void)arg;

    bool was_connected = false;
    bool error_logged = false;
    int64_t next_send_us = 0;

    while (1) {
        if (!wifi_prov_is_connected()) {
            was_connected = false;
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }

        terminal_config_t cfg;
        terminal_config_get(&cfg);
        if (!terminal_config_is_complete(&cfg)) {
            if (!error_logged) {
                ESP_LOGW(TAG, "heartbeat skipped: terminal not configured");
                error_logged = true;
            }
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }

        int64_t now = esp_timer_get_time();
        if (!was_connected) {
            was_connected = true;
            next_send_us = 0;
            ESP_LOGI(TAG, "network up, sending heartbeat");
        }

        if (now >= next_send_us) {
            int http_status = 0;
            int64_t started_us = esp_timer_get_time();
            esp_err_t err = terminal_send_heartbeat(&http_status);
            int64_t elapsed_ms = (esp_timer_get_time() - started_us) / 1000;
            if (err == ESP_OK) {
                if (error_logged) {
                    ESP_LOGI(TAG, "heartbeat recovered in %lld ms", (long long)elapsed_ms);
                }
                error_logged = false;
                next_send_us = esp_timer_get_time() + TERMINAL_HEARTBEAT_INTERVAL_MS * 1000LL;
            } else {
                if (!error_logged) {
                    if (http_status == 401) {
                        ESP_LOGE(TAG, "heartbeat rejected: HTTP 401, check terminal key or whether the terminal is disabled");
                    } else if (http_status != 0) {
                        ESP_LOGW(TAG, "heartbeat rejected: HTTP %d after %lld ms", http_status,
                                 (long long)elapsed_ms);
                    } else {
                        ESP_LOGW(TAG, "heartbeat failed: %s after %lld ms", esp_err_to_name(err),
                                 (long long)elapsed_ms);
                    }
                    error_logged = true;
                }
                next_send_us = esp_timer_get_time() + TERMINAL_HEARTBEAT_RETRY_MS * 1000LL;
            }
        }

        vTaskDelay(pdMS_TO_TICKS(500));
    }
}

esp_err_t terminal_init(void)
{
    if (s_scan_queue == NULL) {
        s_scan_queue = xQueueCreate(TERMINAL_QUEUE_DEPTH, sizeof(scan_item_t));
        if (s_scan_queue == NULL) {
            return ESP_ERR_NO_MEM;
        }
    }

    if (s_pending_lock == NULL) {
        s_pending_lock = xSemaphoreCreateMutex();
        if (s_pending_lock == NULL) {
            return ESP_ERR_NO_MEM;
        }
    }

    if (s_main_http_lock == NULL) {
        s_main_http_lock = xSemaphoreCreateMutex();
        if (s_main_http_lock == NULL) {
            return ESP_ERR_NO_MEM;
        }
    }

    if (s_pending_wake == NULL) {
        s_pending_wake = xSemaphoreCreateBinary();
        if (s_pending_wake == NULL) {
            return ESP_ERR_NO_MEM;
        }
    }

    if (xTaskCreate(terminal_scan_task, "term_scan", TERMINAL_SCAN_TASK_STACK, NULL,
                    TERMINAL_SCAN_TASK_PRIO, NULL) != pdPASS) {
        return ESP_ERR_NO_MEM;
    }
    if (xTaskCreate(terminal_heartbeat_task, "term_hb", TERMINAL_HEARTBEAT_TASK_STACK, NULL,
                    TERMINAL_HEARTBEAT_TASK_PRIO, NULL) != pdPASS) {
        return ESP_ERR_NO_MEM;
    }
    if (xTaskCreate(terminal_pending_task, "term_pending", TERMINAL_PENDING_TASK_STACK, NULL,
                    TERMINAL_PENDING_TASK_PRIO, NULL) != pdPASS) {
        return ESP_ERR_NO_MEM;
    }

    ESP_LOGI(TAG, "terminal client started");
    return ESP_OK;
}
