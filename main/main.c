#include <stdbool.h>
#include "driver/gpio.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs_flash.h"
#include "redvec_cloud.h"
#include "redvec_nvs.h"
#include "redvec_portal.h"

#define ALARM_INPUT_GPIO  GPIO_NUM_23
#define ALARM_OUTPUT_GPIO GPIO_NUM_18
#define POLL_MS           20
#define RESET_HOLD_TICKS  (10000 / POLL_MS)

static const char *TAG = "redvec";
static volatile int s_output_state = 0;

static void set_alarm_output(int out, const char *src, bool notify_cloud)
{
    int norm = out ? 1 : 0;
    s_output_state = norm;
    gpio_set_level(ALARM_OUTPUT_GPIO, norm);
    ESP_LOGI(TAG, "Alarm output G18 -> %d (src=%s)", norm, src);
    if (notify_cloud) {
        redvec_cloud_send_state(norm, src);
    }
}

static void on_remote_cmd(int out)
{
    set_alarm_output(out, "cmd", true);
}

static int get_current_out(void)
{
    return s_output_state;
}

static void button_task(void *arg)
{
    int last_raw = 1;
    int stable_state = 1;
    int low_ticks = 0;
    bool reset_triggered = false;

    while (1) {
        int raw = gpio_get_level(ALARM_INPUT_GPIO);
        if (raw == last_raw && raw != stable_state) {
            stable_state = raw;
            if (stable_state == 0) {
                set_alarm_output(!s_output_state, "btn", true);
            }
        }
        last_raw = raw;

        if (stable_state == 0) {
            low_ticks++;
            if (!reset_triggered && low_ticks >= RESET_HOLD_TICKS) {
                reset_triggered = true;
                ESP_LOGW(TAG, "G23 held 10s -> clearing WiFi credentials and rebooting to SoftAP");
                redvec_nvs_clear_wifi();
                vTaskDelay(pdMS_TO_TICKS(300));
                esp_restart();
            }
        } else {
            low_ticks = 0;
        }

        vTaskDelay(pdMS_TO_TICKS(POLL_MS));
    }
}

void app_main(void)
{
    esp_err_t nvs_err = nvs_flash_init();
    if (nvs_err == ESP_ERR_NVS_NO_FREE_PAGES || nvs_err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        nvs_err = nvs_flash_init();
    }
    ESP_ERROR_CHECK(nvs_err);

    esp_ota_mark_app_valid_cancel_rollback();
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());

    gpio_reset_pin(ALARM_OUTPUT_GPIO);
    gpio_set_direction(ALARM_OUTPUT_GPIO, GPIO_MODE_OUTPUT);
    gpio_set_level(ALARM_OUTPUT_GPIO, 0);

    gpio_config_t in_cfg = {
        .pin_bit_mask = 1ULL << ALARM_INPUT_GPIO,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&in_cfg));

    xTaskCreate(button_task, "button_task", 3072, NULL, 6, NULL);

    redvec_config_t cfg;
    ESP_ERROR_CHECK(redvec_nvs_load(&cfg));

    if (!cfg.has_wifi) {
        ESP_LOGI(TAG, "No WiFi credentials found, starting SoftAP portal");
        ESP_ERROR_CHECK(redvec_portal_start(&cfg));
    } else {
        ESP_LOGI(TAG, "Connecting to WiFi '%s'", cfg.ssid);
        ESP_ERROR_CHECK(redvec_cloud_start(&cfg, on_remote_cmd, get_current_out));
    }
}
