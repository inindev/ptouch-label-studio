// Wi-Fi: joining the configured network, or setup mode (an open access point
// with a captive portal) when that fails.

#ifndef WIFI_H
#define WIFI_H

#include <stdbool.h>
#include <stdint.h>

#include "settings.h"

typedef enum {
    WIFI_STARTING,
    WIFI_CONNECTED, // joined the configured network
    WIFI_SETUP,     // access point and configuration page
} wifi_mode_t;

typedef struct {
    char ssid[33];
    uint8_t bssid[6];
    int16_t rssi;
    uint16_t channel;
    uint8_t auth; // from the scan: 4 = RSN (WPA2/WPA3), 2 = WPA, 1 = privacy (WEP), 0 = open
} wifi_network_t;

/** Join the network in s: three attempts, about 30 seconds in all. Blocks.
    Returns true once joined; on failure, wifi_last_error() says why. */
bool wifi_join(const settings_t *s);

/** Start setup mode: a scan for networks, then the access point, DHCP
    server and catch-all DNS server. */
void wifi_start_setup(void);

/** Call often from the main loop: watches the connection and, in setup
    mode, restarts to try the network again every few minutes. */
void wifi_poll(void);

wifi_mode_t wifi_mode(void);
bool wifi_link_up(void);            // joined, and the link has not dropped since
const char *wifi_last_error(void); // empty if none
const char *wifi_ap_ssid(void);    // the access point's name in setup mode

// The rest runs in the network context: from HTTP handlers, or wrapped in
// cyw43_arch_lwip_begin() and cyw43_arch_lwip_end().

/** Start a scan; results replace the list as they come in. */
int wifi_scan_start(void);
bool wifi_scan_active(void);
int wifi_networks(const wifi_network_t **list);

/** The station's address as text, and the signal strength of the network */
const char *wifi_ip(void);
int wifi_rssi(void);

#endif
