// Brother P-Touch raster protocol for the PT-P710BT and PT-D610BT: a port of
// the label editor's src/printer.ts, byte for byte (tests/ checks this).
//
// Plain C with no Pico SDK calls, so it also builds on a computer for the
// tests. The printer is reached through a transport: Bluetooth or USB on the
// device, a recording fake in the tests.

#ifndef PRINTER_H
#define PRINTER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// ---------------------------------------------------------------- models and tapes

typedef struct {
    const char *name;
    uint16_t pid;       // USB product ID
    uint8_t max_px;     // print head pins
    uint16_t dpi;
    bool packbits;      // raster lines in PackBits framing
    bool p700_init;     // raster mode by ESC i a 1, which answers with a status
    bool info_cmd;      // send print information (ESC i z)
    bool d460bt_magic;  // PT-D460BT family setup; chains with ESC i K
    bool has_precut;    // auto cut (ESC i M)
    int8_t pin_offset;
    uint8_t leader_mm;  // blank tape between the cutter and the print head
} printer_model_t;

extern const printer_model_t printer_models[];
extern const int printer_model_count;

#define PRINTER_BROTHER_VID 0x04f9

const printer_model_t *printer_model_by_pid(uint16_t pid);
/** The model whose name starts a Bluetooth device name ("PT-P710BT1234") */
const printer_model_t *printer_model_by_name(const char *device_name);

/** Printable height in dots for a tape width in mm, or 0 if unknown */
int printer_tape_px(const printer_model_t *m, int width_mm);

// ---------------------------------------------------------------- status

typedef struct {
    uint8_t raw[32];
    uint8_t model_code;
    uint8_t media_width_mm;
    uint8_t media_type;
    uint8_t tape_color;
    uint8_t text_color;
    uint16_t errors;           // known error bits (PRINTER_ERROR_*); printing is refused while any is set
    uint16_t other_error_bits; // error bits without a known meaning; reported only
} printer_status_t;

// error bits: status byte 8 in the low byte, byte 9 in the high byte
#define PRINTER_ERROR_NO_MEDIA 0x0001
#define PRINTER_ERROR_CUTTER_JAM 0x0004
#define PRINTER_ERROR_WEAK_BATTERIES 0x0008
#define PRINTER_ERROR_HIGH_VOLTAGE_ADAPTER 0x0040
#define PRINTER_ERROR_WRONG_MEDIA 0x0100
#define PRINTER_ERROR_COVER_OPEN 0x1000
#define PRINTER_ERROR_OVERHEATING 0x2000

/** Parse a 32-byte status reply. Returns false if it is not one. */
bool printer_parse_status(const uint8_t raw[32], printer_status_t *st);

/** Names of the known errors set in st, in the order printer.ts lists them;
    returns how many were written to names (at most max). */
int printer_error_names(const printer_status_t *st, const char **names, int max);

/** "Laminated tape" and so on; NULL for an unknown code */
const char *printer_media_name(uint8_t media_type);

// ---------------------------------------------------------------- printing

typedef struct {
    void *ctx;
    /** Send all of data; return 0, or nonzero on failure */
    int (*send)(void *ctx, const uint8_t *data, size_t len);
    /** Wait up to timeout_ms for exactly n bytes; return true if they came */
    bool (*receive)(void *ctx, uint8_t *buf, size_t n, uint32_t timeout_ms);
    /** Drop anything received but not yet read */
    void (*flush_input)(void *ctx);
} printer_transport_t;

typedef struct {
    const printer_model_t *model;
    printer_transport_t transport;
    printer_status_t status;
    bool has_status;
} printer_t;

/** A 1-bit label: `width` raster lines along the tape, each
    ceil(height / 8) bytes; bit 7 of a line's first byte is the top edge of
    the label, as the image is seen. */
typedef struct {
    uint32_t width;
    uint16_t height;
    const uint8_t *lines;
} printer_bitmap_t;

typedef struct {
    uint16_t copies;
    bool chain;  // skip the final feed and cut
    bool precut; // auto cut: cut before the label, and between copies
    int feed;    // blank tape before and after, in dots; negative: printer default
} printer_options_t;

typedef enum {
    PRINTER_OK = 0,
    PRINTER_ERR_TRANSPORT,     // a send failed
    PRINTER_ERR_NO_STATUS,     // no status reply
    PRINTER_ERR_BAD_STATUS,    // a reply that is not a status
    PRINTER_ERR_PRINTER,       // the printer reports an error (status.errors)
    PRINTER_ERR_UNKNOWN_TAPE,  // tape width not in the tape table
    PRINTER_ERR_HEIGHT,        // the label's height does not match the tape
    PRINTER_ERR_EMPTY,         // nothing to print
    PRINTER_ERR_ARGUMENT,
} printer_result_t;

const char *printer_result_text(printer_result_t r);

void printer_setup(printer_t *p, const printer_model_t *model, printer_transport_t transport);

/** Reset: 100 zero bytes, then ESC @ */
printer_result_t printer_reset(printer_t *p);

/** Request and read the status (ESC i S); on success p->status holds it */
printer_result_t printer_get_status(printer_t *p, uint32_t timeout_ms);

/** Called before each copy */
typedef void (*printer_progress_fn)(void *ctx, int copy, int copies);

/** Print the label, as many copies as asked, in one job. Resets the printer
    and reads its status first; refuses to print if it reports an error or
    the label does not match the loaded tape. */
printer_result_t printer_print(printer_t *p, const printer_bitmap_t *bm, const printer_options_t *opt,
                               printer_progress_fn progress, void *progress_ctx);

#endif
