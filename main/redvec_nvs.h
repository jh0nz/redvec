#pragma once

#include <stdbool.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    char device_id[24];
    char secret[65];
    char claim_code[16];
    char ssid[33];
    char pass[65];
    char ws_url[192];
    bool has_wifi;
} redvec_config_t;

esp_err_t redvec_nvs_load(redvec_config_t *cfg);
esp_err_t redvec_nvs_save_wifi(const char *ssid, const char *pass, const char *ws_url);
esp_err_t redvec_nvs_clear_wifi(void);

#ifdef __cplusplus
}
#endif
