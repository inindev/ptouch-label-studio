// A small mDNS responder for <hostname>.local, IPv4 only.
//
// It answers questions for the name's IPv4 address with the address, and
// questions for an IPv6 address with an NSEC record saying there is none
// (RFC 6762 section 6.1). Without that answer a computer that asks for
// both waits for the IPv6 one until it gives up, about 5 seconds on macOS.
// lwIP's own responder sends no NSEC records.
//
// Call these with the lwIP lock held (cyw43_arch_lwip_begin).

#pragma once

#include <stdbool.h>

#include "lwip/netif.h"

/** Start answering for <hostname>.local on netif; hostname must stay valid. */
bool mdns_start(struct netif *netif, const char *hostname);

/** Tell the network the name and address, after joining or rejoining. */
void mdns_announce(void);
