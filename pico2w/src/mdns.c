// A small mDNS responder for <hostname>.local, IPv4 only: see mdns.h.
//
// It holds two records for the name:
//   A     the IPv4 address
//   NSEC  "the name has an A record and nothing else", which tells the
//         asker at once that there is no IPv6 (AAAA) address
// Asked for either, it answers with that one and adds the other, as
// RFC 6762 sections 6.1 and 6.2 describe. It does not probe for a name
// conflict before using the name; the name is set on the setup page.

#include "mdns.h"

#include <ctype.h>
#include <stdio.h>
#include <string.h>

#include "lwip/igmp.h"
#include "lwip/pbuf.h"
#include "lwip/timeouts.h"
#include "lwip/udp.h"

#define MDNS_PORT 5353
#define TYPE_A 1
#define TYPE_NSEC 47
#define TYPE_AAAA 28
#define TYPE_ANY 255
#define CLASS_IN 1
#define CACHE_FLUSH 0x8000 // in a record's class: this record replaces any cached one
#define UNICAST_RESPONSE 0x8000 // in a question's class: answer the asker directly
#define TTL 120 // seconds, as RFC 6762 suggests for host records
#define LEGACY_TTL 10 // for a resolver that is not an mDNS one (section 6.7)
#define ANNOUNCE_INTERVAL_MS 1000

static struct udp_pcb *pcb;
static struct netif *mdns_netif;
static const char *mdns_hostname;
static int announcements_left;

// ---------------------------------------------------------------- reading a query

/** Read a possibly compressed name at *at into out as "label.label", lowercase */
static bool read_name(const uint8_t *msg, size_t len, size_t *at, char *out, size_t out_size) {
    size_t pos = *at, n = 0;
    bool jumped = false;
    for (int hops = 0; hops < 16;) {
        if (pos >= len) return false;
        uint8_t l = msg[pos];
        if (l == 0) {
            if (!jumped) *at = pos + 1;
            out[n] = '\0';
            return true;
        }
        if ((l & 0xc0) == 0xc0) {
            if (pos + 1 >= len) return false;
            if (!jumped) *at = pos + 2;
            jumped = true;
            pos = ((size_t)(l & 0x3f) << 8) | msg[pos + 1];
            ++hops;
            continue;
        }
        if (l & 0xc0) return false; // reserved label types
        if (pos + 1 + l > len || n + l + 2 > out_size) return false;
        if (n) out[n++] = '.';
        for (size_t i = 0; i < l; ++i) out[n++] = (char)tolower(msg[pos + 1 + i]);
        pos += 1 + l;
    }
    return false; // a pointer loop
}

static uint16_t get16(const uint8_t *p) {
    return (uint16_t)(p[0] << 8 | p[1]);
}

// ---------------------------------------------------------------- writing a reply

typedef struct {
    uint8_t data[256];
    size_t len;
    bool full;
    size_t name_at; // where the name was first written, for compression
} reply_t;

static void put(reply_t *r, const void *p, size_t n) {
    if (r->len + n > sizeof r->data) {
        r->full = true;
        return;
    }
    memcpy(r->data + r->len, p, n);
    r->len += n;
}

static void put16(reply_t *r, uint16_t v) {
    uint8_t b[2] = {(uint8_t)(v >> 8), (uint8_t)v};
    put(r, b, 2);
}

static void put32(reply_t *r, uint32_t v) {
    uint8_t b[4] = {(uint8_t)(v >> 24), (uint8_t)(v >> 16), (uint8_t)(v >> 8), (uint8_t)v};
    put(r, b, 4);
}

/** <hostname>.local in full */
static size_t put_full_name(reply_t *r) {
    size_t start = r->len;
    size_t l = strlen(mdns_hostname);
    uint8_t b = (uint8_t)l;
    put(r, &b, 1);
    put(r, mdns_hostname, l);
    put(r, "\x05local", 7); // with the closing zero
    return r->len - start;
}

/** <hostname>.local, as a pointer once it has been written */
static void put_name(reply_t *r) {
    if (r->name_at) {
        put16(r, (uint16_t)(0xc000 | r->name_at));
    } else {
        r->name_at = r->len;
        put_full_name(r);
    }
}

static void put_a(reply_t *r, uint16_t klass, uint32_t ttl) {
    put_name(r);
    put16(r, TYPE_A);
    put16(r, klass);
    put32(r, ttl);
    put16(r, 4);
    put(r, &netif_ip4_addr(mdns_netif)->addr, 4); // already in network order
}

static void put_nsec(reply_t *r, uint16_t klass, uint32_t ttl) {
    put_name(r);
    put16(r, TYPE_NSEC);
    put16(r, klass);
    put32(r, ttl);
    size_t rdlen_at = r->len;
    put16(r, 0);
    size_t rdata_at = r->len;
    put_full_name(r); // the next domain name: the same name, as RFC 6762 section 6.1 asks
    // type bitmap, window 0, one byte: only type 1 (A) is present
    put(r, "\x00\x01\x40", 3);
    if (!r->full) {
        uint16_t rdlen = (uint16_t)(r->len - rdata_at);
        r->data[rdlen_at] = (uint8_t)(rdlen >> 8);
        r->data[rdlen_at + 1] = (uint8_t)rdlen;
    }
}

static void send_reply(reply_t *r, const ip_addr_t *to, u16_t port) {
    if (r->full) return;
    struct pbuf *p = pbuf_alloc(PBUF_TRANSPORT, (u16_t)r->len, PBUF_RAM);
    if (!p) return;
    memcpy(p->payload, r->data, r->len);
    udp_sendto_if(pcb, p, to, port, mdns_netif);
    pbuf_free(p);
}

static const ip_addr_t *mdns_group(void) {
    static ip_addr_t group;
    IP_ADDR4(&group, 224, 0, 0, 251);
    return &group;
}

/**
 * A reply that holds both records: the ones asked for as answers, the other
 * as an additional record. For a legacy resolver (one not on port 5353) the
 * query's ID and question are repeated and the records are not cache-flush.
 */
static void build_reply(reply_t *r, bool want_a, bool want_nsec, uint16_t id, bool legacy, uint16_t qtype) {
    memset(r, 0, sizeof *r);
    uint16_t klass = legacy ? CLASS_IN : (CLASS_IN | CACHE_FLUSH);
    uint32_t ttl = legacy ? LEGACY_TTL : TTL;
    int answers = (want_a ? 1 : 0) + (want_nsec ? 1 : 0);
    put16(r, legacy ? id : 0);
    put16(r, 0x8400); // a response, authoritative
    put16(r, legacy ? 1 : 0);
    put16(r, (uint16_t)answers);
    put16(r, 0);
    put16(r, (uint16_t)(2 - answers));
    if (legacy) {
        put_name(r);
        put16(r, qtype);
        put16(r, CLASS_IN);
    }
    if (want_a) put_a(r, klass, ttl);
    if (want_nsec) put_nsec(r, klass, ttl);
    if (!want_a) put_a(r, klass, ttl);
    if (!want_nsec) put_nsec(r, klass, ttl);
}

// ---------------------------------------------------------------- answering

static void receive(void *arg, struct udp_pcb *upcb, struct pbuf *p, const ip_addr_t *addr, u16_t port) {
    (void)arg;
    (void)upcb;
    static uint8_t msg[512]; // the questions come first; known answers after them may be cut off
    size_t len = pbuf_copy_partial(p, msg, sizeof msg, 0);
    pbuf_free(p);
    if (len < 12 || ip4_addr_isany_val(*netif_ip4_addr(mdns_netif))) return;
    uint16_t id = get16(msg), flags = get16(msg + 2), questions = get16(msg + 4);
    if (flags & 0x8000 || (flags & 0x7800) != 0) return; // a response, or not a standard query

    char want[40];
    snprintf(want, sizeof want, "%s.local", mdns_hostname);
    bool want_a = false, want_nsec = false, unicast = false;
    uint16_t legacy_qtype = 0;
    size_t at = 12;
    for (int q = 0; q < questions; ++q) {
        char name[256];
        if (!read_name(msg, len, &at, name, sizeof name) || at + 4 > len) break;
        uint16_t type = get16(msg + at), klass = get16(msg + at + 2);
        at += 4;
        if ((klass & 0x7fff) != CLASS_IN && (klass & 0x7fff) != TYPE_ANY) continue;
        if (strcmp(name, want) != 0) continue;
        if (type == TYPE_A || type == TYPE_ANY) want_a = true;
        if (type == TYPE_AAAA || type == TYPE_NSEC || type == TYPE_ANY) want_nsec = true;
        if ((type == TYPE_A || type == TYPE_AAAA || type == TYPE_ANY) && !legacy_qtype) legacy_qtype = type;
        if (klass & UNICAST_RESPONSE) unicast = true;
    }
    if (!want_a && !want_nsec) return;

    reply_t r;
    bool legacy = port != MDNS_PORT;
    build_reply(&r, want_a, want_nsec, id, legacy, legacy_qtype ? legacy_qtype : TYPE_A);
    if (legacy)
        send_reply(&r, addr, port);
    else if (unicast)
        send_reply(&r, addr, MDNS_PORT);
    else
        send_reply(&r, mdns_group(), MDNS_PORT);
}

// ---------------------------------------------------------------- announcing

static void announce_next(void *arg) {
    (void)arg;
    if (announcements_left <= 0 || ip4_addr_isany_val(*netif_ip4_addr(mdns_netif))) return;
    reply_t r;
    build_reply(&r, true, true, 0, false, TYPE_A);
    send_reply(&r, mdns_group(), MDNS_PORT);
    if (--announcements_left > 0) sys_timeout(ANNOUNCE_INTERVAL_MS, announce_next, NULL);
}

void mdns_announce(void) {
    if (!pcb) return;
    sys_untimeout(announce_next, NULL);
    announcements_left = 2; // RFC 6762 section 8.3: at least twice, a second apart
    announce_next(NULL);
}

bool mdns_start(struct netif *netif, const char *hostname) {
    if (pcb) return true;
    mdns_netif = netif;
    mdns_hostname = hostname;
    if (igmp_joingroup_netif(netif, ip_2_ip4(mdns_group())) != ERR_OK) {
        printf("mDNS: could not join the multicast group\n");
        return false;
    }
    pcb = udp_new_ip_type(IPADDR_TYPE_V4);
    if (!pcb) return false;
    if (udp_bind(pcb, IP_ANY_TYPE, MDNS_PORT) != ERR_OK) {
        udp_remove(pcb);
        pcb = NULL;
        printf("mDNS: port %d is in use\n", MDNS_PORT);
        return false;
    }
    pcb->ttl = 255; // RFC 6762 section 11
#if LWIP_MULTICAST_TX_OPTIONS
    udp_set_multicast_ttl(pcb, 255);
#endif
    udp_recv(pcb, receive, NULL);
    mdns_announce();
    return true;
}
