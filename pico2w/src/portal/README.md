# Setup mode servers

Copied unchanged from the Raspberry Pi `pico-examples` repository,
`pico_w/wifi/access_point`:

- `dhcpserver.c`, `dhcpserver.h`: from MicroPython, MIT license
  (`LICENSE-dhcpserver`).
- `dnsserver.c`, `dnsserver.h`: Raspberry Pi, BSD-3-Clause. Answers every
  name with the device's address, which makes the captive portal work.
