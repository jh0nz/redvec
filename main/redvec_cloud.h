#pragma once

#include "esp_err.h"
#include "redvec_nvs.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*redvec_cmd_cb_t)(int out);
typedef int (*redvec_state_cb_t)(void);

esp_err_t redvec_cloud_start(const redvec_config_t *cfg, redvec_cmd_cb_t on_cmd, redvec_state_cb_t get_out);
void redvec_cloud_send_state(int out, const char *src);

#ifdef __cplusplus
}
#endif
