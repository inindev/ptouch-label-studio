// Routes:
//   GET  /                   the label editor (in setup mode: redirect to /setup)
//   GET  /setup              configuration page
//   GET  /api/status         device, printer and print job state
//   GET  /api/config         settings, without the Wi-Fi password
//   POST /api/config         change settings, then restart
//   POST /api/wifi/scan      start a scan for networks
//   GET  /api/wifi/networks  networks found by the last scan
//   POST /api/bt/scan        start a scan for Bluetooth printers
//   GET  /api/bt/devices     printers found, and the state of pairing
//   POST /api/bt/pair        pair with a printer found by the scan (addr=)
//   POST /api/bt/forget      forget the paired printer
//   POST /api/printer/refresh  read the printer's status again
//   POST /api/print          print a label: options in the query, raster lines
//                            in the body; answers 202 with the job's id
//   POST /api/restart        restart
// In setup mode every other path redirects to the configuration page, which
// is what makes phones and laptops open it by themselves (captive portal).
//
// Everything here runs in the network context, with the lwIP lock held.

#include "http_api.h"

#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "lwip/apps/fs.h"
#include "lwip/apps/httpd.h"
#include "pico/cyw43_arch.h"
#include "bt.h"
#include "pico/stdlib.h"
#include "printer_service.h"
#include "wifi.h"

// Pages with their HTTP headers, made by the build: web/setup.html, and the
// label editor from ../dist/index.html (gzipped)
extern const unsigned char setup_page[];
extern const unsigned int setup_page_len;
extern const unsigned char editor_page[];
extern const unsigned int editor_page_len;

#define SETUP_URL "http://192.168.4.1/setup"
#define MAX_POST_BODY 1024
#define MAX_POSTS 4

static http_api_request_t pending;

bool http_api_take_request(http_api_request_t *out) {
    if (!pending.save && !pending.restart && !pending.forget_printer) return false;
    *out = pending;
    memset(&pending, 0, sizeof pending);
    return true;
}

// ---------------------------------------------------------------- text buffer

typedef struct {
    char *p;
    size_t len, cap;
    bool failed; // out of memory
} buf_t;

static void buf_add(buf_t *b, const char *s, size_t n) {
    if (b->failed) return;
    if (b->len + n + 1 > b->cap) {
        size_t cap = b->cap ? b->cap * 2 : 512;
        while (cap < b->len + n + 1) cap *= 2;
        char *p = realloc(b->p, cap);
        if (!p) {
            b->failed = true;
            return;
        }
        b->p = p;
        b->cap = cap;
    }
    memcpy(b->p + b->len, s, n);
    b->len += n;
    b->p[b->len] = '\0';
}

static void buf_printf(buf_t *b, const char *fmt, ...) {
    char tmp[256];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(tmp, sizeof tmp, fmt, ap);
    va_end(ap);
    if (n > 0) buf_add(b, tmp, (size_t)n < sizeof tmp ? (size_t)n : sizeof tmp - 1);
}

/** A JSON string, quoted and escaped */
static void buf_json_string(buf_t *b, const char *s) {
    buf_add(b, "\"", 1);
    for (; *s; ++s) {
        unsigned char c = (unsigned char)*s;
        if (c == '"' || c == '\\') {
            char e[2] = {'\\', (char)c};
            buf_add(b, e, 2);
        } else if (c < 0x20) {
            buf_printf(b, "\\u%04x", c);
        } else {
            buf_add(b, (const char *)&c, 1);
        }
    }
    buf_add(b, "\"", 1);
}

// ---------------------------------------------------------------- responses

/** Give lwIP a whole response, headers included, that it frees when done */
static int respond(struct fs_file *file, int status, const char *type, const char *extra_headers, buf_t *body) {
    const char *reason = status == 200 ? "OK" : status == 202 ? "Accepted" : status == 302 ? "Found"
                       : status == 400 ? "Bad Request" : status == 404 ? "Not Found" : status == 409 ? "Conflict"
                       : status == 413 ? "Content Too Large" : "Internal Server Error";
    buf_t r = {0};
    buf_printf(&r,
               "HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %u\r\nCache-Control: no-store\r\n"
               "Connection: close\r\n%s\r\n",
               status, reason, type, body ? (unsigned)body->len : 0u, extra_headers ? extra_headers : "");
    if (body) {
        buf_add(&r, body->p ? body->p : "", body->len);
        free(body->p);
        if (body->failed) r.failed = true;
    }
    if (r.failed) {
        free(r.p);
        return 0; // lwIP answers 404 if it cannot be opened; out of memory is rare
    }
    file->data = r.p;
    file->len = (int)r.len;
    file->index = (int)r.len;
    file->flags = FS_FILE_FLAGS_HEADER_INCLUDED;
    file->pextension = r.p; // freed in fs_close_custom
    return 1;
}

static int respond_json(struct fs_file *file, int status, buf_t *body) {
    return respond(file, status, "application/json", NULL, body);
}

static int respond_error(struct fs_file *file, int status, const char *message) {
    buf_t b = {0};
    buf_add(&b, "{\"error\":", 9);
    buf_json_string(&b, message);
    buf_add(&b, "}", 1);
    return respond_json(file, status, &b);
}

static int redirect(struct fs_file *file, const char *location) {
    char hdr[128];
    snprintf(hdr, sizeof hdr, "Location: %s\r\n", location);
    return respond(file, 302, "text/plain", hdr, NULL);
}

// ---------------------------------------------------------------- GET routes

static const char *mode_name(wifi_mode_t m) {
    return m == WIFI_CONNECTED ? "connected" : m == WIFI_SETUP ? "setup" : "starting";
}

/** The printer's part of /api/status */
static void add_printer_status(buf_t *b) {
    const printer_state_t *ps = printer_service_state();
    const printer_model_t *model = ps->model ? ps->model : printer_model_by_name(settings.bt_name);
    buf_printf(b, ",\"connected\":%s,\"printerBusy\":%s,\"model\":", ps->connected ? "true" : "false",
               ps->busy ? "true" : "false");
    if (model) buf_json_string(b, model->name);
    else buf_add(b, "null", 4);

    buf_add(b, ",\"tape\":", 8);
    if (ps->has_status) {
        const printer_status_t *st = &ps->status;
        const char *media = printer_media_name(st->media_type);
        buf_printf(b, "{\"widthMm\":%u,\"px\":%d,\"media\":", st->media_width_mm,
                   model ? printer_tape_px(model, st->media_width_mm) : 0);
        buf_json_string(b, media ? media : "Unknown media");
        buf_printf(b, ",\"tapeColor\":%u,\"textColor\":%u}", st->tape_color, st->text_color);
        int64_t age = absolute_time_diff_us(ps->status_time, get_absolute_time()) / 1000000;
        buf_printf(b, ",\"statusAge\":%ld,\"errors\":[", (long)age);
        const char *names[16];
        int n = printer_error_names(st, names, 16);
        for (int i = 0; i < n; ++i) {
            if (i) buf_add(b, ",", 1);
            buf_json_string(b, names[i]);
        }
        buf_add(b, "]", 1);
    } else {
        buf_add(b, "null,\"statusAge\":null,\"errors\":[]", 33);
    }

    buf_add(b, ",\"printerError\":", 16);
    if (ps->error[0]) buf_json_string(b, ps->error);
    else if (bt_addr_is_zero(settings.bt_addr)) buf_json_string(b, "No printer is paired: pair one on the setup page.");
    else buf_add(b, "null", 4);
    const printer_job_t *job = printer_service_job();
    if (job->state == JOB_NONE) {
        buf_add(b, ",\"job\":null", 11);
    } else {
        static const char *const names[] = {"", "queued", "printing", "done", "failed"};
        buf_printf(b, ",\"job\":{\"id\":%lu,\"state\":\"%s\",\"copy\":%d,\"copies\":%d,\"error\":",
                   (unsigned long)job->id, names[job->state], job->copy, job->copies);
        if (job->state == JOB_FAILED) buf_json_string(b, job->error);
        else buf_add(b, "null", 4);
        buf_add(b, "}", 1);
    }
}

static int get_status(struct fs_file *file) {
    buf_t b = {0};
    buf_printf(&b, "{\"mode\":\"%s\",\"ssid\":", mode_name(wifi_mode()));
    buf_json_string(&b, settings.ssid);
    buf_add(&b, ",\"hostname\":", 12);
    buf_json_string(&b, settings.hostname);
    buf_add(&b, ",\"ip\":", 6);
    buf_json_string(&b, wifi_ip());
    buf_printf(&b, ",\"rssi\":%d,\"apSsid\":", wifi_rssi());
    buf_json_string(&b, wifi_ap_ssid());
    buf_add(&b, ",\"joinError\":", 13);
    buf_json_string(&b, wifi_last_error());
    buf_printf(&b, ",\"uptime\":%lu,\"firmware\":\"step 7\"", (unsigned long)(to_ms_since_boot(get_absolute_time()) / 1000));
    add_printer_status(&b);
    buf_add(&b, "}", 1);
    return respond_json(file, 200, &b);
}

static int static_page(struct fs_file *file, const unsigned char *page, unsigned int len) {
    file->data = (const char *)page;
    file->len = (int)len;
    file->index = file->len;
    file->flags = FS_FILE_FLAGS_HEADER_INCLUDED;
    return 1;
}

/** The paired printer as JSON, or null */
static void add_paired(buf_t *b) {
    if (bt_addr_is_zero(settings.bt_addr)) {
        buf_add(b, "null", 4);
        return;
    }
    char addr[18];
    const printer_model_t *m = printer_model_by_name(settings.bt_name);
    buf_add(b, "{\"addr\":", 8);
    buf_json_string(b, bt_addr_text(settings.bt_addr, addr));
    buf_add(b, ",\"name\":", 8);
    buf_json_string(b, settings.bt_name);
    buf_add(b, ",\"model\":", 9);
    if (m) buf_json_string(b, m->name);
    else buf_add(b, "null", 4);
    buf_add(b, "}", 1);
}

static int get_config(struct fs_file *file) {
    buf_t b = {0};
    buf_add(&b, "{\"ssid\":", 8);
    buf_json_string(&b, settings.ssid);
    buf_printf(&b, ",\"hasPassword\":%s,\"hostname\":", settings.password[0] ? "true" : "false");
    buf_json_string(&b, settings.hostname);
    buf_add(&b, ",\"btPrinter\":", 12);
    add_paired(&b);
    buf_add(&b, "}", 1);
    return respond_json(file, 200, &b);
}

static const char *auth_name(uint8_t auth) {
    if (auth & 4) return "WPA2/3";
    if (auth & 2) return "WPA";
    if (auth & 1) return "WEP";
    return "open";
}

static int get_networks(struct fs_file *file) {
    const wifi_network_t *all;
    int n = wifi_networks(&all);
    // one entry per network name, its strongest access point, strongest first
    int order[32];
    int count = 0;
    for (int i = 0; i < n && count < 32; ++i) {
        if (!all[i].ssid[0]) continue; // hidden
        int j = 0;
        for (; j < count; ++j)
            if (strcmp(all[order[j]].ssid, all[i].ssid) == 0) break;
        if (j < count) {
            if (all[i].rssi > all[order[j]].rssi) order[j] = i;
        } else {
            order[count++] = i;
        }
    }
    for (int i = 1; i < count; ++i) {
        int v = order[i], j = i - 1;
        for (; j >= 0 && all[order[j]].rssi < all[v].rssi; --j) order[j + 1] = order[j];
        order[j + 1] = v;
    }
    buf_t b = {0};
    buf_printf(&b, "{\"scanning\":%s,\"networks\":[", wifi_scan_active() ? "true" : "false");
    for (int i = 0; i < count; ++i) {
        const wifi_network_t *w = &all[order[i]];
        buf_add(&b, i ? ",{\"ssid\":" : "{\"ssid\":", i ? 9 : 8);
        buf_json_string(&b, w->ssid);
        buf_printf(&b, ",\"rssi\":%d,\"channel\":%u,\"security\":\"%s\"}", w->rssi, w->channel, auth_name(w->auth));
    }
    buf_add(&b, "]}", 2);
    return respond_json(file, 200, &b);
}

static int get_bt_devices(struct fs_file *file) {
    const bt_device_t *list;
    int n = bt_devices(&list);
    // printers first, then by signal strength
    int order[BT_MAX_DEVICES];
    for (int i = 0; i < n; ++i) order[i] = i;
    for (int i = 1; i < n; ++i) {
        int v = order[i], j = i - 1;
        bool vp = printer_model_by_name(list[v].name) != NULL;
        for (; j >= 0; --j) {
            bool jp = printer_model_by_name(list[order[j]].name) != NULL;
            if (jp > vp || (jp == vp && list[order[j]].rssi >= list[v].rssi)) break;
            order[j + 1] = order[j];
        }
        order[j + 1] = v;
    }
    buf_t b = {0};
    buf_printf(&b, "{\"ready\":%s,\"scanning\":%s,\"devices\":[", bt_ready() ? "true" : "false",
               bt_scanning() || printer_service_scan_pending() ? "true" : "false");
    char addr[18];
    for (int i = 0; i < n; ++i) {
        const bt_device_t *d = &list[order[i]];
        const printer_model_t *m = printer_model_by_name(d->name);
        buf_add(&b, i ? ",{\"addr\":" : "{\"addr\":", i ? 9 : 8);
        buf_json_string(&b, bt_addr_text(d->addr, addr));
        buf_add(&b, ",\"name\":", 8);
        buf_json_string(&b, d->name);
        buf_printf(&b, ",\"rssi\":%d,\"model\":", d->rssi);
        if (m) buf_json_string(&b, m->name);
        else buf_add(&b, "null", 4);
        buf_add(&b, "}", 1);
    }
    const uint8_t *pair_addr;
    const char *pair_error;
    bt_pair_state_t ps = bt_pair_state(&pair_addr, &pair_error);
    static const char *const pair_names[] = {"idle", "pairing", "done", "failed"};
    buf_printf(&b, "],\"pairing\":{\"state\":\"%s\",\"addr\":", pair_names[ps]);
    buf_json_string(&b, ps == BT_PAIR_IDLE ? "" : bt_addr_text(pair_addr, addr));
    buf_add(&b, ",\"error\":", 9);
    if (ps == BT_PAIR_FAILED) buf_json_string(&b, pair_error);
    else buf_add(&b, "null", 4);
    buf_add(&b, "},\"paired\":", 11);
    add_paired(&b);
    buf_add(&b, "}", 1);
    return respond_json(file, 200, &b);
}

// ---------------------------------------------------------------- POST routes

typedef enum {
    POST_CONFIG,
    POST_SCAN,
    POST_RESTART,
    POST_BT_SCAN,
    POST_BT_PAIR,
    POST_BT_FORGET,
    POST_REFRESH,
    POST_PRINT,
} post_route_t;

typedef struct {
    void *connection; // NULL: slot free
    post_route_t route;
    char body[MAX_POST_BODY + 1];
    size_t len;
    bool too_long;
    // the response, until lwIP opens it as /_r/<slot>
    bool finished;
    absolute_time_t finished_at;
    int status;
    char message[160];
    bool ok;
    bool restarting; // the device restarts after answering
    absolute_time_t started;
    // a print: the body goes straight into the job buffer
    bool rejected; // answered with status and message; the body is dropped
    uint8_t *dest;
    size_t expected;
    uint32_t width;
    uint16_t height, copies;
    bool chain, precut;
    uint32_t job_id;
} post_t;

static post_t posts[MAX_POSTS];

static post_t *post_for(void *connection) {
    for (int i = 0; i < MAX_POSTS; ++i)
        if (posts[i].connection == connection) return &posts[i];
    return NULL;
}

/** A free slot. A finished POST whose response was never collected (the
    connection closed first) is given up after 10 seconds, and one that
    never finished after 2 minutes. */
static post_t *free_post(void) {
    post_t *p = post_for(NULL);
    absolute_time_t now = get_absolute_time();
    for (int i = 0; !p && i < MAX_POSTS; ++i) {
        if (posts[i].finished && absolute_time_diff_us(posts[i].finished_at, now) > 10000000) p = &posts[i];
        if (!posts[i].finished && absolute_time_diff_us(posts[i].started, now) > 120000000) p = &posts[i];
    }
    return p;
}

/** Length of the path, without any query string */
static size_t path_len(const char *uri) {
    const char *q = strchr(uri, '?');
    return q ? (size_t)(q - uri) : strlen(uri);
}

static bool path_is(const char *uri, const char *path) {
    size_t n = strlen(path);
    return path_len(uri) == n && strncmp(uri, path, n) == 0;
}

static void fail(post_t *p, int status, const char *message);
static bool form_value(const char *body, const char *key, char *out, size_t out_size);

/** A whole number from the query, in [min, max]; def if absent */
static bool query_number(const char *query, const char *key, long min, long max, long def, long *out) {
    char text[16];
    if (!form_value(query, key, text, sizeof text)) {
        *out = def;
        return def >= min;
    }
    char *end;
    long v = strtol(text, &end, 10);
    if (end == text || *end || v < min || v > max) return false;
    *out = v;
    return true;
}

/** Check a print request before its body comes, and take the job buffer */
static void begin_print(post_t *p, const char *uri, int content_len) {
    p->rejected = true; // until it passes
    const char *q = strchr(uri, '?');
    q = q ? q + 1 : "";
    long width, height, copies, chain, precut;
    if (!query_number(q, "width", 1, LONG_MAX, -1, &width) || !query_number(q, "height", 1, 128, -1, &height)) {
        fail(p, 400, "width and height are needed");
        return;
    }
    if (!query_number(q, "copies", 1, PRINTER_MAX_COPIES, 1, &copies)) {
        fail(p, 400, "copies must be 1 to 99");
        return;
    }
    if (!query_number(q, "chain", 0, 1, 0, &chain) || !query_number(q, "precut", 0, 1, 0, &precut)) {
        fail(p, 400, "chain and precut are 0 or 1");
        return;
    }
    if (width > PRINTER_MAX_LINES) {
        fail(p, 413, "The label is longer than the device can take (about 1 m)");
        return;
    }
    size_t expected = (size_t)width * (size_t)((height + 7) / 8);
    if (content_len < 0 || (size_t)content_len != expected) {
        char text[80];
        snprintf(text, sizeof text, "the body is %d bytes, not %u", content_len, (unsigned)expected);
        fail(p, 400, text);
        return;
    }
    if (bt_addr_is_zero(settings.bt_addr)) {
        fail(p, 409, "No printer is paired: pair one on the setup page.");
        return;
    }
    // what the last status says; the job reads it again before printing
    const printer_state_t *ps = printer_service_state();
    if (ps->has_status) {
        const char *names[16];
        int n = printer_error_names(&ps->status, names, 16);
        if (n) {
            char text[128];
            int len = snprintf(text, sizeof text, "Printer reports: ");
            for (int i = 0; i < n && len > 0 && (size_t)len < sizeof text; ++i)
                len += snprintf(text + len, sizeof text - (size_t)len, "%s%s", i ? ", " : "", names[i]);
            fail(p, 409, text);
            return;
        }
        int px = ps->model ? printer_tape_px(ps->model, ps->status.media_width_mm) : 0;
        if (px && height != px) {
            char text[128];
            snprintf(text, sizeof text, "The label is %ld dots high, but the loaded %u mm tape needs %d", height,
                     ps->status.media_width_mm, px);
            fail(p, 409, text);
            return;
        }
    }
    p->dest = printer_service_begin_upload();
    if (!p->dest) {
        fail(p, 409, "A label is already printing");
        return;
    }
    p->rejected = false;
    p->expected = expected;
    p->width = (uint32_t)width;
    p->height = (uint16_t)height;
    p->copies = (uint16_t)copies;
    p->chain = chain;
    p->precut = precut;
}

err_t httpd_post_begin(void *connection, const char *uri, const char *http_request, u16_t http_request_len,
                       int content_len, char *response_uri, u16_t response_uri_len, u8_t *post_auto_wnd) {
    (void)http_request;
    (void)http_request_len;
    (void)post_auto_wnd;
    post_route_t route;
    if (path_is(uri, "/api/config")) route = POST_CONFIG;
    else if (path_is(uri, "/api/wifi/scan")) route = POST_SCAN;
    else if (path_is(uri, "/api/restart")) route = POST_RESTART;
    else if (path_is(uri, "/api/bt/scan")) route = POST_BT_SCAN;
    else if (path_is(uri, "/api/bt/pair")) route = POST_BT_PAIR;
    else if (path_is(uri, "/api/bt/forget")) route = POST_BT_FORGET;
    else if (path_is(uri, "/api/printer/refresh")) route = POST_REFRESH;
    else if (path_is(uri, "/api/print")) route = POST_PRINT;
    else return ERR_VAL; // empty response_uri: 404

    post_t *p = free_post();
    if (!p) {
        snprintf(response_uri, response_uri_len, "/_busy");
        return ERR_VAL;
    }
    memset(p, 0, sizeof *p);
    p->connection = connection;
    p->route = route;
    p->started = get_absolute_time();
    if (route == POST_PRINT) begin_print(p, uri, content_len);
    else p->too_long = content_len > MAX_POST_BODY;
    return ERR_OK;
}

err_t httpd_post_receive_data(void *connection, struct pbuf *pb) {
    post_t *p = post_for(connection);
    if (p && p->route == POST_PRINT) {
        if (!p->rejected && p->dest) {
            size_t n = pb->tot_len;
            if (p->len + n > p->expected) n = p->expected > p->len ? p->expected - p->len : 0;
            pbuf_copy_partial(pb, p->dest + p->len, (u16_t)n, 0);
            p->len += pb->tot_len; // counts what was sent, to check the length
            printer_service_upload_activity();
        }
    } else if (p && !p->too_long) {
        if (p->len + pb->tot_len > MAX_POST_BODY) {
            p->too_long = true;
        } else {
            pbuf_copy_partial(pb, p->body + p->len, pb->tot_len, 0);
            p->len += pb->tot_len;
            p->body[p->len] = '\0';
        }
    }
    pbuf_free(pb);
    return ERR_OK;
}

static int hex_value(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/** Find key in an application/x-www-form-urlencoded body and decode its
    value into out. Returns false if the key is absent or the value too long. */
static bool form_value(const char *body, const char *key, char *out, size_t out_size) {
    size_t klen = strlen(key);
    for (const char *s = body; *s;) {
        const char *amp = strchr(s, '&');
        const char *end = amp ? amp : s + strlen(s);
        if ((size_t)(end - s) > klen && strncmp(s, key, klen) == 0 && s[klen] == '=') {
            size_t n = 0;
            for (const char *v = s + klen + 1; v < end; ++v) {
                char c = *v;
                if (c == '+') c = ' ';
                else if (c == '%' && v + 2 < end && hex_value(v[1]) >= 0 && hex_value(v[2]) >= 0) {
                    c = (char)(hex_value(v[1]) * 16 + hex_value(v[2]));
                    v += 2;
                }
                if (n + 1 >= out_size) return false;
                out[n++] = c;
            }
            out[n] = '\0';
            return true;
        }
        if (!amp) break;
        s = amp + 1;
    }
    return false;
}

/** True if the body has the key, even with an empty value */
static bool form_has(const char *body, const char *key) {
    size_t klen = strlen(key);
    for (const char *s = body; s; s = strchr(s, '&') ? strchr(s, '&') + 1 : NULL)
        if (strncmp(s, key, klen) == 0 && (s[klen] == '=' || s[klen] == '&' || s[klen] == '\0')) return true;
    return false;
}

static void post_config(post_t *p) {
    settings_t s = settings;
    const char *problem = NULL;
    if (!form_value(p->body, "ssid", s.ssid, sizeof s.ssid)) problem = "Enter a network name of at most 32 bytes.";
    if (!problem && !form_value(p->body, "hostname", s.hostname, sizeof s.hostname))
        problem = "Enter a device name of at most 32 characters.";
    // the password is kept unless the page sends one, which may be empty (open network)
    if (!problem && form_has(p->body, "password") && !form_value(p->body, "password", s.password, sizeof s.password))
        problem = "The password is too long.";
    if (!problem) problem = settings_check_ssid(s.ssid);
    if (!problem) problem = settings_check_password(s.password);
    if (!problem) problem = settings_check_hostname(s.hostname);
    if (problem) {
        p->status = 400;
        snprintf(p->message, sizeof p->message, "%s", problem);
        return;
    }
    pending.settings = s;
    pending.save = true;
    p->status = 200;
    p->ok = true;
    p->restarting = true;
}

static void fail(post_t *p, int status, const char *message) {
    p->status = status;
    snprintf(p->message, sizeof p->message, "%s", message);
}

static void post_bt_pair(post_t *p) {
    char text[24];
    uint8_t addr[6];
    if (!form_value(p->body, "addr", text, sizeof text) || !bt_addr_parse(text, addr)) {
        fail(p, 400, "No printer address was sent.");
        return;
    }
    const bt_device_t *list;
    int n = bt_devices(&list);
    const bt_device_t *d = NULL;
    for (int i = 0; i < n && !d; ++i)
        if (memcmp(list[i].addr, addr, 6) == 0) d = &list[i];
    if (!d) {
        fail(p, 400, "That printer is not in the list: scan again.");
        return;
    }
    if (!printer_model_by_name(d->name)) {
        fail(p, 400, "That device is not a printer this firmware knows.");
        return;
    }
    int err = bt_pair_start(addr);
    if (err) {
        fail(p, 409, err == 2 ? "Bluetooth is busy: wait for the scan or pairing to finish." : "Bluetooth is not running.");
        return;
    }
    p->status = 200;
    p->ok = true;
}

void httpd_post_finished(void *connection, char *response_uri, u16_t response_uri_len) {
    post_t *p = post_for(connection);
    if (!p) return; // empty response_uri: 404
    if (p->route == POST_PRINT) {
        if (!p->rejected && p->len != p->expected) {
            printer_service_cancel_upload();
            char text[80];
            snprintf(text, sizeof text, "the body is %u bytes, not %u", (unsigned)p->len, (unsigned)p->expected);
            fail(p, 400, text);
        } else if (!p->rejected) {
            p->job_id = printer_service_submit(p->width, p->height, p->copies, p->chain, p->precut);
            p->status = 202;
            p->ok = true;
        }
    } else if (p->too_long) {
        p->status = 400;
        snprintf(p->message, sizeof p->message, "The request is too long.");
    } else if (p->route == POST_CONFIG) {
        post_config(p);
    } else if (p->route == POST_SCAN) {
        int err = wifi_scan_start();
        p->status = err ? 500 : 200;
        p->ok = !err;
        if (err) snprintf(p->message, sizeof p->message, "The scan could not start (error %d).", err);
    } else if (p->route == POST_BT_SCAN) {
        if (!bt_ready()) fail(p, 409, "Bluetooth is not running.");
        else if (bt_pair_state(NULL, NULL) == BT_PAIR_BUSY) fail(p, 409, "Bluetooth is busy: wait for the pairing to finish.");
        else {
            printer_service_request_scan();
            p->ok = true;
        }
    } else if (p->route == POST_BT_PAIR) {
        post_bt_pair(p);
    } else if (p->route == POST_BT_FORGET) {
        pending.forget_printer = true;
        p->ok = true;
    } else if (p->route == POST_REFRESH) {
        printer_service_request_refresh();
        p->ok = true;
    } else {
        pending.restart = true;
        p->status = 200;
        p->ok = true;
        p->restarting = true;
    }
    p->finished = true;
    p->finished_at = get_absolute_time();
    snprintf(response_uri, response_uri_len, "/_r/%d", (int)(p - posts));
}

/** The response of a finished POST, then its slot is free again */
static int post_response(struct fs_file *file, const char *name) {
    int slot = atoi(name + 4);
    if (slot < 0 || slot >= MAX_POSTS || !posts[slot].connection) return 0;
    post_t *p = &posts[slot];
    int r;
    if (p->ok && p->route == POST_PRINT) {
        buf_t b = {0};
        buf_printf(&b, "{\"ok\":true,\"job\":%lu}", (unsigned long)p->job_id);
        r = respond_json(file, 202, &b);
    } else if (p->ok) {
        buf_t b = {0};
        buf_printf(&b, "{\"ok\":true%s}", p->restarting ? ",\"restarting\":true" : "");
        r = respond_json(file, 200, &b);
    } else {
        r = respond_error(file, p->status, p->message);
    }
    p->connection = NULL;
    return r;
}

// ---------------------------------------------------------------- lwIP file hooks

int fs_open_custom(struct fs_file *file, const char *name) {
    memset(file, 0, sizeof *file);
    bool setup = wifi_mode() == WIFI_SETUP;

    if (strcmp(name, "/setup") == 0 || strcmp(name, "/setup/") == 0) return static_page(file, setup_page, setup_page_len);
    if (strcmp(name, "/index.html") == 0) {
        // in setup mode the device is configured first
        if (setup) return redirect(file, "/setup");
        return static_page(file, editor_page, editor_page_len);
    }
    if (strcmp(name, "/api/status") == 0) return get_status(file);
    if (strcmp(name, "/api/config") == 0) return get_config(file);
    if (strcmp(name, "/api/wifi/networks") == 0) return get_networks(file);
    if (strcmp(name, "/api/bt/devices") == 0) return get_bt_devices(file);
    if (strncmp(name, "/_r/", 4) == 0) return post_response(file, name);
    if (strcmp(name, "/_busy") == 0) return respond_error(file, 409, "The device is busy; try again.");
    if (strcmp(name, "/404.html") == 0) {
        if (setup) return redirect(file, SETUP_URL);
        buf_t b = {0};
        buf_add(&b, "Not found\n", 10);
        return respond(file, 404, "text/plain", NULL, &b);
    }
    return 0; // lwIP then asks for /404.html
}

void fs_close_custom(struct fs_file *file) {
    free(file->pextension);
    file->pextension = NULL;
}

void http_api_start(void) {
    cyw43_arch_lwip_begin();
    httpd_init();
    cyw43_arch_lwip_end();
}
