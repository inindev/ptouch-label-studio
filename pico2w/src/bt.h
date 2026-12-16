// Bluetooth Classic (bt.c): finding printers, pairing with one, and a serial port
// (RFCOMM, the Serial Port Profile) connection to it as a printer transport.
//
// BTstack runs in the SDK's async context, as the network does. Calls marked
// "lock held" are made with cyw43_arch_lwip_begin() held, as from the HTTP
// handlers. The connection calls are made from the main loop without the
// lock: they take it themselves, and block until done or timed out.

#ifndef BT_H
#define BT_H

#include <stdbool.h>
#include <stdint.h>

#include "printer.h"

#define BT_NAME_MAX 32
#define BT_MAX_DEVICES 16

typedef struct {
    uint8_t addr[6];
    char name[BT_NAME_MAX + 1]; // empty until the name is known
    int8_t rssi;                // dBm; 0 if not reported
    uint32_t cod;               // class of device
} bt_device_t;

typedef enum { BT_PAIR_IDLE, BT_PAIR_BUSY, BT_PAIR_DONE, BT_PAIR_FAILED } bt_pair_state_t;

/** Start BTstack, after cyw43_arch_init(). Lock not held. */
void bt_init(void);

/** True once the radio's Bluetooth side is running */
bool bt_ready(void);

// ---------------------------------------------------------------- finding (lock held)

/** Look for devices for about 10 seconds, then read the names of those that
    did not send one. Returns 0, or nonzero if a scan cannot start now. */
int bt_scan_start(void);
bool bt_scanning(void);
int bt_devices(const bt_device_t **list);

// ---------------------------------------------------------------- pairing (lock held)

/** Pair with a device found by the scan. Returns 0, or nonzero if pairing
    cannot start now. The outcome shows in bt_pair_state(). */
int bt_pair_start(const uint8_t addr[6]);

/** The state of the last pairing; for a failure, why */
bt_pair_state_t bt_pair_state(const uint8_t **addr, const char **error);

/** After a pairing succeeds: the device, once, for the main loop to save */
bool bt_take_paired(uint8_t addr[6], char name[BT_NAME_MAX + 1]);

/** Delete the pairing key for addr */
void bt_forget(const uint8_t addr[6]);

// ---------------------------------------------------------------- connection (main loop)

/** Connect to the printer's serial port. Returns NULL on success, otherwise
    why not, for the user. */
const char *bt_open(const uint8_t addr[6], uint32_t timeout_ms);
void bt_close(void);
bool bt_is_open(void);

/** The open connection as a printer transport. Its writes are gathered and
    sent in full frames, before each read and by bt_flush(). */
printer_transport_t bt_transport(void);

/** Send what the transport has gathered; 0, or nonzero on failure */
int bt_flush(void);

// ---------------------------------------------------------------- helpers

/** "AA:BB:CC:DD:EE:FF"; buf holds 18 bytes */
char *bt_addr_text(const uint8_t addr[6], char buf[18]);
/** Parse "AA:BB:CC:DD:EE:FF"; returns false if it is not one */
bool bt_addr_parse(const char *text, uint8_t addr[6]);
bool bt_addr_is_zero(const uint8_t addr[6]);

#endif
