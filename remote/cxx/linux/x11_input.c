#include "x11_input.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

struct X11Input {
    X11Conn* conn;
    uint8_t opcode;
    uint32_t root;
    int min_keycode;
    int count;
    int syms_per;
    uint32_t* map; /* count * syms_per keysyms */
    int down_shift, down_ctrl, down_alt, down_meta;
    int warned[64];
    int nwarned;
};

static void put16(uint8_t* p, uint16_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
}
static void put32(uint8_t* p, uint32_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}
static uint32_t get32(const uint8_t* p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int query_xtest(X11Conn* conn, uint8_t* opcode) {
    const char* name = "XTEST";
    uint8_t req[16];
    memset(req, 0, sizeof(req));
    req[0] = 98;
    put16(req + 2, 4);          /* 16 bytes */
    put16(req + 4, 5);
    memcpy(req + 8, name, 5);
    uint8_t hdr[32];
    if (x11_request(conn, req, 16, hdr, NULL, NULL) < 0) return -1;
    if (hdr[0] != 1 || hdr[8] == 0) return -1;
    *opcode = hdr[9];
    return *opcode ? 0 : -1;
}

static int load_map(X11Input* in) {
    int min = in->conn->dpy.min_keycode;
    int max = in->conn->dpy.max_keycode;
    if (min <= 0 || max < min || max > 255) return -1;
    int count = max - min + 1;
    uint8_t req[8];
    memset(req, 0, sizeof(req));
    req[0] = 101;
    put16(req + 2, 2);
    req[4] = (uint8_t)min;
    req[5] = (uint8_t)count;
    uint8_t hdr[32];
    uint8_t* extra = NULL;
    size_t extra_len = 0;
    if (x11_request(in->conn, req, 8, hdr, &extra, &extra_len) < 0 || hdr[0] != 1) {
        free(extra);
        return -1;
    }
    int per = hdr[1];
    if (per <= 0 || extra_len < (size_t)count * (size_t)per * 4) {
        free(extra);
        return -1;
    }
    in->min_keycode = min;
    in->count = count;
    in->syms_per = per;
    in->map = (uint32_t*)malloc((size_t)count * (size_t)per * 4);
    if (!in->map) {
        free(extra);
        return -1;
    }
    for (int i = 0; i < count * per; i++) in->map[i] = get32(extra + (size_t)i * 4);
    free(extra);
    return 0;
}

X11Input* x11_input_open(X11Conn* conn, char* err, size_t errlen) {
    uint8_t opcode = 0;
    if (query_xtest(conn, &opcode) < 0) {
        if (err && errlen) snprintf(err, errlen, "XTEST extension is not available");
        return NULL;
    }
    X11Input* in = (X11Input*)calloc(1, sizeof(*in));
    if (!in) return NULL;
    in->conn = conn;
    in->opcode = opcode;
    in->root = (uint32_t)conn->dpy.root;
    if (load_map(in) < 0) {
        if (err && errlen) snprintf(err, errlen, "GetKeyboardMapping failed");
        x11_input_close(in);
        return NULL;
    }
    return in;
}

static int keycode_for(X11Input* in, uint32_t keysym) {
    for (int i = 0; i < in->count; i++) {
        for (int s = 0; s < in->syms_per; s++) {
            if (in->map[i * in->syms_per + s] == keysym) return in->min_keycode + i;
        }
    }
    return 0;
}

static void warn_once(X11Input* in, uint32_t keysym) {
    for (int i = 0; i < in->nwarned; i++)
        if (in->warned[i] == (int)keysym) return;
    if (in->nwarned < (int)(sizeof(in->warned) / sizeof(in->warned[0])))
        in->warned[in->nwarned++] = (int)keysym;
    fprintf(stderr, "input: keysym 0x%x has no keycode in the current keyboard layout\n", keysym);
}

static void fake(X11Input* in, uint8_t type, uint8_t detail, int x, int y) {
    uint8_t req[36];
    memset(req, 0, sizeof(req));
    req[0] = in->opcode;
    req[1] = 2; /* XTestFakeInput */
    put16(req + 2, 9);
    req[4] = type;
    req[5] = detail;
    put32(req + 12, type == 6 ? in->root : 0);
    // XTestFakeInput fields: type/detail, pad2, time4, root4, pad8 (16..23),
    // then rootX at 24 and rootY at 26, pad7 + deviceid. The reference code
    // wrote x/y into the pad area, so XTest always injected at (0,0): mouse
    // motion did nothing and every click opened the window menu at top-left.
    put16(req + 24, (uint16_t)x);
    put16(req + 26, (uint16_t)y);
    req[35] = 0;
    x11_send(in->conn, req, sizeof(req));
}

static void focus_at_pointer(X11Input* in) {
    uint8_t req[8];
    memset(req, 0, sizeof(req));
    req[0] = 38; /* QueryPointer */
    put16(req + 2, 2);
    put32(req + 4, in->root);
    uint8_t hdr[32];
    if (x11_request(in->conn, req, sizeof(req), hdr, NULL, NULL) < 0) return;
    uint32_t child = get32(hdr + 12);
    if (!child) return;
    uint8_t focus[16];
    memset(focus, 0, sizeof(focus));
    focus[0] = 42; /* SetInputFocus */
    put16(focus + 2, 4);
    put32(focus + 4, child);
    put32(focus + 8, 0); /* CurrentTime */
    focus[12] = 2;       /* RevertToParent */
    x11_send(in->conn, focus, sizeof(focus));
}

void x11_input_mouse(X11Input* in, int x, int y, int button, int action) {
    if (!in) return;
    if (x < 0) x = 0;
    if (y < 0) y = 0;
    fake(in, 6, 0, x, y); /* MotionNotify */
    if (action == 1) focus_at_pointer(in);
    if (action == 0) return;
    if (action == 3 || action == 4) {
        uint8_t btn = action == 3 ? 4 : 5;
        fake(in, 4, btn, x, y);
        fake(in, 5, btn, x, y);
        return;
    }
    uint8_t btn = button == 1 ? 2 : button == 2 ? 3 : 1;
    if (action == 1) fake(in, 4, btn, x, y);
    else if (action == 2) fake(in, 5, btn, x, y);
}

static void set_mod(X11Input* in, int* down, uint32_t keysym, int want) {
    if (*down == want) return;
    int code = keycode_for(in, keysym);
    if (!code) return;
    fake(in, want ? 2 : 3, (uint8_t)code, 0, 0);
    *down = want;
}

void x11_input_key(X11Input* in, uint32_t keysym, int action, int modifiers) {
    if (!in) return;
    set_mod(in, &in->down_shift, 0xFFE1, modifiers & 0x01);
    set_mod(in, &in->down_ctrl, 0xFFE3, modifiers & 0x02);
    set_mod(in, &in->down_alt, 0xFFE9, modifiers & 0x04);
    set_mod(in, &in->down_meta, 0xFFEB, modifiers & 0x08);
    int code = keycode_for(in, keysym);
    if (!code) {
        warn_once(in, keysym);
        return;
    }
    fake(in, action == 0 ? 2 : 3, (uint8_t)code, 0, 0);
}

void x11_input_close(X11Input* in) {
    if (!in) return;
    set_mod(in, &in->down_shift, 0xFFE1, 0);
    set_mod(in, &in->down_ctrl, 0xFFE3, 0);
    set_mod(in, &in->down_alt, 0xFFE9, 0);
    set_mod(in, &in->down_meta, 0xFFEB, 0);
    free(in->map);
    free(in);
}
