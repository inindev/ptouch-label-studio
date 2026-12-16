// Settings kept in flash: the Wi-Fi network, the device name and the paired
// Bluetooth printer.

#ifndef SETTINGS_H
#define SETTINGS_H

#include <stdbool.h>
#include <stdint.h>

#define SETTINGS_SSID_MAX 32     // bytes, as in 802.11
#define SETTINGS_PASSWORD_MAX 64 // 8 to 63 characters, or 64 hex digits
#define SETTINGS_HOSTNAME_MAX 32 // for <hostname>.local
#define SETTINGS_DEFAULT_HOSTNAME "ptouch"

typedef struct {
    char ssid[SETTINGS_SSID_MAX + 1];         // empty: no network configured
    char password[SETTINGS_PASSWORD_MAX + 1]; // empty: open network
    char hostname[SETTINGS_HOSTNAME_MAX + 1];
    uint8_t reserved;                         // was the printer connection; kept so saved settings stay valid
    uint8_t bt_addr[6];                       // paired printer; all zero: none (step 6)
    char bt_name[33];                         // its Bluetooth name
} settings_t;

/** The settings in use. Read once at start; changed only by settings_save(),
    which restarts the device. */
extern settings_t settings;

/** Read the settings from flash, or set the defaults if there are none or
    they are damaged. Returns true if settings were found. */
bool settings_load(void);

/** Write s to flash. Returns false if the write failed. Call from the main
    loop, not from an interrupt or the network context: it stops interrupts
    while the flash is erased and written. */
bool settings_save(const settings_t *s);

void settings_defaults(settings_t *s);

/** Validation for values from the configuration page; each returns NULL if
    the value is acceptable, otherwise a message for the user. */
const char *settings_check_ssid(const char *ssid);
const char *settings_check_password(const char *password);
const char *settings_check_hostname(const char *hostname);

#endif
