#include "redvec_cloud.h"

#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "cJSON.h"
#include "esp_app_desc.h"
#include "esp_crt_bundle.h"
#include "esp_event.h"
#include "esp_http_client.h"
#include "esp_https_ota.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_websocket_client.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static const char *TAG = "redvec_cloud";

static redvec_config_t s_cfg;
static redvec_cmd_cb_t s_on_cmd = NULL;
static redvec_state_cb_t s_get_out = NULL;
static esp_websocket_client_handle_t s_ws = NULL;
static esp_timer_handle_t s_reconnect_timer = NULL;
static uint32_t s_retry_ms = 2000;
static volatile bool s_ota_running = false;
static char s_ota_url[384];

static void ota_task(void *arg)
{
    ESP_LOGI(TAG, "Starting HTTPS OTA from %s", s_ota_url);

    esp_http_client_config_t http_cfg = {
        .url = s_ota_url,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .keep_alive_enable = true,
        .timeout_ms = 15000,
        .buffer_size = 4096,
        .buffer_size_tx = 2048,
        .max_redirection_count = 5,
    };

    esp_https_ota_config_t ota_cfg = {
        .http_config = &http_cfg,
    };

    esp_err_t ret = esp_https_ota(&ota_cfg);
    if (ret == ESP_OK) {
        ESP_LOGI(TAG, "OTA succeeded, rebooting into new firmware");
        vTaskDelay(pdMS_TO_TICKS(500));
        esp_restart();
    } else {
        ESP_LOGE(TAG, "OTA failed: %s", esp_err_to_name(ret));
    }

    s_ota_running = false;
    vTaskDelete(NULL);
}

static void trigger_ota_if_valid(const char *url, const char *version)
{
    if (!url || strncmp(url, "https://", 8) != 0) {
        return;
    }
    if (version && version[0] != '\0') {
        const esp_app_desc_t *app = esp_app_get_description();
        if (strcmp(app->version, version) == 0) {
            ESP_LOGI(TAG, "Firmware already at version %s, skipping OTA", version);
            return;
        }
    }
    if (s_ota_running) {
        ESP_LOGW(TAG, "OTA already in progress");
        return;
    }
    if (strlen(url) >= sizeof(s_ota_url)) {
        ESP_LOGE(TAG, "OTA URL too long");
        return;
    }
    snprintf(s_ota_url, sizeof(s_ota_url), "%s", url);
    s_ota_running = true;
    if (xTaskCreate(ota_task, "ota_task", 8192, NULL, 5, NULL) != pdPASS) {
        s_ota_running = false;
        ESP_LOGE(TAG, "Failed to create OTA task");
    }
}

static void send_json(const char *json)
{
    if (!s_ws || !esp_websocket_client_is_connected(s_ws)) {
        return;
    }
    esp_websocket_client_send_text(s_ws, json, (int)strlen(json), pdMS_TO_TICKS(2000));
}

void redvec_cloud_send_state(int out, const char *src)
{
    char buf[96];
    snprintf(buf, sizeof(buf), "{\"t\":\"state\",\"out\":%d,\"src\":\"%s\"}",
             out ? 1 : 0, src ? src : "btn");
    send_json(buf);
}

static void handle_ws_json(const char *data, int len)
{
    cJSON *root = cJSON_ParseWithLength(data, (size_t)len);
    if (!root) {
        return;
    }

    const cJSON *t = cJSON_GetObjectItemCaseSensitive(root, "t");
    if (cJSON_IsString(t) && t->valuestring) {
        if (strcmp(t->valuestring, "cmd") == 0) {
            const cJSON *out = cJSON_GetObjectItemCaseSensitive(root, "out");
            if (cJSON_IsNumber(out) && s_on_cmd) {
                s_on_cmd(out->valueint ? 1 : 0);
            }
        } else if (strcmp(t->valuestring, "ota") == 0) {
            const cJSON *url = cJSON_GetObjectItemCaseSensitive(root, "url");
            const cJSON *ver = cJSON_GetObjectItemCaseSensitive(root, "version");
            if (cJSON_IsString(url) && url->valuestring) {
                trigger_ota_if_valid(url->valuestring,
                                     cJSON_IsString(ver) ? ver->valuestring : NULL);
            }
        } else if (strcmp(t->valuestring, "sync") == 0) {
            const cJSON *ota = cJSON_GetObjectItemCaseSensitive(root, "ota");
            if (cJSON_IsObject(ota)) {
                const cJSON *url = cJSON_GetObjectItemCaseSensitive(ota, "url");
                const cJSON *ver = cJSON_GetObjectItemCaseSensitive(ota, "version");
                if (cJSON_IsString(url) && url->valuestring) {
                    trigger_ota_if_valid(url->valuestring,
                                         cJSON_IsString(ver) ? ver->valuestring : NULL);
                }
            }
        }
    }

    cJSON_Delete(root);
}

static void ws_event_handler(void *arg, esp_event_base_t base, int32_t event_id, void *event_data)
{
    esp_websocket_event_data_t *data = (esp_websocket_event_data_t *)event_data;
    switch (event_id) {
        case WEBSOCKET_EVENT_CONNECTED: {
            ESP_LOGI(TAG, "WebSocket connected");
            const esp_app_desc_t *app = esp_app_get_description();
            int out = s_get_out ? s_get_out() : 0;
            char hello[160];
            snprintf(hello, sizeof(hello),
                     "{\"t\":\"hello\",\"fw\":\"%s\",\"out\":%d}",
                     app->version, out ? 1 : 0);
            send_json(hello);
            break;
        }
        case WEBSOCKET_EVENT_DISCONNECTED:
            ESP_LOGW(TAG, "WebSocket disconnected");
            break;
        case WEBSOCKET_EVENT_DATA:
            if (data && data->op_code == 0x01 && data->data_len > 0 && data->data_ptr) {
                handle_ws_json(data->data_ptr, data->data_len);
            }
            break;
        case WEBSOCKET_EVENT_ERROR:
            ESP_LOGW(TAG, "WebSocket error");
            break;
        default:
            break;
    }
}

static void start_websocket(void)
{
    if (s_ws) {
        return;
    }

    static char ws_uri[384];
    size_t base_len = strlen(s_cfg.ws_url);
    while (base_len > 0 && s_cfg.ws_url[base_len - 1] == '/') {
        base_len--;
    }
    snprintf(ws_uri, sizeof(ws_uri), "%.*s/esp/ws?id=%s&secret=%s&claim=%s",
             (int)base_len, s_cfg.ws_url,
             s_cfg.device_id, s_cfg.secret, s_cfg.claim_code);

    esp_websocket_client_config_t ws_cfg = {
        .uri = ws_uri,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .reconnect_timeout_ms = 5000,
        .network_timeout_ms = 10000,
        .ping_interval_sec = 45,
        .pingpong_timeout_sec = 20,
        .keep_alive_enable = true,
        .enable_close_reconnect = true,
    };

    s_ws = esp_websocket_client_init(&ws_cfg);
    esp_websocket_register_events(s_ws, WEBSOCKET_EVENT_ANY, ws_event_handler, NULL);
    esp_websocket_client_start(s_ws);
}

static void wifi_reconnect_cb(void *arg)
{
    esp_wifi_connect();
}

static void wifi_event_handler(void *arg, esp_event_base_t base, int32_t event_id, void *event_data)
{
    if (base == WIFI_EVENT && event_id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && event_id == WIFI_EVENT_STA_DISCONNECTED) {
        ESP_LOGW(TAG, "WiFi disconnected, retrying in %lu ms", (unsigned long)s_retry_ms);
        esp_timer_stop(s_reconnect_timer);
        esp_timer_start_once(s_reconnect_timer, (uint64_t)s_retry_ms * 1000ULL);
        if (s_retry_ms < 30000) {
            s_retry_ms *= 2;
        }
    } else if (base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *ev = (ip_event_got_ip_t *)event_data;
        ESP_LOGI(TAG, "Got IP: " IPSTR, IP2STR(&ev->ip_info.ip));
        s_retry_ms = 2000;
        start_websocket();
    }
}

esp_err_t redvec_cloud_start(const redvec_config_t *cfg, redvec_cmd_cb_t on_cmd, redvec_state_cb_t get_out)
{
    s_cfg = *cfg;
    s_on_cmd = on_cmd;
    s_get_out = get_out;

    esp_timer_create_args_t targs = {
        .callback = wifi_reconnect_cb,
        .name = "wifi_reconn",
    };
    ESP_ERROR_CHECK(esp_timer_create(&targs, &s_reconnect_timer));

    esp_netif_create_default_wifi_sta();
    wifi_init_config_t init_cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init_cfg));

    ESP_ERROR_CHECK(esp_event_handler_instance_register(WIFI_EVENT, ESP_EVENT_ANY_ID, &wifi_event_handler, NULL, NULL));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(IP_EVENT, IP_EVENT_STA_GOT_IP, &wifi_event_handler, NULL, NULL));

    wifi_config_t sta_cfg = { 0 };
    size_t ssid_len = strnlen(s_cfg.ssid, sizeof(sta_cfg.sta.ssid));
    size_t pass_len = strnlen(s_cfg.pass, sizeof(sta_cfg.sta.password));
    memcpy(sta_cfg.sta.ssid, s_cfg.ssid, ssid_len);
    memcpy(sta_cfg.sta.password, s_cfg.pass, pass_len);
    sta_cfg.sta.pmf_cfg.capable = true;
    sta_cfg.sta.pmf_cfg.required = false;

    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &sta_cfg));
    ESP_ERROR_CHECK(esp_wifi_start());
    /* Disable WiFi modem power-save for snappy alarm control & stable WSS */
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));

    return ESP_OK;
}
