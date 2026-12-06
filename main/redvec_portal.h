#pragma once

#include "esp_err.h"
#include "redvec_nvs.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t redvec_portal_start(const redvec_config_t *cfg);

#ifdef __cplusplus
}
#endif
