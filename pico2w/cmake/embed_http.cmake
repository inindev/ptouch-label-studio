# embed_http_response(<target> <file> <symbol> <content-type> [GZIP])
#
# Compiles <file> into <target> as a complete HTTP response, headers first,
# so lwIP's httpd can send it straight from flash:
#   const unsigned char <symbol>[];
#   const unsigned int <symbol>_len;
# With GZIP the body is compressed and sent with Content-Encoding: gzip.
# The response is made at build time and remade whenever <file> changes.
#
# This file is also the script that makes it (cmake -P), with IN, OUT,
# SYMBOL, TYPE and GZIP set.

if (CMAKE_SCRIPT_MODE_FILE)
    get_filename_component(name "${IN}" NAME)
    set(body_file "${IN}")
    set(encoding "")
    set(note "")
    if (GZIP)
        set(body_file "${OUT}.gz")
        file(ARCHIVE_CREATE OUTPUT "${body_file}" PATHS "${IN}" FORMAT raw COMPRESSION GZip COMPRESSION_LEVEL 9)
        set(encoding "Content-Encoding: gzip\r\n")
        set(note ", gzipped")
    endif()
    file(READ "${body_file}" body HEX)
    string(LENGTH "${body}" body_hex_len)
    math(EXPR body_len "${body_hex_len} / 2")
    set(header "HTTP/1.1 200 OK\r\nContent-Type: ${TYPE}\r\n${encoding}Content-Length: ${body_len}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n")
    string(HEX "${header}" header_hex)
    set(all "${header_hex}${body}")
    string(LENGTH "${all}" all_hex_len)
    math(EXPR all_len "${all_hex_len} / 2")
    string(REGEX REPLACE "([0-9a-f][0-9a-f])" "0x\\1," bytes "${all}")
    file(WRITE "${OUT}"
        "// Made by embed_http.cmake from ${name}${note}\n"
        "const unsigned char ${SYMBOL}[] = {${bytes}};\n"
        "const unsigned int ${SYMBOL}_len = ${all_len};\n")
    message(STATUS "Embedded ${name}: ${body_len} bytes${note}")
    return()
endif()

set(EMBED_HTTP_SCRIPT "${CMAKE_CURRENT_LIST_FILE}")

function(embed_http_response target file symbol content_type)
    set(gzip OFF)
    if ("GZIP" IN_LIST ARGN)
        set(gzip ON)
    endif()
    set(out "${CMAKE_CURRENT_BINARY_DIR}/generated/${symbol}.c")
    get_filename_component(name "${file}" NAME)
    add_custom_command(
        OUTPUT "${out}"
        COMMAND "${CMAKE_COMMAND}" -DIN=${file} -DOUT=${out} -DSYMBOL=${symbol}
                "-DTYPE=${content_type}" -DGZIP=${gzip} -P "${EMBED_HTTP_SCRIPT}"
        DEPENDS "${file}" "${EMBED_HTTP_SCRIPT}"
        COMMENT "Embedding ${name}"
        VERBATIM)
    target_sources(${target} PRIVATE "${out}")
endfunction()
