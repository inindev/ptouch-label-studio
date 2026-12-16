// The web service: lwIP's httpd with every response made here (custom files
// with their own headers), and POST handlers for the API.

#ifndef HTTP_API_H
#define HTTP_API_H

#include <stdbool.h>

#include "settings.h"

/** Start the HTTP server on port 80. */
void http_api_start(void);

/** Requests from the API that the main loop carries out, because they write
    flash or restart the device. Read and cleared under the network lock. */
typedef struct {
    bool save;    // write `settings` to flash, then restart
    bool restart; // restart
    bool forget_printer; // delete the paired printer's key and settings
    settings_t settings;
} http_api_request_t;

/** Take the pending request, if any; returns false if there is none. */
bool http_api_take_request(http_api_request_t *out);

#endif
