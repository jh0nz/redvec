#include "redvec_portal.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/sockets.h"

static const char *TAG = "redvec_portal";
static redvec_config_t s_cfg;
static char s_ap_ssid[24];
static wifi_ap_record_t s_scan_aps[12];
static uint16_t s_scan_count = 0;

static void html_escape(const char *src, char *dst, size_t dst_sz)
{
    size_t j = 0;
    for (size_t i = 0; src[i] != '\0' && j + 6 < dst_sz; i++) {
        switch (src[i]) {
            case '&': memcpy(dst + j, "&amp;", 5); j += 5; break;
            case '<': memcpy(dst + j, "&lt;", 4); j += 4; break;
            case '>': memcpy(dst + j, "&gt;", 4); j += 4; break;
            case '"': memcpy(dst + j, "&quot;", 6); j += 6; break;
            default: dst[j++] = src[i]; break;
        }
    }
    dst[j] = '\0';
}

static int hex_val(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static void url_decode(char *dst, const char *src, size_t dst_sz)
{
    size_t j = 0;
    for (size_t i = 0; src[i] != '\0' && j + 1 < dst_sz; i++) {
        if (src[i] == '+') {
            dst[j++] = ' ';
        } else if (src[i] == '%' && isxdigit((unsigned char)src[i + 1]) && isxdigit((unsigned char)src[i + 2])) {
            int hi = hex_val(src[i + 1]);
            int lo = hex_val(src[i + 2]);
            dst[j++] = (char)((hi << 4) | lo);
            i += 2;
        } else {
            dst[j++] = src[i];
        }
    }
    dst[j] = '\0';
}

static bool extract_form_field(const char *body, const char *key, char *out, size_t out_sz)
{
    size_t key_len = strlen(key);
    const char *p = body;
    while (p && *p) {
        const char *amp = strchr(p, '&');
        size_t seg_len = amp ? (size_t)(amp - p) : strlen(p);
        if (seg_len > key_len && strncmp(p, key, key_len) == 0 && p[key_len] == '=') {
            size_t val_len = seg_len - key_len - 1;
            char *raw = malloc(val_len + 1);
            if (!raw) return false;
            memcpy(raw, p + key_len + 1, val_len);
            raw[val_len] = '\0';
            url_decode(out, raw, out_sz);
            free(raw);
            return true;
        }
        p = amp ? amp + 1 : NULL;
    }
    out[0] = '\0';
    return false;
}

/* Minimal captive-portal DNS server replying 192.168.4.1 to all A queries */
static void dns_server_task(void *arg)
{
    int sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (sock < 0) {
        vTaskDelete(NULL);
        return;
    }

    struct sockaddr_in addr = {
        .sin_family = AF_INET,
        .sin_port = htons(53),
        .sin_addr.s_addr = htonl(INADDR_ANY),
    };
    if (bind(sock, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(sock);
        vTaskDelete(NULL);
        return;
    }

    uint8_t buf[512];
    while (1) {
        struct sockaddr_in src;
        socklen_t srclen = sizeof(src);
        int len = recvfrom(sock, buf, sizeof(buf) - 16, 0, (struct sockaddr *)&src, &srclen);
        if (len < 12) continue;

        /* Skip question section (QNAME + QTYPE + QCLASS) */
        int pos = 12;
        while (pos < len && buf[pos] != 0) {
            if ((buf[pos] & 0xC0) == 0xC0) {
                pos += 2;
                break;
            }
            pos += buf[pos] + 1;
        }
        if (pos < len && buf[pos] == 0) pos++;
        pos += 4;
        if (pos > len) continue;

        /* Build minimal DNS response header + A record pointing to 192.168.4.1 */
        buf[2] |= 0x84; /* QR=1, AA=1 */
        buf[3] = (buf[3] & 0xF0) | 0x00;
        buf[6] = 0; buf[7] = 1; /* ANCOUNT = 1 */
        buf[8] = 0; buf[9] = 0;
        buf[10] = 0; buf[11] = 0;

        uint8_t ans[16] = {
            0xC0, 0x0C,             /* Name pointer to offset 12 */
            0x00, 0x01,             /* Type A */
            0x00, 0x01,             /* Class IN */
            0x00, 0x00, 0x00, 0x3C, /* TTL 60s */
            0x00, 0x04,             /* RDLENGTH 4 */
            192, 168, 4, 1          /* 192.168.4.1 */
        };
        memcpy(buf + pos, ans, sizeof(ans));
        sendto(sock, buf, pos + sizeof(ans), 0, (struct sockaddr *)&src, srclen);
    }
}

static void reboot_task(void *arg)
{
    vTaskDelay(pdMS_TO_TICKS(1500));
    esp_restart();
}

static esp_err_t handle_root(httpd_req_t *req)
{
    char *html = malloc(4096);
    if (!html) return httpd_resp_send_500(req);

    char options[1536];
    size_t opt_len = 0;
    options[0] = '\0';
    for (uint16_t i = 0; i < s_scan_count; i++) {
        char esc_ssid[96];
        html_escape((const char *)s_scan_aps[i].ssid, esc_ssid, sizeof(esc_ssid));
        if (esc_ssid[0] == '\0') continue;
        int n = snprintf(options + opt_len, sizeof(options) - opt_len,
                         "<option value=\"%s\">%s (%d dBm)</option>",
                         esc_ssid, esc_ssid, s_scan_aps[i].rssi);
        if (n > 0 && opt_len + (size_t)n < sizeof(options)) {
            opt_len += (size_t)n;
        }
    }

    char esc_ws[384];
    html_escape(s_cfg.ws_url, esc_ws, sizeof(esc_ws));

    snprintf(html, 4096,
        "<!doctype html><html lang='es'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'>"
        "<title>RedVec Setup</title>"
        "<style>"
        "body{font-family:system-ui,sans-serif;background:#0b0f17;color:#e5e7eb;margin:0;padding:16px}"
        ".card{max-width:440px;margin:16px auto;background:#111826;border:1px solid #1f2937;border-radius:14px;padding:20px}"
        "h1{margin:0 0 8px;font-size:20px;color:#fff}.muted{color:#9ca3af;font-size:13px}"
        ".box{background:#0b0f17;border:1px solid #374151;border-radius:10px;padding:12px;margin:12px 0;font-family:monospace;font-size:14px}"
        "label{display:block;margin:14px 0 6px;font-size:13px;color:#cbd5e1}"
        "input,select,button{width:100%%;box-sizing:border-box;min-height:44px;border-radius:10px;border:1px solid #374151;background:#0b0f17;color:#fff;padding:10px 12px;font-size:16px}"
        "button{margin-top:18px;background:#dc2626;border:none;font-weight:600;cursor:pointer}"
        "</style></head><body><main class='card'>"
        "<h1>Configurar RedVec</h1>"
        "<p class='muted'>Guarda estos datos para vincular la alarma en tu app PWA:</p>"
        "<div class='box'>ID: <strong>%s</strong><br>Código: <strong>%s</strong></div>"
        "<form method='POST' action='/save'>"
        "<label for='ssid_sel'>Red WiFi detectada</label>"
        "<select id='ssid_sel' name='ssid_sel' onchange=\"document.getElementById('ssid').value=this.value\">"
        "<option value=''>-- Elegir red o escribir abajo --</option>%s</select>"
        "<label for='ssid'>Nombre de red WiFi (SSID)</label>"
        "<input id='ssid' name='ssid' required maxlength='32' placeholder='Tu WiFi 2.4 GHz'>"
        "<label for='pass'>Contraseña WiFi</label>"
        "<input id='pass' name='pass' type='password' maxlength='64' placeholder='Contraseña del WiFi'>"
        "<label for='ws_url'>Servidor RedVec (wss://)</label>"
        "<input id='ws_url' name='ws_url' value='%s' maxlength='190'>"
        "<button type='submit'>Guardar y conectar</button>"
        "</form></main></body></html>",
        s_cfg.device_id, s_cfg.claim_code, options, esc_ws);

    httpd_resp_set_type(req, "text/html; charset=utf-8");
    httpd_resp_send(req, html, HTTPD_RESP_USE_STRLEN);
    free(html);
    return ESP_OK;
}

static esp_err_t handle_redirect(httpd_req_t *req)
{
    httpd_resp_set_status(req, "302 Found");
    httpd_resp_set_hdr(req, "Location", "http://192.168.4.1/");
    httpd_resp_send(req, NULL, 0);
    return ESP_OK;
}

static esp_err_t handle_save(httpd_req_t *req)
{
    if (req->content_len <= 0 || req->content_len > 1024) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Payload invalido");
    }

    char *body = malloc((size_t)req->content_len + 1);
    if (!body) return httpd_resp_send_500(req);

    int total = 0;
    while (total < req->content_len) {
        int r = httpd_req_recv(req, body + total, req->content_len - total);
        if (r <= 0) {
            free(body);
            return httpd_resp_send_500(req);
        }
        total += r;
    }
    body[total] = '\0';

    char ssid[33] = {0};
    char ssid_sel[33] = {0};
    char pass[65] = {0};
    char ws_url[192] = {0};

    extract_form_field(body, "ssid", ssid, sizeof(ssid));
    extract_form_field(body, "ssid_sel", ssid_sel, sizeof(ssid_sel));
    extract_form_field(body, "pass", pass, sizeof(pass));
    extract_form_field(body, "ws_url", ws_url, sizeof(ws_url));
    free(body);

    const char *final_ssid = ssid[0] != '\0' ? ssid : ssid_sel;
    if (final_ssid[0] == '\0') {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "SSID requerido");
    }

    ESP_ERROR_CHECK(redvec_nvs_save_wifi(final_ssid, pass, ws_url));
    ESP_LOGI(TAG, "Saved WiFi SSID '%s', rebooting...", final_ssid);

    char resp[1024];
    snprintf(resp, sizeof(resp),
        "<!doctype html><html lang='es'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'>"
        "<title>RedVec Guardado</title></head>"
        "<body style='font-family:system-ui,sans-serif;background:#0b0f17;color:#e5e7eb;padding:24px'>"
        "<div style='max-width:420px;margin:20px auto;background:#111826;border:1px solid #1f2937;border-radius:14px;padding:20px'>"
        "<h1 style='color:#34d399;margin-top:0'>Configuración guardada</h1>"
        "<p>El ESP32 se está reiniciando para conectarse a tu WiFi.</p>"
        "<p>Luego abre la web PWA de RedVec, entra a <strong>Vincular</strong> e ingresa:</p>"
        "<p style='font-family:monospace;background:#0b0f17;padding:12px;border-radius:8px'>"
        "ID: <strong>%s</strong><br>Código: <strong>%s</strong></p>"
        "</div></body></html>",
        s_cfg.device_id, s_cfg.claim_code);

    httpd_resp_set_type(req, "text/html; charset=utf-8");
    httpd_resp_send(req, resp, HTTPD_RESP_USE_STRLEN);

    xTaskCreate(reboot_task, "reboot", 2048, NULL, 5, NULL);
    return ESP_OK;
}

esp_err_t redvec_portal_start(const redvec_config_t *cfg)
{
    s_cfg = *cfg;

    esp_netif_create_default_wifi_ap();
    esp_netif_create_default_wifi_sta();

    wifi_init_config_t init_cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init_cfg));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_APSTA));

    uint8_t mac[6] = {0};
    ESP_ERROR_CHECK(esp_read_mac(mac, ESP_MAC_WIFI_STA));
    snprintf(s_ap_ssid, sizeof(s_ap_ssid), "RedVec-%02X%02X", mac[4], mac[5]);

    wifi_config_t ap_cfg = {
        .ap = {
            .max_connection = 4,
            .authmode = WIFI_AUTH_WPA2_PSK,
            .channel = 1,
        },
    };
    snprintf((char *)ap_cfg.ap.ssid, sizeof(ap_cfg.ap.ssid), "%s", s_ap_ssid);
    ap_cfg.ap.ssid_len = (uint8_t)strlen(s_ap_ssid);
    snprintf((char *)ap_cfg.ap.password, sizeof(ap_cfg.ap.password), "%s", CONFIG_REDVEC_AP_PASS);
    if (strlen((char *)ap_cfg.ap.password) < 8) {
        ap_cfg.ap.authmode = WIFI_AUTH_OPEN;
    }

    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &ap_cfg));
    ESP_ERROR_CHECK(esp_wifi_start());

    /* Quick blocking WiFi scan so user gets a dropdown of nearby 2.4GHz networks */
    wifi_scan_config_t scan_cfg = { .show_hidden = false };
    if (esp_wifi_scan_start(&scan_cfg, true) == ESP_OK) {
        uint16_t max_aps = sizeof(s_scan_aps) / sizeof(s_scan_aps[0]);
        s_scan_count = max_aps;
        esp_wifi_scan_get_ap_records(&s_scan_count, s_scan_aps);
    }

    xTaskCreate(dns_server_task, "captive_dns", 3072, NULL, 4, NULL);

    httpd_config_t httpd_cfg = HTTPD_DEFAULT_CONFIG();
    httpd_cfg.max_uri_handlers = 8;
    httpd_cfg.lru_purge_enable = true;
    httpd_handle_t server = NULL;
    ESP_ERROR_CHECK(httpd_start(&server, &httpd_cfg));

    static const httpd_uri_t uri_root = { .uri = "/", .method = HTTP_GET, .handler = handle_root };
    static const httpd_uri_t uri_save = { .uri = "/save", .method = HTTP_POST, .handler = handle_save };
    static const httpd_uri_t uri_android = { .uri = "/generate_204", .method = HTTP_GET, .handler = handle_redirect };
    static const httpd_uri_t uri_apple = { .uri = "/hotspot-detect.html", .method = HTTP_GET, .handler = handle_redirect };
    static const httpd_uri_t uri_win1 = { .uri = "/connecttest.txt", .method = HTTP_GET, .handler = handle_redirect };
    static const httpd_uri_t uri_win2 = { .uri = "/ncsi.txt", .method = HTTP_GET, .handler = handle_redirect };

    httpd_register_uri_handler(server, &uri_root);
    httpd_register_uri_handler(server, &uri_save);
    httpd_register_uri_handler(server, &uri_android);
    httpd_register_uri_handler(server, &uri_apple);
    httpd_register_uri_handler(server, &uri_win1);
    httpd_register_uri_handler(server, &uri_win2);

    ESP_LOGI(TAG, "Captive portal ready on WiFi '%s' (http://192.168.4.1)", s_ap_ssid);
    return ESP_OK;
}
