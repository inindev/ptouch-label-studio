// Checks printer.c against vectors from printer.ts (gen_vectors.ts): for
// each case, the same result and the same sends, byte for byte.
// Built and run on the computer by tests/run.sh.

#define _POSIX_C_SOURCE 200809L

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "printer.h"

// ---------------------------------------------------------------- recording transport

typedef struct {
    uint8_t *data;
    size_t len;
} chunk_t;

typedef struct {
    bool has_reply;
    uint8_t reply[32];
    chunk_t *sends;
    size_t count, cap;
} fake_t;

static int fake_send(void *ctx, const uint8_t *data, size_t len) {
    fake_t *f = ctx;
    if (f->count == f->cap) {
        f->cap = f->cap ? f->cap * 2 : 64;
        f->sends = realloc(f->sends, f->cap * sizeof *f->sends);
    }
    chunk_t *c = &f->sends[f->count++];
    c->data = malloc(len ? len : 1);
    memcpy(c->data, data, len);
    c->len = len;
    return 0;
}

static bool fake_receive(void *ctx, uint8_t *buf, size_t n, uint32_t timeout_ms) {
    (void)timeout_ms;
    fake_t *f = ctx;
    if (!f->has_reply || n > 32) return false;
    memcpy(buf, f->reply, n);
    return true;
}

static void fake_flush(void *ctx) {
    (void)ctx;
}

static void fake_free(fake_t *f) {
    for (size_t i = 0; i < f->count; ++i) free(f->sends[i].data);
    free(f->sends);
}

// ---------------------------------------------------------------- vectors

static size_t unhex(const char *s, uint8_t *out, size_t max) {
    size_t n = 0;
    while (s[0] && s[1] && s[0] != '\n' && n < max) {
        unsigned v;
        if (sscanf(s, "%2x", &v) != 1) break;
        out[n++] = (uint8_t)v;
        s += 2;
    }
    return n;
}

static const char *result_name(printer_result_t r) {
    switch (r) {
    case PRINTER_OK: return "ok";
    case PRINTER_ERR_PRINTER: return "printer";
    case PRINTER_ERR_UNKNOWN_TAPE: return "unknown_tape";
    case PRINTER_ERR_HEIGHT: return "height";
    case PRINTER_ERR_EMPTY: return "empty";
    case PRINTER_ERR_NO_STATUS: return "no_status";
    case PRINTER_ERR_BAD_STATUS: return "bad_status";
    case PRINTER_ERR_TRANSPORT: return "transport";
    case PRINTER_ERR_ARGUMENT: return "argument";
    }
    return "?";
}

typedef struct {
    char name[96];
    unsigned pid;
    bool has_reply;
    uint8_t reply[32];
    uint32_t width;
    uint16_t height;
    uint8_t *lines;
    printer_options_t opt;
    char expect[32];
    chunk_t *sends;
    size_t count, cap;
} vector_t;

static void vector_free(vector_t *v) {
    free(v->lines);
    for (size_t i = 0; i < v->count; ++i) free(v->sends[i].data);
    free(v->sends);
    memset(v, 0, sizeof *v);
}

static void dump(const char *what, const uint8_t *d, size_t n) {
    fprintf(stderr, "    %s (%zu):", what, n);
    for (size_t i = 0; i < n && i < 48; ++i) fprintf(stderr, " %02x", d[i]);
    fprintf(stderr, n > 48 ? " ...\n" : "\n");
}

/** Run one vector; returns true if printer.c matches */
static bool run(const vector_t *v) {
    const printer_model_t *m = printer_model_by_pid((uint16_t)v->pid);
    if (!m) {
        fprintf(stderr, "%s: unknown model %x\n", v->name, v->pid);
        return false;
    }
    fake_t f = {.has_reply = v->has_reply};
    memcpy(f.reply, v->reply, 32);
    printer_t p;
    printer_setup(&p, m, (printer_transport_t){.ctx = &f, .send = fake_send, .receive = fake_receive, .flush_input = fake_flush});
    printer_bitmap_t bm = {.width = v->width, .height = v->height, .lines = v->lines};
    printer_result_t r = printer_print(&p, &bm, &v->opt, NULL, NULL);

    bool ok = true;
    if (strcmp(result_name(r), v->expect) != 0) {
        fprintf(stderr, "%s: result %s, printer.ts gives %s\n", v->name, result_name(r), v->expect);
        ok = false;
    }
    if (f.count != v->count) {
        fprintf(stderr, "%s: %zu sends, printer.ts makes %zu\n", v->name, f.count, v->count);
        ok = false;
    }
    for (size_t i = 0; i < f.count && i < v->count; ++i) {
        if (f.sends[i].len != v->sends[i].len || memcmp(f.sends[i].data, v->sends[i].data, f.sends[i].len) != 0) {
            fprintf(stderr, "%s: send %zu differs\n", v->name, i);
            dump("printer.c ", f.sends[i].data, f.sends[i].len);
            dump("printer.ts", v->sends[i].data, v->sends[i].len);
            ok = false;
            break;
        }
    }
    fake_free(&f);
    return ok;
}

int main(int argc, char **argv) {
    if (argc != 2) {
        fprintf(stderr, "usage: %s vectors.txt\n", argv[0]);
        return 2;
    }
    FILE *in = fopen(argv[1], "r");
    if (!in) {
        perror(argv[1]);
        return 2;
    }
    char *line = NULL;
    size_t cap = 0;
    vector_t v = {0};
    int cases = 0, failed = 0;
    size_t total_bytes = 0;
    while (getline(&line, &cap, in) > 0) {
        if (strncmp(line, "case ", 5) == 0) {
            vector_free(&v);
            sscanf(line + 5, "%95s", v.name);
        } else if (strncmp(line, "model ", 6) == 0) {
            sscanf(line + 6, "%x", &v.pid);
        } else if (strncmp(line, "status ", 7) == 0) {
            v.has_reply = strncmp(line + 7, "none", 4) != 0;
            if (v.has_reply) unhex(line + 7, v.reply, 32);
        } else if (strncmp(line, "bitmap ", 7) == 0) {
            unsigned w, h;
            int used = 0;
            sscanf(line + 7, "%u %u %n", &w, &h, &used);
            v.width = w;
            v.height = (uint16_t)h;
            size_t n = (size_t)w * ((h + 7) / 8);
            v.lines = malloc(n ? n : 1);
            if (n && unhex(line + 7 + used, v.lines, n) != n) {
                fprintf(stderr, "%s: short bitmap\n", v.name);
                return 2;
            }
        } else if (strncmp(line, "options ", 8) == 0) {
            unsigned copies;
            int chain, precut, feed;
            sscanf(line + 8, "%u %d %d %d", &copies, &chain, &precut, &feed);
            v.opt = (printer_options_t){.copies = (uint16_t)copies, .chain = chain, .precut = precut, .feed = feed};
        } else if (strncmp(line, "expect ", 7) == 0) {
            sscanf(line + 7, "%31s", v.expect);
        } else if (strncmp(line, "send ", 5) == 0) {
            if (v.count == v.cap) {
                v.cap = v.cap ? v.cap * 2 : 64;
                v.sends = realloc(v.sends, v.cap * sizeof *v.sends);
            }
            size_t hexlen = strcspn(line + 5, "\n");
            chunk_t *c = &v.sends[v.count++];
            c->data = malloc(hexlen / 2 + 1);
            c->len = unhex(line + 5, c->data, hexlen / 2);
            total_bytes += c->len;
        } else if (strncmp(line, "end", 3) == 0) {
            ++cases;
            if (!run(&v)) ++failed;
        }
    }
    vector_free(&v);
    free(line);
    fclose(in);
    printf("printer.c vs printer.ts: %d cases, %zu bytes compared, %d failed\n", cases, total_bytes, failed);
    return failed || cases == 0 ? 1 : 0;
}
