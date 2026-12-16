// A port of the label editor's src/printer.ts; the comments name the
// TypeScript functions each part matches.

#include "printer.h"

#include <string.h>

#define ESC 0x1b
#define STATUS_TIMEOUT_MS 3000
#define RASTER_MODE_REPLY_TIMEOUT_MS 1000

// ---------------------------------------------------------------- models and tapes

// MODELS
const printer_model_t printer_models[] = {
    {
        .name = "PT-P710BT",
        .pid = 0x20af,
        .max_px = 128,
        .dpi = 180,
        .packbits = true,
        .p700_init = false,
        .info_cmd = false,
        .d460bt_magic = false,
        .has_precut = true,
        .pin_offset = 0,
        .leader_mm = 20,
    },
    {
        .name = "PT-D610BT",
        .pid = 0x20e1,
        .max_px = 128,
        .dpi = 180,
        .packbits = false,
        .p700_init = true,
        .info_cmd = true,
        .d460bt_magic = true,
        .has_precut = true,
        .pin_offset = 0,
        .leader_mm = 20,
    },
};
const int printer_model_count = sizeof printer_models / sizeof printer_models[0];

const printer_model_t *printer_model_by_pid(uint16_t pid) {
    for (int i = 0; i < printer_model_count; ++i)
        if (printer_models[i].pid == pid) return &printer_models[i];
    return NULL;
}

const printer_model_t *printer_model_by_name(const char *device_name) {
    for (int i = 0; i < printer_model_count; ++i) {
        size_t n = strlen(printer_models[i].name);
        if (strncmp(device_name, printer_models[i].name, n) == 0) return &printer_models[i];
    }
    return NULL;
}

// TAPES: printable height in dots at 180 dpi, by tape width in mm
static const struct {
    uint8_t mm;
    uint8_t px;
} tapes[] = {
    {4, 24}, // 3.5 mm
    {6, 32}, {9, 52}, {12, 76}, {18, 120}, {24, 128},
};

// tapePx()
int printer_tape_px(const printer_model_t *m, int width_mm) {
    for (size_t i = 0; i < sizeof tapes / sizeof tapes[0]; ++i)
        if (tapes[i].mm == width_mm) return tapes[i].px < m->max_px ? tapes[i].px : m->max_px;
    return 0;
}

// ---------------------------------------------------------------- status

// MEDIA_TYPES
const char *printer_media_name(uint8_t media_type) {
    switch (media_type) {
    case 0x00: return "No media";
    case 0x01: return "Laminated tape";
    case 0x03: return "Non-laminated tape";
    case 0x04: return "Fabric tape";
    case 0x11: return "Heat-shrink tube";
    case 0x13: return "Flexi tape";
    case 0x14: return "Flexible ID tape";
    case 0x15: return "Satin tape";
    case 0x17: return "Heat-shrink tube";
    case 0xff: return "Incompatible tape";
    default: return NULL;
    }
}

// ERRORS_1 and ERRORS_2, in order
static const struct {
    uint16_t bit;
    const char *name;
} error_names[] = {
    {PRINTER_ERROR_NO_MEDIA, "no media"},
    {PRINTER_ERROR_CUTTER_JAM, "cutter jam"},
    {PRINTER_ERROR_WEAK_BATTERIES, "weak batteries"},
    {PRINTER_ERROR_HIGH_VOLTAGE_ADAPTER, "high-voltage adapter"},
    {PRINTER_ERROR_WRONG_MEDIA, "wrong media"},
    {PRINTER_ERROR_COVER_OPEN, "cover open"},
    {PRINTER_ERROR_OVERHEATING, "overheating"},
};

#define KNOWN_ERRORS_1 0x4d // byte 8
#define KNOWN_ERRORS_2 0x31 // byte 9

// parseStatus(), with the reply check from getStatus()
bool printer_parse_status(const uint8_t b[32], printer_status_t *st) {
    if (b[0] != 0x80 || b[1] != 0x20) return false;
    memcpy(st->raw, b, 32);
    st->model_code = b[4];
    st->errors = (uint16_t)((b[8] & KNOWN_ERRORS_1) | ((b[9] & KNOWN_ERRORS_2) << 8));
    st->other_error_bits = (uint16_t)((b[8] & ~KNOWN_ERRORS_1 & 0xff) | ((b[9] & ~KNOWN_ERRORS_2 & 0xff) << 8));
    st->media_width_mm = b[10];
    st->media_type = b[11];
    st->tape_color = b[24];
    st->text_color = b[25];
    return true;
}

int printer_error_names(const printer_status_t *st, const char **names, int max) {
    int n = 0;
    for (size_t i = 0; i < sizeof error_names / sizeof error_names[0]; ++i)
        if ((st->errors & error_names[i].bit) && n < max) names[n++] = error_names[i].name;
    return n;
}

const char *printer_result_text(printer_result_t r) {
    switch (r) {
    case PRINTER_OK: return "done";
    case PRINTER_ERR_TRANSPORT: return "the connection to the printer failed";
    case PRINTER_ERR_NO_STATUS: return "no status reply from the printer";
    case PRINTER_ERR_BAD_STATUS: return "unexpected status reply";
    case PRINTER_ERR_PRINTER: return "the printer reports an error";
    case PRINTER_ERR_UNKNOWN_TAPE: return "unknown tape width";
    case PRINTER_ERR_HEIGHT: return "the label does not match the loaded tape";
    case PRINTER_ERR_EMPTY: return "nothing to print";
    case PRINTER_ERR_ARGUMENT: return "invalid request";
    }
    return "unknown error";
}

// ---------------------------------------------------------------- commands

void printer_setup(printer_t *p, const printer_model_t *model, printer_transport_t transport) {
    memset(p, 0, sizeof *p);
    p->model = model;
    p->transport = transport;
}

static printer_result_t send(printer_t *p, const uint8_t *data, size_t len) {
    return p->transport.send(p->transport.ctx, data, len) == 0 ? PRINTER_OK : PRINTER_ERR_TRANSPORT;
}

#define SEND(...)                                                                                                     \
    do {                                                                                                              \
        const uint8_t cmd_[] = {__VA_ARGS__};                                                                         \
        printer_result_t r_ = send(p, cmd_, sizeof cmd_);                                                             \
        if (r_) return r_;                                                                                            \
    } while (0)

#define TRY(x)                                                                                                        \
    do {                                                                                                              \
        printer_result_t r_ = (x);                                                                                    \
        if (r_) return r_;                                                                                            \
    } while (0)

// init(): 100 zero bytes to clear the buffer, then ESC @
printer_result_t printer_reset(printer_t *p) {
    uint8_t cmd[102] = {0};
    cmd[100] = ESC;
    cmd[101] = 0x40;
    return send(p, cmd, sizeof cmd);
}

// getStatus(): ESC i S, then a 32-byte reply
printer_result_t printer_get_status(printer_t *p, uint32_t timeout_ms) {
    p->transport.flush_input(p->transport.ctx);
    SEND(ESC, 0x69, 0x53);
    uint8_t b[32];
    if (!p->transport.receive(p->transport.ctx, b, sizeof b, timeout_ms)) return PRINTER_ERR_NO_STATUS;
    if (!printer_parse_status(b, &p->status)) return PRINTER_ERR_BAD_STATUS;
    p->has_status = true;
    return PRINTER_OK;
}

// rasterStart()
static printer_result_t raster_start(printer_t *p) {
    if (p->model->p700_init) {
        p->transport.flush_input(p->transport.ctx);
        SEND(ESC, 0x69, 0x61, 0x01); // ESC i a 1: raster mode
        // the printer answers with a status reply; discard it
        uint8_t discard[32];
        p->transport.receive(p->transport.ctx, discard, sizeof discard, RASTER_MODE_REPLY_TIMEOUT_MS);
        return PRINTER_OK;
    }
    SEND(ESC, 0x69, 0x52, 0x01); // ESC i R 1: raster graphics
    return PRINTER_OK;
}

// infoCmd(): ESC i z, print information
static printer_result_t info_cmd(printer_t *p, uint32_t raster_lines) {
    uint8_t cmd[13] = {ESC, 0x69, 0x7a};
    cmd[5] = p->has_status ? p->status.media_width_mm : 0;
    cmd[7] = (uint8_t)(raster_lines & 0xff);
    cmd[8] = (uint8_t)((raster_lines >> 8) & 0xff);
    cmd[9] = (uint8_t)((raster_lines >> 16) & 0xff);
    cmd[10] = (uint8_t)((raster_lines >> 24) & 0xff);
    if (p->model->d460bt_magic) cmd[11] = 0x02; // feed the end of the label and stop cleanly
    return send(p, cmd, sizeof cmd);
}

// rasterLine(): G n1 n2 data; on PackBits printers a single uncompressed run
static printer_result_t raster_line(printer_t *p, const uint8_t *line, uint8_t len) {
    uint8_t buf[4 + 32];
    size_t n;
    if (p->model->packbits) {
        buf[0] = 0x47;
        buf[1] = (uint8_t)(len + 1);
        buf[2] = 0;
        buf[3] = (uint8_t)(len - 1);
        memcpy(buf + 4, line, len);
        n = 4u + len;
    } else {
        buf[0] = 0x47;
        buf[1] = len;
        buf[2] = 0;
        memcpy(buf + 3, line, len);
        n = 3u + len;
    }
    return send(p, buf, n);
}

// printImage()
static printer_result_t print_image(printer_t *p, const printer_bitmap_t *bm, const printer_options_t *opt) {
    const printer_model_t *m = p->model;
    if (m->packbits) SEND(0x4d, 0x02); // M 02: PackBits mode
    TRY(raster_start(p));
    if (m->info_cmd) TRY(info_cmd(p, bm->width));
    if (m->d460bt_magic) SEND(ESC, 0x69, 0x64, 0x01, 0x00, 0x4d, 0x00);
    if (m->has_precut && opt->precut) SEND(ESC, 0x69, 0x4d, 0x40); // ESC i M: auto cut
    if (m->d460bt_magic && opt->chain) {
        // ESC i K 00 plus one extra 00 byte, as sent by the implementation
        // this was tested against
        SEND(ESC, 0x69, 0x4b, 0x00, 0x00);
    }
    if (opt->feed >= 0) {
        // ESC i d: margin (feed) in dots; after the D460BT magic, which sets its own
        SEND(ESC, 0x69, 0x64, (uint8_t)(opt->feed & 0xff), (uint8_t)((opt->feed >> 8) & 0xff));
    }
    const uint8_t line_bytes = (uint8_t)(m->max_px / 8);
    const int offset = m->max_px / 2 - bm->height / 2 + m->pin_offset; // center on the print head
    const size_t in_bytes = (bm->height + 7u) / 8u;
    for (uint32_t x = 0; x < bm->width; ++x) {
        const uint8_t *in = bm->lines + (size_t)x * in_bytes;
        uint8_t line[32] = {0};
        for (int i = 0; i < bm->height; ++i) {
            int y = bm->height - 1 - i; // pin offset + i prints image row y
            if (in[y >> 3] & (0x80 >> (y & 7))) {
                int pin = offset + i;
                if (pin >= 0 && pin < m->max_px) line[line_bytes - 1 - (pin >> 3)] |= (uint8_t)(1u << (pin & 7));
            }
        }
        TRY(raster_line(p, line, line_bytes));
    }
    return PRINTER_OK;
}

// finalize(): 0x1a prints and feeds (and cuts), 0x0c prints without
static printer_result_t finalize(printer_t *p, bool chain) {
    bool no_cut = chain && !p->model->d460bt_magic; // D460BT-style printers chain via ESC i K
    uint8_t cmd = no_cut ? 0x0c : 0x1a;
    return send(p, &cmd, 1);
}

// print()
printer_result_t printer_print(printer_t *p, const printer_bitmap_t *bm, const printer_options_t *opt,
                               printer_progress_fn progress, void *progress_ctx) {
    if (!bm || !opt || opt->copies < 1 || bm->height > p->model->max_px || (bm->width > 0 && !bm->lines))
        return PRINTER_ERR_ARGUMENT;
    TRY(printer_reset(p));
    TRY(printer_get_status(p, STATUS_TIMEOUT_MS));
    if (p->status.errors) return PRINTER_ERR_PRINTER;
    int px = printer_tape_px(p->model, p->status.media_width_mm);
    if (px == 0) return PRINTER_ERR_UNKNOWN_TAPE;
    if (bm->height != px) return PRINTER_ERR_HEIGHT;
    if (bm->width < 1) return PRINTER_ERR_EMPTY;
    for (int n = 1; n <= opt->copies; ++n) {
        if (progress) progress(progress_ctx, n, opt->copies);
        TRY(print_image(p, bm, opt));
        // every copy but the last ends with "print"; the last with "print with feeding"
        TRY(finalize(p, opt->chain || n < opt->copies));
    }
    return PRINTER_OK;
}
