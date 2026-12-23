#ifndef RECORDX11_X11_H
#define RECORDX11_X11_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    char name[32];              /* ":0" */
    char socket_path[108];      /* filesystem socket path */
    int is_abstract;
    int width;
    int height;
    int depth;
    int bpp;
    int scanline_pad;
    int image_lsb;
    unsigned long root;
    unsigned long red_mask;
    unsigned long green_mask;
    unsigned long blue_mask;
    int min_keycode;
    int max_keycode;
    char vendor[64];
} X11Display;

typedef struct {
    int fd;
    X11Display dpy;
} X11Conn;

/* Send one X11 request and read its reply, skipping any events that arrive
 * first. *extra is malloc'd when the reply carries a body; the caller frees it. */
int x11_request(X11Conn *conn, const void *req, size_t req_len, uint8_t reply_hdr[32],
                uint8_t **extra, size_t *extra_len);
int x11_send(X11Conn *conn, const void *buf, size_t len);

typedef struct {
    uint8_t *allocation;
    size_t allocation_size;
    uint8_t *pixels;
    size_t len;
} X11Image;

/* Probe local display sockets. Returns the number found, or -1 on error. */
int x11_discover(X11Display *out, int max, char *err, size_t errlen);

/* Open a local display such as ":0" or "0". */
int x11_open(const char *name, X11Conn *conn, char *err, size_t errlen);

/* Capture the whole root window. The returned buffer is reused by the next
 * call; x11_image_cleanup() releases it. */
int x11_capture(X11Conn *conn, X11Image *img, char *err, size_t errlen);

void x11_image_cleanup(X11Image *img);
void x11_close(X11Conn *conn);

#ifdef __cplusplus
}
#endif

#endif
