# P-Touch Label Studio firmware for the Waveshare RP2350B-Plus-W
cmake_minimum_required(VERSION 3.18)

# The board header lives in this project: the Pico SDK has none for this board
set(PICO_BOARD_HEADER_DIRS ${CMAKE_CURRENT_LIST_DIR}/boards)
if (NOT DEFINED PICO_BOARD)
    set(PICO_BOARD waveshare_rp2350b_plus_w)
endif()

include(pico_sdk_import.cmake)
include(cmake/embed_http.cmake)

project(ptouch_label_studio C CXX ASM)
set(CMAKE_C_STANDARD 11)

if (PICO_SDK_VERSION_STRING VERSION_LESS "2.1.0")
    message(FATAL_ERROR "Pico SDK 2.1.0 or later is needed (found ${PICO_SDK_VERSION_STRING})")
endif()

pico_sdk_init()

add_executable(ptouch_label_studio
    src/main.c
    src/settings.c
    src/wifi.c
    src/http_api.c
    src/mdns.c
    src/bt.c
    src/printer_service.c
    src/printer.c
    src/portal/dhcpserver.c
    src/portal/dnsserver.c
)

embed_http_response(ptouch_label_studio ${CMAKE_CURRENT_LIST_DIR}/web/setup.html
    setup_page "text/html; charset=utf-8")

# The label editor, from the page's own build (npm run build) in the parent
# folder: one self-contained file, dist/index.html, sent gzipped
set(PAGE_DIR ${CMAKE_CURRENT_LIST_DIR}/..)
set(PAGE_HTML ${PAGE_DIR}/dist/index.html)
option(PTLS_BUILD_PAGE "Build the label editor with npm; OFF uses the dist/index.html already there" ON)
if (PTLS_BUILD_PAGE)
    find_program(NPM npm)
    if (NOT NPM)
        message(FATAL_ERROR "npm is needed to build the label editor; or configure with -DPTLS_BUILD_PAGE=OFF to use an existing dist/index.html")
    endif()
    if (NOT EXISTS ${PAGE_DIR}/node_modules)
        message(FATAL_ERROR "Run 'npm install' in ${PAGE_DIR} first")
    endif()
    file(GLOB PAGE_SOURCES CONFIGURE_DEPENDS ${PAGE_DIR}/src/*)
    list(APPEND PAGE_SOURCES ${PAGE_DIR}/index.html ${PAGE_DIR}/package.json
        ${PAGE_DIR}/vite.config.ts ${PAGE_DIR}/tsconfig.json)
    add_custom_command(
        OUTPUT ${PAGE_HTML}
        COMMAND ${NPM} run build
        WORKING_DIRECTORY ${PAGE_DIR}
        DEPENDS ${PAGE_SOURCES}
        COMMENT "Building the label editor (npm run build)"
        VERBATIM)
elseif (NOT EXISTS ${PAGE_HTML})
    message(FATAL_ERROR "${PAGE_HTML} is missing: run 'npm run build' in ${PAGE_DIR}")
endif()
embed_http_response(ptouch_label_studio ${PAGE_HTML} editor_page "text/html; charset=utf-8" GZIP)

target_include_directories(ptouch_label_studio PRIVATE
    ${CMAKE_CURRENT_LIST_DIR}/src
    ${CMAKE_CURRENT_LIST_DIR}/config  # lwipopts.h, btstack_config.h, fsdata_empty.inc
)

# full warnings for our own code; the copied setup mode servers are left as they are
set_source_files_properties(src/main.c src/settings.c src/wifi.c src/http_api.c src/mdns.c src/bt.c src/printer_service.c src/printer.c
    PROPERTIES COMPILE_OPTIONS "-Wall;-Wextra")

target_link_libraries(ptouch_label_studio
    pico_stdlib
    pico_cyw43_arch_lwip_threadsafe_background
    pico_lwip_http
    pico_btstack_classic
    pico_btstack_cyw43
    pico_flash
    hardware_flash
    hardware_watchdog
    hardware_adc
)

# Console over the board's USB-C port, not the UART
pico_enable_stdio_usb(ptouch_label_studio 1)
pico_enable_stdio_uart(ptouch_label_studio 0)

pico_set_program_name(ptouch_label_studio "P-Touch Label Studio")
pico_add_extra_outputs(ptouch_label_studio)  # .uf2, .bin, .hex, .dis, .map
