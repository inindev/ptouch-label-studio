// lwIP settings (https://www.nongnu.org/lwip/2_1_x/group__lwip__opts.html).

#ifndef LWIPOPTS_H
#define LWIPOPTS_H

// no OS: lwIP runs from the SDK's async context
#define NO_SYS                      1
#define LWIP_SOCKET                 0
#define LWIP_NETCONN                0
// MEM_LIBC_MALLOC cannot be used with the threadsafe_background architecture
#define MEM_LIBC_MALLOC             0
#define MEM_ALIGNMENT               4
#define MEM_SIZE                    4000

#define MEMP_NUM_TCP_SEG            32
#define MEMP_NUM_ARP_QUEUE          10
#define PBUF_POOL_SIZE              24

#define LWIP_ARP                    1
#define LWIP_ETHERNET               1
#define LWIP_ICMP                   1
#define LWIP_RAW                    1
#define LWIP_IPV4                   1
#define LWIP_TCP                    1
#define LWIP_UDP                    1
#define LWIP_DNS                    1
#define LWIP_DHCP                   1
#define DHCP_DOES_ARP_CHECK         0
#define LWIP_DHCP_DOES_ACD_CHECK    0

#define TCP_MSS                     1460
#define TCP_WND                     (8 * TCP_MSS)
#define TCP_SND_BUF                 (8 * TCP_MSS)
#define TCP_SND_QUEUELEN            ((4 * (TCP_SND_BUF) + (TCP_MSS - 1)) / (TCP_MSS))
#define LWIP_TCP_KEEPALIVE          1

#define LWIP_NETIF_STATUS_CALLBACK  1
#define LWIP_NETIF_LINK_CALLBACK    1
#define LWIP_NETIF_HOSTNAME         1
#define LWIP_NETIF_TX_SINGLE_PBUF   1
#define LWIP_CHKSUM_ALGORITHM       3

// connections: a browser opens several at once
#define MEMP_NUM_TCP_PCB            8
// UDP: DHCP client, DNS client, mDNS, and in setup mode the DHCP and DNS servers
#define MEMP_NUM_UDP_PCB            8

// mDNS (<hostname>.local): src/mdns.c answers it, not lwIP's responder,
// which cannot say there is no IPv6 address. It needs multicast (IGMP)
// and one timeout for its announcements.
#define LWIP_IGMP                   1
#define MEMP_NUM_SYS_TIMEOUT        (LWIP_NUM_SYS_TIMEOUT_INTERNAL + 1)

// HTTP server: every response is made by http_api.c, headers included
#define LWIP_HTTPD_CUSTOM_FILES     1
#define LWIP_HTTPD_FILE_EXTENSION   1
#define LWIP_HTTPD_DYNAMIC_HEADERS  0
#define LWIP_HTTPD_SUPPORT_POST     1
#define LWIP_HTTPD_CGI              0
#define LWIP_HTTPD_SSI              0
#define HTTPD_FSDATA_FILE           "fsdata_empty.inc"
// room for the request headers of a modern browser
#define LWIP_HTTPD_REQ_QUEUELEN     10
#define LWIP_HTTPD_MAX_REQ_LENGTH   2048

#define MEM_STATS                   0
#define SYS_STATS                   0
#define MEMP_STATS                  0
#define LINK_STATS                  0

#endif
