#pragma once
#include "x11.h"
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct X11Input X11Input;

/* Query XTEST and the keyboard map on an already-open connection.
 * Returns NULL if XTEST is missing. The caller serialises all use of conn. */
X11Input* x11_input_open(X11Conn* conn, char* err, size_t errlen);
void x11_input_mouse(X11Input* in, int x, int y, int button, int action);
void x11_input_key(X11Input* in, uint32_t keysym, int action, int modifiers);
void x11_input_close(X11Input* in);

#ifdef __cplusplus
}
#endif
