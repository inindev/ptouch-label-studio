// The printer as the web service sees it: connected when needed, its status
// read and kept with the time it was read, print jobs run one at a time, and
// the connection closed after a minute idle so the printer can switch itself
// off.
//
// printer_service_poll() runs in the main loop and may block while it
// connects or prints. The other calls are made with the lwIP lock held, as
// from the HTTP handlers.

#ifndef PRINTER_SERVICE_H
#define PRINTER_SERVICE_H

#include <stdbool.h>
#include <stdint.h>

#include "pico/time.h"
#include "printer.h"

// The longest label taken: about 1 m at 180 dpi, 16 bytes a raster line
#define PRINTER_MAX_LINES 7100
#define PRINTER_MAX_COPIES 99

typedef struct {
    bool connected;
    bool busy; // connecting, or reading the status
    const printer_model_t *model; // from the paired printer's name; NULL if unknown
    bool has_status;
    printer_status_t status;
    absolute_time_t status_time;
    char error[128]; // why the last attempt failed; empty if it did not
} printer_state_t;

typedef enum { JOB_NONE, JOB_QUEUED, JOB_PRINTING, JOB_DONE, JOB_FAILED } job_state_t;

typedef struct {
    uint32_t id;
    job_state_t state;
    int copy, copies;
    char error[128]; // for JOB_FAILED
} printer_job_t;

/** Main loop: run a queued job or a requested status read, close an idle
    connection */
void printer_service_poll(void);

/** Read the printer's status again, connecting if needed (lock held) */
void printer_service_request_refresh(void);

/** Search for printers. A printer that is connected cannot be found, so
    the connection is closed first, in the main loop (lock held) */
void printer_service_request_scan(void);
/** True from the request until the search has started */
bool printer_service_scan_pending(void);

/** The state, for /api/status (lock held) */
const printer_state_t *printer_service_state(void);

/** The latest job, kept after it ends (lock held) */
const printer_job_t *printer_service_job(void);

// ---------------------------------------------------------------- uploading a job (lock held)

/** The buffer for a job's raster lines, PRINTER_MAX_LINES * 16 bytes, or
    NULL if a job is uploading, waiting or printing */
uint8_t *printer_service_begin_upload(void);
/** Data arrived: an upload that stalls for 30 seconds is given up */
void printer_service_upload_activity(void);
void printer_service_cancel_upload(void);
/** The upload is complete: queue the job; returns its id */
uint32_t printer_service_submit(uint32_t width, uint16_t height, uint16_t copies, bool chain, bool precut);

/** Forget the status and close the connection, after the printer changes
    (main loop) */
void printer_service_reset(void);

#endif
