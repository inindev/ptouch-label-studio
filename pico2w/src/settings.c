// Settings in one flash sector: a header with a version and a CRC-32, then
// the settings. A damaged or missing record means the defaults, which in turn
// mean setup mode.

#include "settings.h"

#include <ctype.h>
#include <stddef.h>
#include <string.h>

#include "hardware/flash.h"
#include "pico/btstack_flash_bank.h"
#include "pico/flash.h"

settings_t settings;

// Flash from the end: the last sector stays free on the RP2350 (the SDK's
// workaround for erratum RP2350-E10), BTstack keeps its pairing keys in the
// two below it (PICO_FLASH_BANK_STORAGE_OFFSET), and the settings take the
// sector below those.
#define SETTINGS_OFFSET (PICO_FLASH_SIZE_BYTES - 4 * FLASH_SECTOR_SIZE)
static_assert(SETTINGS_OFFSET + FLASH_SECTOR_SIZE <= PICO_FLASH_BANK_STORAGE_OFFSET,
              "the settings sector overlaps BTstack's flash bank");

#define SETTINGS_MAGIC 0x534c5450u // "PTLS"
#define SETTINGS_VERSION 1

typedef struct {
    uint32_t magic;
    uint16_t version;
    uint16_t length; // sizeof(settings_t) when written
    uint32_t crc;    // CRC-32 of the settings
    settings_t s;
} record_t;

static_assert(sizeof(record_t) <= FLASH_PAGE_SIZE, "settings record must fit in one flash page");

extern char __flash_binary_end; // from the linker script

static uint32_t crc32(const void *data, size_t len) {
    const uint8_t *p = data;
    uint32_t crc = 0xffffffffu;
    while (len--) {
        crc ^= *p++;
        for (int k = 0; k < 8; ++k) crc = (crc >> 1) ^ (0xedb88320u & -(crc & 1));
    }
    return ~crc;
}

void settings_defaults(settings_t *s) {
    memset(s, 0, sizeof *s);
    strcpy(s->hostname, SETTINGS_DEFAULT_HOSTNAME);
}

/** Make the strings safe to use whatever is in flash */
static void terminate(settings_t *s) {
    s->ssid[sizeof s->ssid - 1] = '\0';
    s->password[sizeof s->password - 1] = '\0';
    s->hostname[sizeof s->hostname - 1] = '\0';
    s->bt_name[sizeof s->bt_name - 1] = '\0';
}

bool settings_load(void) {
    const record_t *r = (const record_t *)(XIP_BASE + SETTINGS_OFFSET);
    if (r->magic == SETTINGS_MAGIC && r->version == SETTINGS_VERSION && r->length == sizeof(settings_t) &&
        r->crc == crc32(&r->s, sizeof r->s)) {
        settings = r->s;
        terminate(&settings);
        if (settings_check_hostname(settings.hostname)) strcpy(settings.hostname, SETTINGS_DEFAULT_HOSTNAME);
        return true;
    }
    settings_defaults(&settings);
    return false;
}

static void write_record(void *param) {
    const record_t *r = param;
    // the page is written whole; the rest of the record's page is 0xff
    static uint8_t page[FLASH_PAGE_SIZE];
    memset(page, 0xff, sizeof page);
    memcpy(page, r, sizeof *r);
    flash_range_erase(SETTINGS_OFFSET, FLASH_SECTOR_SIZE);
    flash_range_program(SETTINGS_OFFSET, page, sizeof page);
}

bool settings_save(const settings_t *s) {
    // never write over the program itself
    if ((uintptr_t)&__flash_binary_end - XIP_BASE > SETTINGS_OFFSET) return false;
    static record_t r;
    memset(&r, 0, sizeof r);
    r.magic = SETTINGS_MAGIC;
    r.version = SETTINGS_VERSION;
    r.length = sizeof(settings_t);
    r.s = *s;
    terminate(&r.s);
    r.crc = crc32(&r.s, sizeof r.s);
    if (flash_safe_execute(write_record, &r, 1000) != PICO_OK) return false;
    const record_t *check = (const record_t *)(XIP_BASE + SETTINGS_OFFSET);
    return memcmp(check, &r, sizeof r) == 0;
}

const char *settings_check_ssid(const char *ssid) {
    size_t n = strlen(ssid);
    if (n == 0) return "Enter the network name.";
    if (n > SETTINGS_SSID_MAX) return "The network name is longer than 32 bytes.";
    return NULL;
}

const char *settings_check_password(const char *pw) {
    size_t n = strlen(pw);
    if (n == 0) return NULL; // open network
    if (n == 64) {
        for (size_t i = 0; i < n; ++i)
            if (!isxdigit((unsigned char)pw[i])) return "A 64-character password must be hexadecimal.";
        return NULL;
    }
    if (n < 8 || n > 63) return "The password must be 8 to 63 characters (or empty for an open network).";
    return NULL;
}

const char *settings_check_hostname(const char *h) {
    size_t n = strlen(h);
    if (n == 0 || n > SETTINGS_HOSTNAME_MAX) return "The device name must be 1 to 32 characters.";
    for (size_t i = 0; i < n; ++i) {
        char c = h[i];
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-'))
            return "The device name may use only lowercase letters, digits and hyphens.";
    }
    if (h[0] == '-' || h[n - 1] == '-') return "The device name cannot start or end with a hyphen.";
    return NULL;
}
