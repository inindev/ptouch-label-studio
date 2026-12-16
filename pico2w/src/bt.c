// Bluetooth Classic with BTstack: see bt.h.
//
// Everything in the packet handlers runs in the SDK's async context, with
// its lock held. The connection calls wait in the main loop, taking the lock
// only to look at or change the state shared with the handlers.

#include "bt.h"

#include <stdio.h>
#include <string.h>

#include "btstack.h"
#include "pico/cyw43_arch.h"
#include "pico/stdlib.h"

#define SCAN_DURATION 8 // in 1.28 s units: about 10 seconds
#define SEND_TIMEOUT_MS 30000
#define CLOSE_TIMEOUT_MS 2000
#define RX_SIZE 1024
#define OUT_SIZE 2048 // small writes are gathered up to this much, then sent
#define RETRY_DELAY_MS 1000 // before trying again while an old connection is still closing
#define PAIR_SETTLE_MS 3000 // longest wait for the pairing connection to close

static btstack_packet_callback_registration_t hci_registration;
static volatile bool ready;

// ---------------------------------------------------------------- state shared with the handlers

// finding
static bt_device_t devices[BT_MAX_DEVICES];
static struct {
    uint8_t page_scan_repetition_mode;
    uint16_t clock_offset;
    bool name_asked;
} found[BT_MAX_DEVICES];
static int device_count;
static volatile bool inquiring, naming;

// pairing
static bt_pair_state_t pair_state;
static uint8_t pair_addr[6];
static char pair_error[96];
static bool pair_to_save;
static bool pair_settling; // paired; waiting for the pairing connection to close
static absolute_time_t pair_settle_until;

// connection
typedef enum { CONN_CLOSED, CONN_SDP, CONN_RFCOMM, CONN_OPEN } conn_state_t;
static volatile conn_state_t conn;
static volatile bool conn_failed;  // the last attempt ended without a connection
static volatile bool conn_abandon; // the waiter gave up: close it when it opens
static uint8_t conn_status;        // the error that ended the last attempt
static uint8_t conn_addr[6];
static uint8_t conn_channel;
static uint16_t conn_cid;
static uint16_t conn_mtu;
static char conn_error[96];
static btstack_context_callback_registration_t sdp_registration;

// sending: the main loop's buffer, sent a frame at a time
static const uint8_t *tx_data;
static volatile size_t tx_left;
static volatile bool tx_failed;

// gathering small writes: the protocol sends each raster line on its own
static uint8_t out[OUT_SIZE];
static size_t out_len;

// receiving
static uint8_t rx[RX_SIZE];
static size_t rx_start;
static volatile size_t rx_count;

// ---------------------------------------------------------------- helpers

char *bt_addr_text(const uint8_t addr[6], char buf[18]) {
    snprintf(buf, 18, "%02X:%02X:%02X:%02X:%02X:%02X", addr[0], addr[1], addr[2], addr[3], addr[4], addr[5]);
    return buf;
}

bool bt_addr_parse(const char *text, uint8_t addr[6]) {
    unsigned v[6];
    char end;
    if (strlen(text) != 17 ||
        sscanf(text, "%2x:%2x:%2x:%2x:%2x:%2x%c", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5], &end) != 6)
        return false;
    for (int i = 0; i < 6; ++i) addr[i] = (uint8_t)v[i];
    return true;
}

bool bt_addr_is_zero(const uint8_t addr[6]) {
    static const uint8_t zero[6];
    return memcmp(addr, zero, 6) == 0;
}

/** A message for the user for an HCI or BTstack status code */
static void describe_error(char *out, size_t size, uint8_t status, const char *what) {
    switch (status) {
    case ERROR_CODE_PAGE_TIMEOUT:
    case ERROR_CODE_CONNECTION_ACCEPT_TIMEOUT_EXCEEDED:
        snprintf(out, size, "%s: the printer did not answer. Is it on and in range?", what);
        break;
    case ERROR_CODE_AUTHENTICATION_FAILURE:
        snprintf(out, size, "%s: the printer refused the pairing.", what);
        break;
    case ERROR_CODE_PIN_OR_KEY_MISSING:
        snprintf(out, size, "%s: the printer no longer knows this device. Pair it again.", what);
        break;
    case ERROR_CODE_ACL_CONNECTION_ALREADY_EXISTS:
        snprintf(out, size, "%s: an earlier connection to the printer was still closing. Try again.", what);
        break;
    case ERROR_CODE_CONNECTION_REJECTED_DUE_TO_LIMITED_RESOURCES:
    case ERROR_CODE_CONNECTION_LIMIT_EXCEEDED:
        snprintf(out, size, "%s: the printer is busy, perhaps connected to another device.", what);
        break;
    default:
        snprintf(out, size, "%s: Bluetooth error 0x%02x.", what, status);
    }
}

static bt_device_t *device_for(const uint8_t addr[6]) {
    for (int i = 0; i < device_count; ++i)
        if (memcmp(devices[i].addr, addr, 6) == 0) return &devices[i];
    return NULL;
}

static void set_name(bt_device_t *d, const uint8_t *name, size_t len) {
    if (len > BT_NAME_MAX) len = BT_NAME_MAX;
    memcpy(d->name, name, len);
    d->name[len] = '\0';
}

// ---------------------------------------------------------------- finding

/** Ask for the next missing name, one at a time; the scan ends when none is left */
static void ask_next_name(void) {
    for (int i = 0; i < device_count; ++i) {
        if (devices[i].name[0] || found[i].name_asked) continue;
        found[i].name_asked = true;
        if (gap_remote_name_request(devices[i].addr, found[i].page_scan_repetition_mode,
                                    found[i].clock_offset | 0x8000) == 0) {
            naming = true;
            return;
        }
    }
    naming = false;
}

static void on_inquiry_result(const uint8_t *packet) {
    bd_addr_t addr;
    gap_event_inquiry_result_get_bd_addr(packet, addr);
    bt_device_t *d = device_for(addr);
    if (!d) {
        if (device_count == BT_MAX_DEVICES) return;
        int i = device_count++;
        d = &devices[i];
        memset(d, 0, sizeof *d);
        memset(&found[i], 0, sizeof found[i]);
        memcpy(d->addr, addr, 6);
        found[i].page_scan_repetition_mode = gap_event_inquiry_result_get_page_scan_repetition_mode(packet);
        found[i].clock_offset = gap_event_inquiry_result_get_clock_offset(packet);
    }
    d->cod = gap_event_inquiry_result_get_class_of_device(packet);
    if (gap_event_inquiry_result_get_rssi_available(packet)) d->rssi = gap_event_inquiry_result_get_rssi(packet);
    if (gap_event_inquiry_result_get_name_available(packet))
        set_name(d, gap_event_inquiry_result_get_name(packet), gap_event_inquiry_result_get_name_len(packet));
}

static void on_remote_name(const uint8_t *packet) {
    bd_addr_t addr;
    hci_event_remote_name_request_complete_get_bd_addr(packet, addr);
    bt_device_t *d = device_for(addr);
    if (d && hci_event_remote_name_request_complete_get_status(packet) == 0) {
        const char *name = hci_event_remote_name_request_complete_get_remote_name(packet);
        set_name(d, (const uint8_t *)name, strnlen(name, 248));
    }
    if (naming) ask_next_name();
}

int bt_scan_start(void) {
    if (!ready) return 1;
    if (inquiring || naming) return 0; // already scanning
    if (pair_state == BT_PAIR_BUSY || conn == CONN_SDP || conn == CONN_RFCOMM) return 2;
    device_count = 0;
    int err = gap_inquiry_start(SCAN_DURATION);
    if (err == 0) inquiring = true;
    return err;
}

bool bt_scanning(void) {
    return inquiring || naming;
}

int bt_devices(const bt_device_t **list) {
    *list = devices;
    return device_count;
}

// ---------------------------------------------------------------- pairing

int bt_pair_start(const uint8_t addr[6]) {
    if (!ready) return 1;
    if (pair_state == BT_PAIR_BUSY || inquiring || naming) return 2;
    memcpy(pair_addr, addr, 6);
    pair_error[0] = '\0';
    // a fresh pairing, whatever key is stored: the printer may have lost its own
    gap_drop_link_key_for_bd_addr(pair_addr);
    int err = gap_dedicated_bonding(pair_addr, 0);
    if (err) {
        pair_state = BT_PAIR_FAILED;
        snprintf(pair_error, sizeof pair_error, "Pairing could not start (error %d).", err);
        return err;
    }
    pair_state = BT_PAIR_BUSY;
    return 0;
}

bt_pair_state_t bt_pair_state(const uint8_t **addr, const char **error) {
    if (addr) *addr = pair_addr;
    if (error) *error = pair_error;
    return pair_state;
}

bool bt_take_paired(uint8_t addr[6], char name[BT_NAME_MAX + 1]) {
    cyw43_arch_lwip_begin();
    if (pair_settling && time_reached(pair_settle_until)) {
        pair_settling = false;
        pair_to_save = true;
    }
    bool take = pair_to_save;
    if (take) {
        pair_to_save = false;
        memcpy(addr, pair_addr, 6);
        const bt_device_t *d = device_for(pair_addr);
        snprintf(name, BT_NAME_MAX + 1, "%s", d ? d->name : "");
    }
    cyw43_arch_lwip_end();
    return take;
}

void bt_forget(const uint8_t addr[6]) {
    bd_addr_t a;
    memcpy(a, addr, 6);
    gap_drop_link_key_for_bd_addr(a);
}

// ---------------------------------------------------------------- connection: events

static void fail_connection(uint8_t status, const char *what) {
    conn_status = status;
    describe_error(conn_error, sizeof conn_error, status, what);
    conn = CONN_CLOSED;
    conn_cid = 0;
    conn_failed = true;
}

static void packet_handler(uint8_t packet_type, uint16_t channel, uint8_t *packet, uint16_t size);

static void on_sdp_event(uint8_t packet_type, uint16_t channel, uint8_t *packet, uint16_t size) {
    (void)packet_type;
    (void)channel;
    (void)size;
    switch (hci_event_packet_get_type(packet)) {
    case SDP_EVENT_QUERY_RFCOMM_SERVICE:
        if (!conn_channel) conn_channel = sdp_event_query_rfcomm_service_get_rfcomm_channel(packet);
        break;
    case SDP_EVENT_QUERY_COMPLETE: {
        uint8_t status = sdp_event_query_complete_get_status(packet);
        if (conn_abandon) {
            conn = CONN_CLOSED;
        } else if (status) {
            fail_connection(status, "Could not connect");
        } else if (!conn_channel) {
            snprintf(conn_error, sizeof conn_error, "The printer offers no serial port service.");
            conn = CONN_CLOSED;
            conn_failed = true;
        } else {
            conn = CONN_RFCOMM;
            status = rfcomm_create_channel(packet_handler, conn_addr, conn_channel, &conn_cid);
            if (status) fail_connection(status, "Could not connect");
        }
        break;
    }
    default:
        break;
    }
}

static void start_sdp_query(void *context) {
    (void)context;
    uint8_t status = sdp_client_query_rfcomm_channel_and_name_for_uuid(on_sdp_event, conn_addr,
                                                                      BLUETOOTH_SERVICE_CLASS_SERIAL_PORT);
    if (status) fail_connection(status, "Could not connect");
}

static void on_can_send_now(void) {
    if (!tx_left || conn != CONN_OPEN) return;
    uint16_t n = tx_left < conn_mtu ? (uint16_t)tx_left : conn_mtu;
    if (rfcomm_send(conn_cid, (uint8_t *)tx_data, n) != 0) {
        tx_failed = true;
        return;
    }
    tx_data += n;
    tx_left -= n;
    if (tx_left) rfcomm_request_can_send_now_event(conn_cid);
}

static void on_data(const uint8_t *data, uint16_t size) {
    for (uint16_t i = 0; i < size && rx_count < RX_SIZE; ++i) {
        rx[(rx_start + rx_count) % RX_SIZE] = data[i];
        ++rx_count; // more than the buffer holds is dropped: replies are 32 bytes
    }
}

// ---------------------------------------------------------------- all events

static void packet_handler(uint8_t packet_type, uint16_t channel, uint8_t *packet, uint16_t size) {
    (void)channel;
    if (packet_type == RFCOMM_DATA_PACKET) {
        on_data(packet, size);
        return;
    }
    if (packet_type != HCI_EVENT_PACKET) return;
    bd_addr_t addr;
    switch (hci_event_packet_get_type(packet)) {
    case BTSTACK_EVENT_STATE:
        ready = btstack_event_state_get_state(packet) == HCI_STATE_WORKING;
        if (ready) {
            gap_local_bd_addr(addr);
            printf("Bluetooth ready, address %s\n", bd_addr_to_str(addr));
        }
        break;

    case GAP_EVENT_INQUIRY_RESULT:
        on_inquiry_result(packet);
        break;
    case GAP_EVENT_INQUIRY_COMPLETE:
        inquiring = false;
        ask_next_name();
        break;
    case HCI_EVENT_REMOTE_NAME_REQUEST_COMPLETE:
        on_remote_name(packet);
        break;

    case HCI_EVENT_PIN_CODE_REQUEST:
        // legacy pairing: the usual default PIN
        hci_event_pin_code_request_get_bd_addr(packet, addr);
        gap_pin_code_response(addr, "0000");
        break;
    case HCI_EVENT_USER_CONFIRMATION_REQUEST:
        // Secure Simple Pairing, "just works": the user chose this printer on the page
        hci_event_user_confirmation_request_get_bd_addr(packet, addr);
        gap_ssp_confirmation_response(addr);
        break;
    case GAP_EVENT_DEDICATED_BONDING_COMPLETED: {
        uint8_t status = gap_event_dedicated_bonding_completed_get_status(packet);
        if (status == 0) {
            // BTstack closes the pairing connection now; the printer is
            // reached once it has closed (HCI_EVENT_DISCONNECTION_COMPLETE)
            pair_state = BT_PAIR_DONE;
            pair_settling = true;
            pair_settle_until = make_timeout_time_ms(PAIR_SETTLE_MS);
        } else {
            pair_state = BT_PAIR_FAILED;
            describe_error(pair_error, sizeof pair_error, status, "Pairing failed");
        }
        break;
    }

    case HCI_EVENT_DISCONNECTION_COMPLETE:
        if (pair_settling) {
            pair_settling = false;
            pair_to_save = true;
        }
        break;

    case RFCOMM_EVENT_CHANNEL_OPENED: {
        uint8_t status = rfcomm_event_channel_opened_get_status(packet);
        if (status) {
            fail_connection(status, "Could not connect");
            break;
        }
        conn_cid = rfcomm_event_channel_opened_get_rfcomm_cid(packet);
        conn_mtu = rfcomm_event_channel_opened_get_max_frame_size(packet);
        conn = CONN_OPEN;
        printf("Bluetooth: serial port open, frames of up to %u bytes\n", conn_mtu);
        if (conn_abandon) rfcomm_disconnect(conn_cid);
        break;
    }
    case RFCOMM_EVENT_CHANNEL_CLOSED:
        conn = CONN_CLOSED;
        conn_cid = 0;
        if (tx_left) tx_failed = true;
        break;
    case RFCOMM_EVENT_CAN_SEND_NOW:
        on_can_send_now();
        break;
    default:
        break;
    }
}

// ---------------------------------------------------------------- connection: main loop

/** Start an attempt: SDP for the serial port's channel, then RFCOMM (lock held) */
static void start_attempt(void) {
    conn_channel = 0;
    conn_cid = 0;
    conn_failed = false;
    conn_status = 0;
    conn_error[0] = '\0';
    rx_start = rx_count = 0;
    out_len = 0;
    conn = CONN_SDP;
    sdp_registration.callback = start_sdp_query;
    sdp_client_register_query_callback(&sdp_registration);
}

const char *bt_open(const uint8_t addr[6], uint32_t timeout_ms) {
    if (!ready) return "Bluetooth is not running.";
    cyw43_arch_lwip_begin();
    if (conn == CONN_OPEN && memcmp(conn_addr, addr, 6) == 0) {
        cyw43_arch_lwip_end();
        return NULL;
    }
    if (conn != CONN_CLOSED || pair_state == BT_PAIR_BUSY || inquiring || naming) {
        cyw43_arch_lwip_end();
        return "Bluetooth is busy; try again in a few seconds.";
    }
    memcpy(conn_addr, addr, 6);
    conn_abandon = false;
    start_attempt();
    cyw43_arch_lwip_end();

    absolute_time_t until = make_timeout_time_ms(timeout_ms);
    for (;;) {
        if (conn == CONN_OPEN) return NULL;
        if (conn_failed) {
            // A connection to the printer that is still closing, such as the
            // one pairing used, makes the radio refuse a new one for a moment
            bool closing = conn_status == ERROR_CODE_ACL_CONNECTION_ALREADY_EXISTS ||
                           conn_status == ERROR_CODE_COMMAND_DISALLOWED;
            if (!closing || absolute_time_diff_us(get_absolute_time(), until) < 2 * RETRY_DELAY_MS * 1000ll)
                return conn_error;
            sleep_ms(RETRY_DELAY_MS);
            cyw43_arch_lwip_begin();
            start_attempt();
            cyw43_arch_lwip_end();
            continue;
        }
        if (time_reached(until)) {
            cyw43_arch_lwip_begin();
            conn_abandon = true;
            if (conn == CONN_OPEN || (conn == CONN_RFCOMM && conn_cid)) rfcomm_disconnect(conn_cid);
            cyw43_arch_lwip_end();
            return "The printer did not answer in time. Is it on and in range?";
        }
        sleep_ms(5);
    }
}

void bt_close(void) {
    cyw43_arch_lwip_begin();
    bool open = conn == CONN_OPEN;
    if (open) rfcomm_disconnect(conn_cid);
    cyw43_arch_lwip_end();
    if (!open) return;
    absolute_time_t until = make_timeout_time_ms(CLOSE_TIMEOUT_MS);
    while (conn == CONN_OPEN && !time_reached(until)) sleep_ms(5);
}

bool bt_is_open(void) {
    return conn == CONN_OPEN;
}

// ---------------------------------------------------------------- the printer transport

/** Send len bytes now, in frames as large as the connection takes */
static int send_now(const uint8_t *data, size_t len) {
    if (!len) return 0;
    cyw43_arch_lwip_begin();
    if (conn != CONN_OPEN) {
        cyw43_arch_lwip_end();
        return -1;
    }
    tx_data = data;
    tx_left = len;
    tx_failed = false;
    rfcomm_request_can_send_now_event(conn_cid);
    cyw43_arch_lwip_end();

    absolute_time_t until = make_timeout_time_ms(SEND_TIMEOUT_MS);
    while (tx_left && !tx_failed) {
        if (time_reached(until)) {
            cyw43_arch_lwip_begin();
            tx_left = 0; // the handler must not touch the caller's buffer any more
            cyw43_arch_lwip_end();
            return -1;
        }
        sleep_us(200);
    }
    return tx_failed ? -1 : 0;
}

int bt_flush(void) {
    int err = send_now(out, out_len);
    out_len = 0;
    return err;
}

static int t_send(void *ctx, const uint8_t *data, size_t len) {
    (void)ctx;
    if (conn != CONN_OPEN) return -1;
    while (len) {
        size_t n = OUT_SIZE - out_len < len ? OUT_SIZE - out_len : len;
        memcpy(out + out_len, data, n);
        out_len += n;
        data += n;
        len -= n;
        if (out_len == OUT_SIZE && bt_flush()) return -1;
    }
    return 0;
}

static bool t_receive(void *ctx, uint8_t *buf, size_t n, uint32_t timeout_ms) {
    (void)ctx;
    if (n > RX_SIZE) return false;
    if (bt_flush()) return false; // a reply only comes once the request has gone
    absolute_time_t until = make_timeout_time_ms(timeout_ms);
    for (;;) {
        cyw43_arch_lwip_begin();
        bool got = rx_count >= n;
        if (got) {
            for (size_t i = 0; i < n; ++i) buf[i] = rx[(rx_start + i) % RX_SIZE];
            rx_start = (rx_start + n) % RX_SIZE;
            rx_count -= n;
        }
        bool open = conn == CONN_OPEN;
        cyw43_arch_lwip_end();
        if (got) return true;
        if (!open || time_reached(until)) return false;
        sleep_ms(1);
    }
}

static void t_flush_input(void *ctx) {
    (void)ctx;
    cyw43_arch_lwip_begin();
    rx_start = rx_count = 0;
    cyw43_arch_lwip_end();
}

printer_transport_t bt_transport(void) {
    return (printer_transport_t){.ctx = NULL, .send = t_send, .receive = t_receive, .flush_input = t_flush_input};
}

// ---------------------------------------------------------------- start

bool bt_ready(void) {
    return ready;
}

void bt_init(void) {
    cyw43_arch_lwip_begin();
    l2cap_init();
    rfcomm_init();
    // "00:00:00:00:00:00" is replaced with the device's own address
    gap_set_local_name("P-Touch Label Studio 00:00:00:00:00:00");
    // While it calls a device that does not answer, the shared radio gives
    // Bluetooth priority and Wi-Fi stalls: give up after about 5 seconds, not
    // BTstack's default 15. A printer that is on answers within a second.
    gap_set_page_timeout(0x2000);
    gap_ssp_set_io_capability(SSP_IO_CAPABILITY_NO_INPUT_NO_OUTPUT);
    gap_ssp_set_authentication_requirement(SSP_IO_AUTHREQ_MITM_PROTECTION_NOT_REQUIRED_GENERAL_BONDING);
    // the device connects to the printer; nothing needs to find or reach it
    gap_discoverable_control(0);
    gap_connectable_control(0);
    hci_registration.callback = packet_handler;
    hci_add_event_handler(&hci_registration);
    hci_power_control(HCI_POWER_ON);
    cyw43_arch_lwip_end();
}
