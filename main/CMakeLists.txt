idf_component_register(
    SRCS "main.c" "redvec_nvs.c" "redvec_portal.c" "redvec_cloud.c"
    INCLUDE_DIRS "."
    PRIV_REQUIRES
        driver
        nvs_flash
        esp_wifi
        esp_netif
        esp_event
        esp_http_server
        esp_https_ota
        app_update
        esp_timer
        mbedtls
        json
        espressif__esp_websocket_client
)
