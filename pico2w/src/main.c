// P-Touch Label Studio firmware: start-up, mode selection and the main loop.
//
// Start-up: read the settings; with BOOT pressed in the first 3 seconds, or
// no network configured, or the network out of reach, start setup mode (an access point with the
// configuration page); otherwise join the network and serve the page there.
//
// LED2 (GPIO23) shows the state: fast blink while starting and joining,
// slow blink in setup mode, steady once joined.
//
// Console on the USB-C port. Keys: i = information, r = restart.

#include <stdio.h>
#include <string.h>

#include "hardware/adc.h"
#include "hardware/clocks.h"
#include "hardware/flash.h"
#include "hardware/structs/ioqspi.h"
#include "hardware/structs/sio.h"
#include "hardware/sync.h"
#include "hardware/watchdog.h"
#include "bt.h"
#include "http_api.h"
#include "pico/cyw43_arch.h"
#include "pico/stdlib.h"
#include "printer_service.h"
#include "settings.h"
#include "wifi.h"

#ifndef WAVESHARE_RP2350B_PLUS_W
#error "Build for the Waveshare RP2350B-Plus-W: PICO_BOARD=waveshare_rp2350b_plus_w"
#endif

// At start, wait this long: for a console to open, so the start-up messages
// are seen, and for BOOT to be pressed to force setup mode. (BOOT held while
// the board resets starts the boot ROM's USB flashing mode instead.)
#define START_WINDOW_MS 3000
#define FIRMWARE_STEP "step 7 (printing)"

// ---------------------------------------------------------------- board

/** True while the BOOT button is held. It shares the flash chip-select line,
    so this floats that line for a moment and runs from RAM with interrupts
    off. From pico-examples picoboard/button (BSD-3-Clause). Call before the
    radio starts: its interrupt handler runs from flash. */
static bool __no_inline_not_in_flash_func(boot_button_pressed)(void) {
    const uint CS_PIN_INDEX = 1;
    uint32_t flags = save_and_disable_interrupts();
    hw_write_masked(&ioqspi_hw->io[CS_PIN_INDEX].ctrl, GPIO_OVERRIDE_LOW << IO_QSPI_GPIO_QSPI_SS_CTRL_OEOVER_LSB,
                    IO_QSPI_GPIO_QSPI_SS_CTRL_OEOVER_BITS);
    for (volatile int i = 0; i < 1000; ++i)
        ;
    bool pressed = !(sio_hw->gpio_hi_in & SIO_GPIO_HI_IN_QSPI_CSN_BITS);
    hw_write_masked(&ioqspi_hw->io[CS_PIN_INDEX].ctrl, GPIO_OVERRIDE_NORMAL << IO_QSPI_GPIO_QSPI_SS_CTRL_OEOVER_LSB,
                    IO_QSPI_GPIO_QSPI_SS_CTRL_OEOVER_BITS);
    restore_interrupts(flags);
    return pressed;
}

/** Flash JEDEC ID: manufacturer, memory type, capacity (2^n bytes). Call
    before the radio starts: nothing may run from flash meanwhile. */
static void read_flash_jedec(uint8_t id[3]) {
    uint8_t tx[4] = {0x9f, 0, 0, 0};
    uint8_t rx[4] = {0};
    uint32_t irq = save_and_disable_interrupts();
    flash_do_cmd(tx, rx, sizeof tx);
    restore_interrupts(irq);
    memcpy(id, rx + 1, 3);
}

static uint8_t flash_id[3];

// ---------------------------------------------------------------- LED

typedef enum { LED_FAST, LED_SLOW, LED_ON } led_pattern_t;

static volatile led_pattern_t led_pattern = LED_FAST;

static bool led_tick(repeating_timer_t *t) {
    (void)t;
    static uint32_t n;
    ++n; // every 100 ms
    bool on = led_pattern == LED_ON ? true : led_pattern == LED_SLOW ? (n / 5) % 2 == 0 : n % 2 == 0;
    gpio_put(PICO_DEFAULT_LED_PIN, on);
    return true;
}

// ---------------------------------------------------------------- power

// USB power reaches VSYS through a Schottky diode, about 4.8 V; a battery on
// VSYS gives at most about 4.2 V. The board's VBUS detect (radio GPIO2)
// reads low even on USB power: its MOSFET, gate at 3V3, holds VBUS_DET
// near the radio's input threshold. So VSYS decides.
#define USB_POWER_VSYS 4.5f

static float vsys_volts(void) {
    adc_select_input(PICO_VSYS_PIN - ADC_BASE_PIN);
    return adc_read() * 3.0f * 3.3f / 4095.0f;
}

// ---------------------------------------------------------------- console

static void print_info(void) {
    printf("\nP-Touch Label Studio firmware, %s\n", FIRMWARE_STEP);
    printf("  chip         RP2350%s, version %u, %lu MHz\n", PICO_RP2350A ? "A" : "B", rp2350_chip_version(),
           (unsigned long)(clock_get_hz(clk_sys) / 1000000));
    unsigned long header_mb = (unsigned long)(PICO_FLASH_SIZE_BYTES / (1024 * 1024));
    if (flash_id[2] >= 20 && flash_id[2] <= 31) {
        unsigned long chip_mb = (1ul << flash_id[2]) / (1024 * 1024);
        printf("  flash        JEDEC %02x %02x %02x: %lu MB; header says %lu MB%s\n", flash_id[0], flash_id[1],
               flash_id[2], chip_mb, header_mb, chip_mb == header_mb ? "" : "  <-- MISMATCH");
    } else {
        printf("  flash        JEDEC %02x %02x %02x: size unknown; header says %lu MB\n", flash_id[0], flash_id[1],
               flash_id[2], header_mb);
    }
    float vsys = vsys_volts();
    printf("  VSYS         %.2f V, read on GPIO%d through VSYS/3\n", (double)vsys, PICO_VSYS_PIN);
    bool usb = vsys > USB_POWER_VSYS;
    printf("  USB power    %s (VSYS %s %.1f V)\n", usb ? "present" : "absent", usb ? "above" : "not above",
           (double)USB_POWER_VSYS);

    printf("  network      %s\n", settings.ssid[0] ? settings.ssid : "(none configured)");
    printf("  device name  %s.local\n", settings.hostname);
    printf("  printer      %s\n", settings.bt_name[0] ? settings.bt_name : "(none paired)");

    wifi_mode_t m = wifi_mode();
    if (m == WIFI_CONNECTED) {
        cyw43_arch_lwip_begin();
        printf("  Wi-Fi        joined: http://%s.local or http://%s, %d dBm\n", settings.hostname, wifi_ip(),
               wifi_rssi());
        cyw43_arch_lwip_end();
    } else if (m == WIFI_SETUP) {
        printf("  Wi-Fi        setup mode: join \"%s\", open http://192.168.4.1/setup\n", wifi_ap_ssid());
        if (wifi_last_error()[0]) printf("               %s\n", wifi_last_error());
    } else {
        printf("  Wi-Fi        starting\n");
    }
    printf("  keys         i = this information, r = restart\n");
}

/** Save a change to the paired printer, and start over with it */
static void save_printer(const uint8_t addr[6], const char *name) {
    settings_t s = settings;
    memcpy(s.bt_addr, addr, sizeof s.bt_addr);
    snprintf(s.bt_name, sizeof s.bt_name, "%s", name);
    if (!settings_save(&s)) {
        printf("Could not save the printer\n");
        return;
    }
    cyw43_arch_lwip_begin();
    settings = s;
    cyw43_arch_lwip_end();
    printer_service_reset();
    if (name[0]) {
        printf("Paired with %s\n", name);
        cyw43_arch_lwip_begin();
        printer_service_request_refresh();
        cyw43_arch_lwip_end();
    } else {
        printf("Printer forgotten\n");
    }
}

static void restart(void) {
    printf("Restarting\n");
    sleep_ms(100); // let the console message out
    watchdog_reboot(0, 0, 0);
    for (;;) tight_loop_contents();
}

// ---------------------------------------------------------------- main

int main(void) {
    read_flash_jedec(flash_id);

    stdio_init_all();
    gpio_init(PICO_DEFAULT_LED_PIN);
    gpio_set_dir(PICO_DEFAULT_LED_PIN, GPIO_OUT);
    static repeating_timer_t led_timer;
    add_repeating_timer_ms(100, led_tick, NULL, &led_timer);
    adc_init();
    adc_gpio_init(PICO_VSYS_PIN);

    bool force_setup = false;
    for (absolute_time_t t = make_timeout_time_ms(START_WINDOW_MS); !time_reached(t);) {
        if (!force_setup && boot_button_pressed()) {
            force_setup = true;
            led_pattern = LED_SLOW; // seen: setup mode is coming
        }
        sleep_ms(20);
    }
    printf("\nP-Touch Label Studio firmware, %s\n", FIRMWARE_STEP);

    if (!settings_load()) printf("No saved settings: using the defaults\n");

    if (cyw43_arch_init()) {
        printf("Radio did not start: check the radio pins in the board header\n");
        for (;;) sleep_ms(1000); // the LED keeps blinking fast
    }

    http_api_start();

    if (force_setup) {
        printf("BOOT pressed at start: setup mode\n");
        wifi_start_setup();
    } else if (!wifi_join(&settings)) {
        wifi_start_setup();
    }
    led_pattern = wifi_mode() == WIFI_CONNECTED ? LED_ON : LED_SLOW;
    // Bluetooth after Wi-Fi: the radio starting Bluetooth while it joins can
    // make the join fail, reported as a rejected password
    bt_init();
    print_info();

    for (;;) {
        wifi_poll();
        printer_service_poll();

        uint8_t paired_addr[6];
        char paired_name[BT_NAME_MAX + 1];
        if (bt_take_paired(paired_addr, paired_name)) save_printer(paired_addr, paired_name);
        if (wifi_mode() == WIFI_CONNECTED) led_pattern = wifi_link_up() ? LED_ON : LED_FAST;

        http_api_request_t req;
        cyw43_arch_lwip_begin();
        bool got = http_api_take_request(&req);
        cyw43_arch_lwip_end();
        if (got) {
            sleep_ms(500); // let the HTTP response go out first
            if (req.save) {
                if (settings_save(&req.settings)) {
                    printf("Settings saved\n");
                    restart();
                }
                printf("Could not save the settings\n");
            }
            if (req.restart) restart();
            if (req.forget_printer) {
                cyw43_arch_lwip_begin();
                bt_forget(settings.bt_addr);
                cyw43_arch_lwip_end();
                static const uint8_t none[6];
                save_printer(none, "");
            }
        }

        int key = getchar_timeout_us(0);
        if (key == 'i' || key == 'I') print_info();
        if (key == 'r' || key == 'R') restart();

        sleep_ms(10);
    }
}
