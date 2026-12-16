// The printer as the web service sees it: see printer_service.h.

#include "printer_service.h"

#include <stdio.h>
#include <string.h>

#include "bt.h"
#include "pico/cyw43_arch.h"
#include "settings.h"

#define CONNECT_TIMEOUT_MS 20000
#define STATUS_TIMEOUT_MS 3000
#define IDLE_CLOSE_MS 60000
#define UPLOAD_STALL_MS 30000
#define FEED_DOTS 1 // the padding is part of the image, as the label editor sends it

// written under the lock, read by the HTTP handlers
static printer_state_t state;
static printer_job_t job;
static uint32_t next_job_id = 1;

static volatile bool refresh_requested;
static volatile bool scan_requested;
static bool started;
static absolute_time_t last_used;

// the job being uploaded or printed: one at a time
static uint8_t job_lines[PRINTER_MAX_LINES * 16];
static struct {
    bool claimed; // the buffer is in use, from the upload until the job ends
    bool submitted;
    absolute_time_t activity;
    uint32_t width;
    uint16_t height, copies;
    bool chain, precut;
} upload;

// ---------------------------------------------------------------- requests (lock held)

void printer_service_request_refresh(void) {
    refresh_requested = true;
}

void printer_service_request_scan(void) {
    scan_requested = true;
}

bool printer_service_scan_pending(void) {
    return scan_requested;
}

const printer_state_t *printer_service_state(void) {
    return &state;
}

const printer_job_t *printer_service_job(void) {
    return &job;
}

uint8_t *printer_service_begin_upload(void) {
    if (upload.claimed) return NULL;
    memset(&upload, 0, sizeof upload);
    upload.claimed = true;
    upload.activity = get_absolute_time();
    return job_lines;
}

void printer_service_upload_activity(void) {
    upload.activity = get_absolute_time();
}

void printer_service_cancel_upload(void) {
    if (!upload.submitted) upload.claimed = false;
}

uint32_t printer_service_submit(uint32_t width, uint16_t height, uint16_t copies, bool chain, bool precut) {
    upload.submitted = true;
    upload.width = width;
    upload.height = height;
    upload.copies = copies;
    upload.chain = chain;
    upload.precut = precut;
    memset(&job, 0, sizeof job);
    job.id = next_job_id++;
    job.state = JOB_QUEUED;
    job.copies = copies;
    return job.id;
}

// ---------------------------------------------------------------- the connection (main loop)

static void set_error(const char *text) {
    cyw43_arch_lwip_begin();
    snprintf(state.error, sizeof state.error, "%s", text);
    state.busy = false;
    state.connected = bt_is_open();
    cyw43_arch_lwip_end();
}

/** Keep a status read by the protocol, with the time */
static void keep_status(const printer_t *p) {
    cyw43_arch_lwip_begin();
    state.status = p->status;
    state.has_status = true;
    state.status_time = get_absolute_time();
    state.error[0] = '\0';
    state.busy = false;
    state.connected = bt_is_open();
    cyw43_arch_lwip_end();
}

/** Connect to the paired printer, and set up p for it. Returns NULL, or
    why not, also kept as the state's error. */
static const char *connect_printer(printer_t *p, bool *was_open) {
    static char why[128];
    if (bt_addr_is_zero(settings.bt_addr)) {
        snprintf(why, sizeof why, "No printer is paired: pair one on the setup page.");
        set_error(why);
        return why;
    }
    const printer_model_t *model = printer_model_by_name(settings.bt_name);
    cyw43_arch_lwip_begin();
    state.model = model;
    state.busy = true;
    cyw43_arch_lwip_end();
    if (!model) {
        snprintf(why, sizeof why, "\"%s\" is not a printer this firmware knows.", settings.bt_name);
        set_error(why);
        return why;
    }
    *was_open = bt_is_open();
    const char *err = bt_open(settings.bt_addr, CONNECT_TIMEOUT_MS);
    if (err) {
        printf("Printer: %s\n", err);
        snprintf(why, sizeof why, "%s", err);
        set_error(why);
        return why;
    }
    if (!*was_open) printf("Printer: connected to %s\n", settings.bt_name);
    printer_setup(p, model, bt_transport());
    return NULL;
}

static void read_status(void) {
    printer_t p;
    bool was_open;
    if (connect_printer(&p, &was_open)) return;
    printer_result_t r = was_open ? PRINTER_OK : printer_reset(&p);
    if (r == PRINTER_OK) r = printer_get_status(&p, STATUS_TIMEOUT_MS);
    last_used = get_absolute_time();
    if (r != PRINTER_OK) {
        printf("Printer: %s\n", printer_result_text(r));
        set_error(printer_result_text(r));
        return;
    }
    keep_status(&p);
}

// ---------------------------------------------------------------- printing (main loop)

static void job_progress(void *ctx, int copy, int copies) {
    (void)ctx;
    cyw43_arch_lwip_begin();
    job.state = JOB_PRINTING;
    job.copy = copy;
    job.copies = copies;
    cyw43_arch_lwip_end();
}

static void end_job(job_state_t how, const char *error) {
    cyw43_arch_lwip_begin();
    job.state = how;
    if (error) snprintf(job.error, sizeof job.error, "%s", error);
    upload.claimed = false;
    cyw43_arch_lwip_end();
}

/** What went wrong, for the user, as the label editor words it */
static void describe_failure(printer_result_t r, const printer_t *p, char *out, size_t size) {
    const printer_status_t *st = &p->status;
    if (r == PRINTER_ERR_PRINTER) {
        const char *names[16];
        int n = printer_error_names(st, names, 16);
        int len = snprintf(out, size, "Printer reports: ");
        for (int i = 0; i < n && len > 0 && (size_t)len < size; ++i)
            len += snprintf(out + len, size - (size_t)len, "%s%s", i ? ", " : "", names[i]);
        if (!n) snprintf(out, size, "The printer reports an error");
    } else if (r == PRINTER_ERR_HEIGHT) {
        snprintf(out, size, "The label is %u dots high, but the loaded %u mm tape needs %d", upload.height,
                 st->media_width_mm, printer_tape_px(p->model, st->media_width_mm));
    } else if (r == PRINTER_ERR_UNKNOWN_TAPE) {
        snprintf(out, size, "Unknown tape width %u mm", st->media_width_mm);
    } else {
        snprintf(out, size, "%s", printer_result_text(r));
        if (out[0] >= 'a' && out[0] <= 'z') out[0] = (char)(out[0] - 'a' + 'A');
    }
}

static void run_job(void) {
    printf("Print job %lu: %lu lines, %u dots, %u cop%s\n", (unsigned long)job.id, (unsigned long)upload.width,
           upload.height, upload.copies, upload.copies == 1 ? "y" : "ies");
    printer_t p;
    bool was_open;
    const char *why = connect_printer(&p, &was_open);
    if (why) {
        end_job(JOB_FAILED, why);
        return;
    }
    cyw43_arch_lwip_begin();
    state.busy = false;
    job.state = JOB_PRINTING;
    cyw43_arch_lwip_end();

    printer_bitmap_t bm = {.width = upload.width, .height = upload.height, .lines = job_lines};
    printer_options_t opt = {.copies = upload.copies, .chain = upload.chain, .precut = upload.precut, .feed = FEED_DOTS};
    absolute_time_t t0 = get_absolute_time();
    printer_result_t r = printer_print(&p, &bm, &opt, job_progress, NULL);
    if (r == PRINTER_OK && bt_flush()) r = PRINTER_ERR_TRANSPORT;
    last_used = get_absolute_time();
    if (p.has_status) keep_status(&p);

    if (r == PRINTER_OK) {
        printf("Print job %lu: sent in %lu ms\n", (unsigned long)job.id,
               (unsigned long)(absolute_time_diff_us(t0, get_absolute_time()) / 1000));
        end_job(JOB_DONE, NULL);
    } else {
        char text[128];
        describe_failure(r, &p, text, sizeof text);
        printf("Print job %lu: %s\n", (unsigned long)job.id, text);
        end_job(JOB_FAILED, text);
    }
}

// ---------------------------------------------------------------- the main loop

void printer_service_poll(void) {
    if (scan_requested) {
        bt_close();
        cyw43_arch_lwip_begin();
        int err = bt_scan_start();
        scan_requested = false;
        cyw43_arch_lwip_end();
        if (err) printf("Bluetooth: the search could not start (%d)\n", err);
    }

    // an upload whose connection went away is given up
    cyw43_arch_lwip_begin();
    if (upload.claimed && !upload.submitted &&
        absolute_time_diff_us(upload.activity, get_absolute_time()) > UPLOAD_STALL_MS * 1000ll)
        upload.claimed = false;
    bool queued = job.state == JOB_QUEUED;
    cyw43_arch_lwip_end();

    if (!bt_ready()) return;
    if (!started) {
        // read the paired printer once at start, if it is on
        started = true;
        if (!bt_addr_is_zero(settings.bt_addr)) refresh_requested = true;
    }
    if (queued) {
        run_job();
    } else if (refresh_requested) {
        refresh_requested = false;
        read_status();
    }
    if (bt_is_open() && absolute_time_diff_us(last_used, get_absolute_time()) > IDLE_CLOSE_MS * 1000ll) {
        printf("Printer: idle, disconnecting\n");
        bt_close();
    }
    bool open = bt_is_open();
    if (open != state.connected) {
        cyw43_arch_lwip_begin();
        state.connected = open;
        cyw43_arch_lwip_end();
    }
}

void printer_service_reset(void) {
    bt_close();
    cyw43_arch_lwip_begin();
    memset(&state, 0, sizeof state);
    cyw43_arch_lwip_end();
}
