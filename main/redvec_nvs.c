#include "redvec_nvs.h"

#include <stdio.h>
#include <string.h>
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_random.h"
#include "nvs.h"
#include "nvs_flash.h"

static const char *TAG = "redvec_nvs";
static const char *NVS_NS = "redvec";

static void gen_hex_secret(char *out, size_t bytes_len)
{
    static const char hex[] = "0123456789abcdef";
    uint8_t buf[32];
    if (bytes_len > sizeof(buf)) {
        bytes_len = sizeof(buf);
    }
    esp_fill_random(buf, bytes_len);
    for (size_t i = 0; i < bytes_len; i++) {
        out[i * 2] = hex[(buf[i] >> 4) & 0xF];
        out[i * 2 + 1] = hex[buf[i] & 0xF];
    }
    out[bytes_len * 2] = '\0';
}

static void gen_claim_code(char *out, size_t len)
{
    static const char alpha[] = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    for (size_t i = 0; i < len; i++) {
        out[i] = alpha[esp_random() % (sizeof(alpha) - 1)];
    }
    out[len] = '\0';
}

esp_err_t redvec_nvs_load(redvec_config_t *cfg)
{
    memset(cfg, 0, sizeof(*cfg));

    uint8_t mac[6] = {0};
    ESP_ERROR_CHECK(esp_read_mac(mac, ESP_MAC_WIFI_STA));
    snprintf(cfg->device_id, sizeof(cfg->device_id), "rv-%02x%02x%02x", mac[3], mac[4], mac[5]);

    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }

    size_t len = sizeof(cfg->secret);
    if (nvs_get_str(h, "secret", cfg->secret, &len) != ESP_OK || strlen(cfg->secret) < 16) {
        gen_hex_secret(cfg->secret, 16);
        ESP_ERROR_CHECK(nvs_set_str(h, "secret", cfg->secret));
    }

    len = sizeof(cfg->claim_code);
    if (nvs_get_str(h, "claim", cfg->claim_code, &len) != ESP_OK || strlen(cfg->claim_code) < 6) {
        gen_claim_code(cfg->claim_code, 8);
        ESP_ERROR_CHECK(nvs_set_str(h, "claim", cfg->claim_code));
    }

    len = sizeof(cfg->ssid);
    if (nvs_get_str(h, "ssid", cfg->ssid, &len) == ESP_OK && cfg->ssid[0] != '\0') {
        cfg->has_wifi = true;
    }

    len = sizeof(cfg->pass);
    if (nvs_get_str(h, "pass", cfg->pass, &len) != ESP_OK) {
        cfg->pass[0] = '\0';
    }

    len = sizeof(cfg->ws_url);
    if (nvs_get_str(h, "ws_url", cfg->ws_url, &len) != ESP_OK || cfg->ws_url[0] == '\0') {
        snprintf(cfg->ws_url, sizeof(cfg->ws_url), "%s", CONFIG_REDVEC_WS_URL);
    }

    nvs_commit(h);
    nvs_close(h);

    ESP_LOGI(TAG, "Device ID: %s | Claim Code: %s | WiFi configured: %s",
             cfg->device_id, cfg->claim_code, cfg->has_wifi ? "yes" : "no");
    return ESP_OK;
}

esp_err_t redvec_nvs_save_wifi(const char *ssid, const char *pass, const char *ws_url)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }

    err = nvs_set_str(h, "ssid", ssid);
    if (err == ESP_OK) {
        err = nvs_set_str(h, "pass", pass ? pass : "");
    }
    if (err == ESP_OK && ws_url && ws_url[0] != '\0') {
        err = nvs_set_str(h, "ws_url", ws_url);
    }
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    return err;
}

esp_err_t redvec_nvs_clear_wifi(void)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    nvs_erase_key(h, "ssid");
    nvs_erase_key(h, "pass");
    err = nvs_commit(h);
    nvs_close(h);
    ESP_LOGW(TAG, "WiFi credentials cleared from NVS");
    return err;
}
