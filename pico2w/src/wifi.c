#include "wifi.h"

#include <stdio.h>
#include <string.h>

#include "hardware/watchdog.h"
#include "mdns.h"
#include "lwip/ip4_addr.h"
#include "lwip/netif.h"
#include "pico/cyw43_arch.h"
#include "pico/stdlib.h"
#include "portal/dhcpserver.h"
#include "portal/dnsserver.h"

#define JOIN_ATTEMPTS 3
#define JOIN_TIMEOUT_MS 10000
#define SETUP_SCAN_TIMEOUT_MS 8000
#define SETUP_RETRY_MS (5 * 60 * 1000) // in setup mode, try the network again this often
#define RECONNECT_AFTER_MS 60000       // when the link has been down this long, rejoin
#define RECONNECT_EVERY_MS 30000
#define MAX_NETWORKS 32

static volatile wifi_mode_t mode = WIFI_STARTING;
static volatile bool link_up = true; // as wifi_poll last saw it, once joined
static char last_error[96];
static char ap_ssid[24];
static char hostname[SETTINGS_HOSTNAME_MAX + 1]; // lwIP keeps a pointer to it
static const settings_t *joined; // the settings used to join, for reconnecting

static dhcp_server_t dhcp_server;
static dns_server_t dns_server;

static wifi_network_t networks[MAX_NETWORKS];
static int network_count;

wifi_mode_t wifi_mode(void) {
    return mode;
}

bool wifi_link_up(void) {
    return mode == WIFI_CONNECTED && link_up;
}

const char *wifi_last_error(void) {
    return last_error;
}

const char *wifi_ap_ssid(void) {
    return ap_ssid;
}

static struct netif *sta_netif(void) {
    return &cyw43_state.netif[CYW43_ITF_STA];
}

// ---------------------------------------------------------------- scanning

static int scan_result(void *env, const cyw43_ev_scan_result_t *r) {
    (void)env;
    if (!r) return 0;
    // an access point is reported once per beacon heard: keep the strongest
    for (int i = 0; i < network_count; ++i) {
        if (memcmp(networks[i].bssid, r->bssid, 6) == 0) {
            if (r->rssi > networks[i].rssi) networks[i].rssi = r->rssi;
            return 0;
        }
    }
    if (network_count == MAX_NETWORKS) return 0;
    wifi_network_t *n = &networks[network_count++];
    size_t len = r->ssid_len < 32 ? r->ssid_len : 32;
    memcpy(n->ssid, r->ssid, len);
    n->ssid[len] = '\0';
    memcpy(n->bssid, r->bssid, 6);
    n->rssi = r->rssi;
    n->channel = r->channel;
    n->auth = r->auth_mode;
    return 0;
}

int wifi_scan_start(void) {
    if (cyw43_wifi_scan_active(&cyw43_state)) return 0;
    network_count = 0;
    cyw43_wifi_scan_options_t opts = {0};
    return cyw43_wifi_scan(&cyw43_state, &opts, NULL, scan_result);
}

bool wifi_scan_active(void) {
    return cyw43_wifi_scan_active(&cyw43_state);
}

int wifi_networks(const wifi_network_t **list) {
    *list = networks;
    return network_count;
}

// ---------------------------------------------------------------- station

const char *wifi_ip(void) {
    static char buf[16];
    if (mode != WIFI_CONNECTED) return "";
    return ip4addr_ntoa_r(netif_ip4_addr(sta_netif()), buf, sizeof buf);
}

int wifi_rssi(void) {
    int32_t rssi = 0;
    if (mode != WIFI_CONNECTED || cyw43_wifi_get_rssi(&cyw43_state, &rssi) != 0) return 0;
    return (int)rssi;
}

static const char *join_error_text(int rc) {
    switch (rc) {
    case PICO_ERROR_BADAUTH:
        return "the password was rejected";
    case PICO_ERROR_TIMEOUT:
        return "no answer in time";
    case PICO_ERROR_CONNECT_FAILED:
        return "the network was not found or refused the connection";
    default:
        return "the connection failed";
    }
}

static uint32_t auth_for(const settings_t *s) {
    // WPA2 with AES covers most networks, and WPA3 networks in transition mode
    return s->password[0] ? CYW43_AUTH_WPA2_AES_PSK : CYW43_AUTH_OPEN;
}

static void start_mdns(void) {
    cyw43_arch_lwip_begin();
    mdns_start(sta_netif(), hostname);
    cyw43_arch_lwip_end();
}

bool wifi_join(const settings_t *s) {
    last_error[0] = '\0';
    if (!s->ssid[0]) {
        snprintf(last_error, sizeof last_error, "no network is configured");
        return false;
    }
    strcpy(hostname, s->hostname);
    cyw43_arch_enable_sta_mode();
    cyw43_arch_lwip_begin();
    netif_set_hostname(sta_netif(), hostname); // sent with the DHCP request
    cyw43_arch_lwip_end();

    for (int attempt = 1; attempt <= JOIN_ATTEMPTS; ++attempt) {
        printf("Joining \"%s\", attempt %d of %d\n", s->ssid, attempt, JOIN_ATTEMPTS);
        int rc = cyw43_arch_wifi_connect_timeout_ms(s->ssid, s->password[0] ? s->password : NULL, auth_for(s),
                                                    JOIN_TIMEOUT_MS);
        if (rc == 0) {
            joined = s;
            mode = WIFI_CONNECTED;
            cyw43_arch_lwip_begin();
            const char *ip = wifi_ip();
            cyw43_arch_lwip_end();
            printf("Joined \"%s\": http://%s.local or http://%s\n", s->ssid, hostname, ip);
            start_mdns();
            return true;
        }
        snprintf(last_error, sizeof last_error, "Could not join \"%s\": %s", s->ssid, join_error_text(rc));
        printf("%s\n", last_error);
        // a rejected password is tried again too: the radio also reports a
        // handshake that failed for other reasons as one
    }
    return false;
}

// ---------------------------------------------------------------- setup mode

void wifi_start_setup(void) {
    // Scan before the access point starts: a scan with it running can drop
    // the phone or laptop that is using the configuration page
    cyw43_arch_enable_sta_mode();

    // the radio has its MAC address once it is on: name the network after it
    uint8_t mac[6] = {0};
    cyw43_wifi_get_mac(&cyw43_state, CYW43_ITF_STA, mac);
    snprintf(ap_ssid, sizeof ap_ssid, "PTouch-Setup-%02X%02X", mac[4], mac[5]);
    cyw43_arch_lwip_begin();
    int err = wifi_scan_start();
    cyw43_arch_lwip_end();
    if (err == 0) {
        absolute_time_t until = make_timeout_time_ms(SETUP_SCAN_TIMEOUT_MS);
        for (;;) {
            cyw43_arch_lwip_begin();
            bool active = wifi_scan_active();
            cyw43_arch_lwip_end();
            if (!active || time_reached(until)) break;
            sleep_ms(50);
        }
    }
    cyw43_arch_disable_sta_mode();

    cyw43_arch_enable_ap_mode(ap_ssid, NULL, CYW43_AUTH_OPEN);
    ip_addr_t ip, mask;
    ip4_addr_set_u32(ip_2_ip4(&ip), PP_HTONL(CYW43_DEFAULT_IP_AP_ADDRESS));
    ip4_addr_set_u32(ip_2_ip4(&mask), PP_HTONL(CYW43_DEFAULT_IP_MASK));
    cyw43_arch_lwip_begin();
    dhcp_server_init(&dhcp_server, &ip, &mask);
    dns_server_init(&dns_server, &ip);
    cyw43_arch_lwip_end();

    mode = WIFI_SETUP;
    printf("Setup mode: join the Wi-Fi network \"%s\" and open http://192.168.4.1/setup\n", ap_ssid);
}

// ---------------------------------------------------------------- watching

void wifi_poll(void) {
    static absolute_time_t next_check;
    static absolute_time_t setup_since;
    static absolute_time_t next_reconnect;

    if (!time_reached(next_check)) return;
    next_check = make_timeout_time_ms(1000);

    if (mode == WIFI_SETUP) {
        if (is_nil_time(setup_since)) setup_since = get_absolute_time();
        // with a network configured, restart now and then to try it again,
        // unless someone is using the access point
        if (settings.ssid[0] && absolute_time_diff_us(setup_since, get_absolute_time()) > SETUP_RETRY_MS * 1000ll) {
            int stations = 0;
            cyw43_arch_lwip_begin();
            cyw43_wifi_ap_get_stas(&cyw43_state, &stations, NULL);
            cyw43_arch_lwip_end();
            if (stations == 0) {
                printf("No one on the setup network: restarting to try \"%s\" again\n", settings.ssid);
                sleep_ms(100);
                watchdog_reboot(0, 0, 0);
            }
            setup_since = get_absolute_time(); // look again later
        }
        return;
    }

    if (mode != WIFI_CONNECTED) return;
    cyw43_arch_lwip_begin();
    int link = cyw43_tcpip_link_status(&cyw43_state, CYW43_ITF_STA);
    cyw43_arch_lwip_end();
    bool up = link == CYW43_LINK_UP;
    if (up != link_up) {
        link_up = up;
        if (up) {
            cyw43_arch_lwip_begin();
            printf("Wi-Fi connection back: %s\n", wifi_ip());
            mdns_announce();
            cyw43_arch_lwip_end();
        } else {
            printf("Wi-Fi connection lost (link status %d)\n", link);
            next_reconnect = make_timeout_time_ms(RECONNECT_AFTER_MS);
        }
    }
    if (!up && time_reached(next_reconnect) && joined) {
        printf("Rejoining \"%s\"\n", joined->ssid);
        cyw43_arch_wifi_connect_async(joined->ssid, joined->password[0] ? joined->password : NULL, auth_for(joined));
        next_reconnect = make_timeout_time_ms(RECONNECT_EVERY_MS);
    }
}
